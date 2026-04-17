import { parentPort, workerData } from "node:worker_threads";
import type {
  ExecutionContext,
  ExportedHandler,
  MessageBatch,
  QueueRetryOptions,
  ScheduledController,
} from "../types.ts";
import { createLogger } from "../logging.ts";
import { createBindingProxies, type SendRpc } from "./binding-proxy.ts";
import {
  deserializeError,
  deserializeFetchRequest,
  deserializeRpcValue,
  serializeError,
  serializeFetchResponse,
  type BindingCallMessage,
  type BindingResultMessage,
  type FetchRequestMessage,
  type MainToWorkerMessage,
  type QueueRequestMessage,
  type QueueResponseMessage,
  type SandboxWorkerData,
  type ScheduledRequestMessage,
  type SerializedQueueDisposition,
  type WorkerReadyMessage,
  type WorkerToMainMessage,
} from "./rpc.ts";

interface PendingBindingCall {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

if (!parentPort) {
  throw new Error("Worker isolate sandbox must run inside a worker thread");
}

const data = workerData as SandboxWorkerData;
const logger = createLogger("worker-sandbox");
const pendingBindingCalls = new Map<string, PendingBindingCall>();
let nextCallId = 0;
let handler: ExportedHandler = {};

function postMessageSafely(message: WorkerToMainMessage): void {
  try {
    parentPort.postMessage(message);
  } catch (error) {
    logger.error("sandbox_post_message_failed", {
      workerId: data.workerId,
      error,
    });
  }
}

function handleBindingResult(message: BindingResultMessage): void {
  const pending = pendingBindingCalls.get(message.callId);

  if (!pending) {
    return;
  }

  pendingBindingCalls.delete(message.callId);

  if (message.error) {
    pending.reject(deserializeError(message.error));
    return;
  }

  pending.resolve(deserializeRpcValue(message.result));
}

const sendRpc: SendRpc = (binding, method, args) => {
  const callId = `${data.workerId}:binding:${++nextCallId}`;

  return new Promise<unknown>((resolve, reject) => {
    pendingBindingCalls.set(callId, { resolve, reject });

    try {
      const message: BindingCallMessage = {
        type: "bindingCall",
        callId,
        binding,
        method,
        args,
      };

      parentPort.postMessage(message);
    } catch (error) {
      pendingBindingCalls.delete(callId);
      reject(error);
    }
  });
};

const env = createBindingProxies(data.bindings, sendRpc);

function createExecutionContext(
  requestId: string,
  kind: "fetch" | "scheduled" | "queue",
): {
  ctx: ExecutionContext;
  waitUntilDone: () => Promise<void>;
} {
  let pendingCount = 0;
  const waiters: Array<() => void> = [];

  const flushWaiters = (): void => {
    if (pendingCount !== 0) {
      return;
    }

    while (waiters.length > 0) {
      waiters.shift()!();
    }
  };

  return {
    ctx: {
      waitUntil(promise: Promise<unknown>): void {
        pendingCount += 1;

        Promise.resolve(promise)
          .catch((error) => {
            logger.error("wait_until_rejected", {
              workerId: data.workerId,
              requestId,
              invocationKind: kind,
              error,
            });
          })
          .finally(() => {
            pendingCount = Math.max(0, pendingCount - 1);
            flushWaiters();
          });
      },

      passThroughOnException(): void {
        // No-op in the isolate sandbox.
      },
    },

    waitUntilDone: async (): Promise<void> => {
      if (pendingCount === 0) {
        return;
      }

      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}

function createQueueBatch(
  message: QueueRequestMessage,
): {
  batch: MessageBatch;
  getDisposition: () => SerializedQueueDisposition;
} {
  const messageDispositions = new Map<string, SerializedQueueDisposition["messages"][number]>();
  let ackAll = false;
  let retryAll: QueueRetryOptions | undefined;

  const messages = message.messages.map((entry) => {
    return {
      id: entry.id,
      timestamp: entry.timestamp instanceof Date ? entry.timestamp : new Date(entry.timestamp),
      body: deserializeRpcValue(entry.body),
      attempts: entry.attempts,
      retry(options?: QueueRetryOptions): void {
        messageDispositions.set(entry.id, {
          id: entry.id,
          retry: options ? { ...options } : {},
        });
      },
      ack(): void {
        messageDispositions.set(entry.id, {
          id: entry.id,
          acked: true,
        });
      },
    };
  });

  return {
    batch: {
      messages,
      queue: message.queue,
      retryAll(options?: QueueRetryOptions): void {
        ackAll = false;
        retryAll = options ? { ...options } : {};
      },
      ackAll(): void {
        ackAll = true;
        retryAll = undefined;
      },
    },

    getDisposition(): SerializedQueueDisposition {
      return {
        ackAll,
        retryAll,
        messages: Array.from(messageDispositions.values()),
      };
    },
  };
}

async function handleFetch(message: FetchRequestMessage): Promise<void> {
  const request = deserializeFetchRequest(message);
  const { ctx, waitUntilDone } = createExecutionContext(message.requestId, "fetch");
  const startedAt = performance.now();

  try {
    if (!handler.fetch) {
      throw new Error(`Worker "${data.workerName}" does not export a fetch handler`);
    }

    const response = await handler.fetch(request, env, ctx);
    const cpuTimeMs = performance.now() - startedAt;

    postMessageSafely(await serializeFetchResponse(message.requestId, response, cpuTimeMs));
  } catch (error) {
    const cpuTimeMs = performance.now() - startedAt;

    postMessageSafely({
      type: "error",
      requestId: message.requestId,
      message: error instanceof Error ? error.message : String(error),
      error: serializeError(error),
      cpuTimeMs,
    });
  } finally {
    await waitUntilDone();

    postMessageSafely({
      type: "waitUntilSettled",
      requestId: message.requestId,
    });
  }
}

async function handleScheduled(message: ScheduledRequestMessage): Promise<void> {
  const { ctx, waitUntilDone } = createExecutionContext(message.requestId, "scheduled");
  const controller: ScheduledController = {
    scheduledTime: message.scheduledTime,
    cron: message.cron,
    noRetry(): void {
      // No-op in the current runtime implementation.
    },
  };
  const startedAt = performance.now();

  try {
    if (handler.scheduled) {
      await handler.scheduled(controller, env, ctx);
    }

    postMessageSafely({
      type: "scheduledResponse",
      requestId: message.requestId,
      cpuTimeMs: performance.now() - startedAt,
    });
  } catch (error) {
    postMessageSafely({
      type: "error",
      requestId: message.requestId,
      message: error instanceof Error ? error.message : String(error),
      error: serializeError(error),
      cpuTimeMs: performance.now() - startedAt,
    });
  } finally {
    await waitUntilDone();

    postMessageSafely({
      type: "waitUntilSettled",
      requestId: message.requestId,
    });
  }
}

async function handleQueue(message: QueueRequestMessage): Promise<void> {
  const { batch, getDisposition } = createQueueBatch(message);
  const { ctx, waitUntilDone } = createExecutionContext(message.requestId, "queue");
  const startedAt = performance.now();

  try {
    if (handler.queue) {
      await handler.queue(batch, env, ctx);
    }

    const response: QueueResponseMessage = {
      type: "queueResponse",
      requestId: message.requestId,
      cpuTimeMs: performance.now() - startedAt,
      disposition: getDisposition(),
    };

    postMessageSafely(response);
  } catch (error) {
    postMessageSafely({
      type: "error",
      requestId: message.requestId,
      message: error instanceof Error ? error.message : String(error),
      error: serializeError(error),
      cpuTimeMs: performance.now() - startedAt,
    });
  } finally {
    await waitUntilDone();

    postMessageSafely({
      type: "waitUntilSettled",
      requestId: message.requestId,
    });
  }
}

try {
  const imported = await import(data.scriptPath) as ExportedHandler | { default: ExportedHandler };
  const resolved = "default" in imported ? imported.default : imported;

  handler = resolved;

  const readyMessage: WorkerReadyMessage = {
    type: "ready",
    capabilities: {
      fetch: typeof resolved.fetch === "function",
      scheduled: typeof resolved.scheduled === "function",
      queue: typeof resolved.queue === "function",
    },
  };

  postMessageSafely(readyMessage);
} catch (error) {
  postMessageSafely({
    type: "error",
    requestId: "__init__",
    message: error instanceof Error ? error.message : String(error),
    error: serializeError(error),
  });

  throw error;
}

parentPort.on("message", (message: MainToWorkerMessage) => {
  switch (message.type) {
    case "bindingResult":
      handleBindingResult(message);
      break;

    case "fetch":
      void handleFetch(message);
      break;

    case "scheduled":
      void handleScheduled(message);
      break;

    case "queue":
      void handleQueue(message);
      break;
  }
});
import { Worker } from "node:worker_threads";
import type { WorkerOptions } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import type {
  Ai,
  D1Database,
  D1PreparedStatement,
  DurableObjectNamespace,
  KVNamespace,
  MessageBatch,
  PlatformConfig,
  Queue,
  R2Bucket,
  R2Checksums,
  R2Object,
  R2ObjectBody,
  ScheduledController,
  VectorizeIndex,
  WorkerConfig,
} from "../types.ts";
import { createBindings } from "../bindings.ts";
import { createLogger } from "../logging.ts";
import type { DurableObjectCoordinator } from "../services/durable-objects.ts";
import type { QueueBroker } from "../services/queues.ts";
import {
  deserializeError,
  deserializeFetchResponse,
  deserializeRpcValue,
  serializeError,
  serializeFetchRequest,
  serializeRpcValue,
  type BindingCallMessage,
  type BindingResultMessage,
  type MainToWorkerMessage,
  type QueueRequestMessage,
  type QueueResponseMessage,
  type RpcMessage,
  type SandboxWorkerData,
  type SerializedD1Statement,
  type SerializedDurableObjectId,
  type SerializedQueueDisposition,
  type SerializedR2Checksums,
  type SerializedR2Object,
  type SerializedR2ObjectBody,
  type WorkerCapabilities,
  type WorkerErrorMessage,
  type WorkerReadyMessage,
} from "./rpc.ts";

type InvocationKind = "fetch" | "scheduled" | "queue";

interface WorkerThreadDeps {
  dataDir: string;
  config: PlatformConfig;
  doCoordinator?: DurableObjectCoordinator;
  queueBroker?: QueueBroker;
}

interface Deferred<T> {
  promise: Promise<T>;
  settled: boolean;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

interface PendingInvocation {
  kind: InvocationKind;
  resultDeferred: Deferred<{ value: unknown; cpuTimeMs: number }>;
  waitUntilDeferred: Deferred<void>;
  batch?: MessageBatch;
}

export interface WorkerDispatchHandle<T> {
  result: Promise<{ value: T; cpuTimeMs: number }>;
  waitUntil: Promise<void>;
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;

  const deferred: Deferred<T> = {
    settled: false,
    promise: new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    }),
    resolve(value: T): void {
      if (deferred.settled) return;
      deferred.settled = true;
      resolvePromise(value);
    },
    reject(reason?: unknown): void {
      if (deferred.settled) return;
      deferred.settled = true;
      rejectPromise(reason);
    },
  };

  return deferred;
}

function cloneArrayBuffer(buffer?: ArrayBuffer): ArrayBuffer | undefined {
  return buffer ? buffer.slice(0) : undefined;
}

function serializeR2Checksums(checksums: R2Checksums): SerializedR2Checksums {
  return {
    md5: cloneArrayBuffer(checksums.md5),
    sha1: cloneArrayBuffer(checksums.sha1),
    sha256: cloneArrayBuffer(checksums.sha256),
    json: { ...checksums.toJSON() },
  };
}

function serializeR2Object(object: R2Object | null): SerializedR2Object | null {
  if (!object) return null;
  return {
    key: object.key,
    version: object.version,
    size: object.size,
    etag: object.etag,
    httpEtag: object.httpEtag,
    checksums: serializeR2Checksums(object.checksums),
    uploaded: new Date(object.uploaded),
    httpMetadata: object.httpMetadata ? { ...object.httpMetadata } : undefined,
    customMetadata: object.customMetadata ? { ...object.customMetadata } : undefined,
    range: object.range ? structuredClone(object.range) : undefined,
    storageClass: object.storageClass,
  };
}

async function serializeR2ObjectBody(object: R2ObjectBody | null): Promise<SerializedR2ObjectBody | null> {
  if (!object) return null;
  return {
    ...serializeR2Object(object)!,
    body: new Uint8Array(await object.arrayBuffer()),
  };
}

function applyQueueDisposition(batch: MessageBatch, disposition?: SerializedQueueDisposition): void {
  if (!disposition) return;
  if (disposition.ackAll) { batch.ackAll(); return; }
  if (disposition.retryAll !== undefined) { batch.retryAll(disposition.retryAll); return; }
  const messagesById = new Map(Array.from(batch.messages, (m) => [m.id, m] as const));
  for (const entry of disposition.messages) {
    const message = messagesById.get(entry.id);
    if (!message) continue;
    if (entry.acked) { message.ack(); continue; }
    if (entry.retry !== undefined) { message.retry(entry.retry); }
  }
}

export class WorkerThread {
  private readonly env: Record<string, unknown>;
  private readonly worker: Worker;
  private readonly readyDeferred = createDeferred<WorkerCapabilities>();
  private readonly pendingInvocations = new Map<string, PendingInvocation>();
  /** Track in-flight binding RPC calls so they can be rejected on failure/termination */
  private readonly pendingBindingCalls = new Map<string, Deferred<void>>();
  private readonly logger = createLogger("worker-thread");
  private nextRequestSequence = 0;
  private failure: Error | null = null;
  private terminating = false;

  constructor(
    private readonly workerConfig: WorkerConfig,
    deps: WorkerThreadDeps,
  ) {
    this.env = createBindings(workerConfig.bindings, deps);

    const scriptPath = workerConfig.scriptPath.startsWith("file:")
      ? workerConfig.scriptPath
      : pathToFileURL(workerConfig.scriptPath).href;

    const workerData: SandboxWorkerData = {
      workerId: workerConfig.id,
      workerName: workerConfig.name,
      scriptPath,
      bindings: workerConfig.bindings,
    };

    // Bun does not yet implement the resourceLimits option for worker_threads.Worker.
    // We only pass it when running on Node.js where it is supported.
    const workerOptions: WorkerOptions = { workerData };
    const isBun = typeof Bun !== "undefined";
    if (!isBun) {
      (workerOptions as { resourceLimits?: { maxOldGenerationSizeMb: number } }).resourceLimits = {
        maxOldGenerationSizeMb: deps.config.runtime.workerMemoryLimitMb,
      };
    }

    this.worker = new Worker(new URL("./sandbox.ts", import.meta.url), workerOptions);

    this.worker.on("message", (message: RpcMessage) => {
      void this.handleMessage(message);
    });

    this.worker.on("error", (error) => {
      this.handleFailure(error);
    });

    this.worker.on("messageerror", (error) => {
      this.handleFailure(error instanceof Error ? error : new Error(String(error)));
    });

    this.worker.on("exit", (code) => {
      if (this.terminating) return;
      if (code !== 0) {
        this.handleFailure(new Error(`Worker thread exited with code ${code}`));
      }
    });
  }

  ready(): Promise<WorkerCapabilities> {
    return this.readyDeferred.promise;
  }

  dispatchFetch(request: Request): WorkerDispatchHandle<Response> {
    const requestId = this.createRequestId("fetch");
    const pending = this.createPending(requestId, "fetch");
    this.scheduleDispatch(requestId, async () => {
      return await serializeFetchRequest(requestId, request);
    });
    return {
      result: pending.resultDeferred.promise as Promise<{ value: Response; cpuTimeMs: number }>,
      waitUntil: pending.waitUntilDeferred.promise,
    };
  }

  dispatchScheduled(controller: ScheduledController): WorkerDispatchHandle<void> {
    const requestId = this.createRequestId("scheduled");
    const pending = this.createPending(requestId, "scheduled");
    this.scheduleDispatch(requestId, async () => {
      return { type: "scheduled", requestId, scheduledTime: controller.scheduledTime, cron: controller.cron };
    });
    return {
      result: pending.resultDeferred.promise as Promise<{ value: void; cpuTimeMs: number }>,
      waitUntil: pending.waitUntilDeferred.promise,
    };
  }

  dispatchQueue(batch: MessageBatch): WorkerDispatchHandle<void> {
    const requestId = this.createRequestId("queue");
    const pending = this.createPending(requestId, "queue", batch);
    this.scheduleDispatch(requestId, async () => {
      const messages = await Promise.all(
        Array.from(batch.messages).map(async (message) => ({
          id: message.id,
          timestamp: new Date(message.timestamp),
          body: await serializeRpcValue(message.body),
          attempts: message.attempts,
        })),
      );
      const queueMessage: QueueRequestMessage = { type: "queue", requestId, queue: batch.queue, messages };
      return queueMessage;
    });
    return {
      result: pending.resultDeferred.promise as Promise<{ value: void; cpuTimeMs: number }>,
      waitUntil: pending.waitUntilDeferred.promise,
    };
  }

  async terminate(): Promise<void> {
    if (this.terminating) return;
    this.terminating = true;
    const error = new Error(`Worker "${this.workerConfig.name}" terminated`);
    this.failure = this.failure ?? error;

    if (!this.readyDeferred.settled) this.readyDeferred.reject(error);
    this.rejectAllPending(error);
    this.rejectAllBindingCalls(error);

    try {
      await this.worker.terminate();
      this.logger.debug("worker_thread_terminated", { workerId: this.workerConfig.id });
    } catch (terminateError) {
      this.logger.warn("worker_thread_terminate_failed", { workerId: this.workerConfig.id, error: terminateError });
    }
  }

  private createRequestId(kind: InvocationKind): string {
    this.nextRequestSequence += 1;
    return `${this.workerConfig.id}:${kind}:${this.nextRequestSequence}`;
  }

  private createPending(requestId: string, kind: InvocationKind, batch?: MessageBatch): PendingInvocation {
    const pending: PendingInvocation = {
      kind,
      resultDeferred: createDeferred<{ value: unknown; cpuTimeMs: number }>(),
      waitUntilDeferred: createDeferred<void>(),
      batch,
    };
    this.pendingInvocations.set(requestId, pending);
    return pending;
  }

  private scheduleDispatch(requestId: string, buildMessage: () => Promise<MainToWorkerMessage>): void {
    void (async () => {
      try {
        await this.ready();
        if (this.failure) throw this.failure;
        if (this.terminating) throw new Error(`Worker "${this.workerConfig.name}" is terminating`);
        const message = await buildMessage();
        this.worker.postMessage(message);
      } catch (error) {
        this.rejectInvocation(requestId, error);
      }
    })();
  }

  private async handleMessage(message: RpcMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this.handleReady(message);
        break;
      case "bindingCall":
        await this.handleBindingCall(message);
        break;
      case "fetchResponse":
        this.resolveInvocation(message.requestId, deserializeFetchResponse(message), message.cpuTimeMs);
        break;
      case "scheduledResponse":
        this.resolveInvocation(message.requestId, undefined, message.cpuTimeMs);
        break;
      case "queueResponse":
        this.handleQueueResponse(message);
        break;
      case "waitUntilSettled":
        this.resolveWaitUntil(message.requestId);
        break;
      case "error":
        this.handleWorkerError(message);
        break;
    }
  }

  private handleReady(message: WorkerReadyMessage): void {
    if (this.readyDeferred.settled) return;
    this.readyDeferred.resolve(message.capabilities);
    this.logger.debug("worker_thread_ready", { workerId: this.workerConfig.id, capabilities: message.capabilities });
  }

  private handleQueueResponse(message: QueueResponseMessage): void {
    const pending = this.pendingInvocations.get(message.requestId);
    if (pending?.batch) {
      try {
        applyQueueDisposition(pending.batch, message.disposition);
      } catch (error) {
        this.rejectInvocation(message.requestId, error);
        return;
      }
    }
    this.resolveInvocation(message.requestId, undefined, message.cpuTimeMs);
  }

  private handleWorkerError(message: WorkerErrorMessage): void {
    const error = deserializeError(message.error ?? message.message, message.message) as Error & { cpuTimeMs?: number };
    if (typeof message.cpuTimeMs === "number") error.cpuTimeMs = message.cpuTimeMs;
    if (message.requestId === "__init__") { this.handleFailure(error); return; }
    this.rejectInvocation(message.requestId, error);
  }

  private handleFailure(error: Error): void {
    if (this.failure || this.terminating) return;
    this.failure = error;
    if (!this.readyDeferred.settled) this.readyDeferred.reject(error);
    this.rejectAllPending(error);
    this.rejectAllBindingCalls(error);
    this.logger.error("worker_thread_failed", { workerId: this.workerConfig.id, error });
  }

  private rejectAllPending(error: unknown): void {
    for (const requestId of Array.from(this.pendingInvocations.keys())) {
      this.rejectInvocation(requestId, error);
    }
  }

  /** Reject all in-flight binding RPC calls — prevents sandbox-side promises from hanging */
  private rejectAllBindingCalls(error: unknown): void {
    for (const [callId, deferred] of Array.from(this.pendingBindingCalls.entries())) {
      deferred.reject(error);
      this.pendingBindingCalls.delete(callId);
    }
  }

  private resolveInvocation(requestId: string, value: unknown, cpuTimeMs: number): void {
    const pending = this.pendingInvocations.get(requestId);
    if (!pending) return;
    pending.resultDeferred.resolve({ value, cpuTimeMs });
    this.cleanupPending(requestId, pending);
  }

  private resolveWaitUntil(requestId: string): void {
    const pending = this.pendingInvocations.get(requestId);
    if (!pending) return;
    pending.waitUntilDeferred.resolve();
    this.cleanupPending(requestId, pending);
  }

  private rejectInvocation(requestId: string, error: unknown): void {
    const pending = this.pendingInvocations.get(requestId);
    if (!pending) return;
    pending.resultDeferred.reject(error);
    pending.waitUntilDeferred.reject(error);
    this.pendingInvocations.delete(requestId);
  }

  private cleanupPending(requestId: string, pending: PendingInvocation): void {
    if (pending.resultDeferred.settled && pending.waitUntilDeferred.settled) {
      this.pendingInvocations.delete(requestId);
    }
  }

  private async handleBindingCall(message: BindingCallMessage): Promise<void> {
    // Track this binding call so it can be rejected on failure/termination
    const callDeferred = createDeferred<void>();
    this.pendingBindingCalls.set(message.callId, callDeferred);

    try {
      const result = await this.executeBindingCall(message);

      // Remove from tracking before sending response
      this.pendingBindingCalls.delete(message.callId);

      if (this.terminating) return;

      const response: BindingResultMessage = {
        type: "bindingResult",
        callId: message.callId,
        result,
      };
      this.worker.postMessage(response);
      callDeferred.resolve();
    } catch (error) {
      this.pendingBindingCalls.delete(message.callId);

      if (this.terminating) return;

      const response: BindingResultMessage = {
        type: "bindingResult",
        callId: message.callId,
        error: serializeError(error),
      };
      this.worker.postMessage(response);
      callDeferred.resolve(); // Resolved (not rejected) because we sent an error response
    }
  }

  private async executeBindingCall(message: BindingCallMessage): Promise<unknown> {
    const bindingConfig = this.workerConfig.bindings[message.binding];
    if (!bindingConfig) throw new Error(`Unknown binding "${message.binding}"`);
    const binding = this.env[message.binding];
    if (!binding) throw new Error(`Binding "${message.binding}" is not available`);

    switch (bindingConfig.type) {
      case "kv": return await this.handleKvCall(binding as KVNamespace, message.method, message.args);
      case "d1": return await this.handleD1Call(binding as D1Database, message.method, message.args);
      case "r2": return await this.handleR2Call(binding as R2Bucket, message.method, message.args);
      case "queue": return await this.handleQueueBindingCall(binding as Queue, message.method, message.args);
      case "ai": return await this.handleAiCall(binding as Ai, message.method, message.args);
      case "vectorize": return await this.handleVectorizeCall(binding as VectorizeIndex, message.method, message.args);
      case "durable_object": return await this.handleDurableObjectCall(binding as DurableObjectNamespace, message.method, message.args);
      default: return await this.handleGenericBindingCall(binding, message.method, message.args);
    }
  }

  private async handleKvCall(kv: KVNamespace, method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "get": return await serializeRpcValue(await (kv as KVNamespace).get(args[0] as string, deserializeRpcValue(args[1]) as any));
      case "put": await (kv as KVNamespace).put(args[0] as string, deserializeRpcValue(args[1]) as any, deserializeRpcValue(args[2]) as any); return undefined;
      case "delete": await kv.delete(args[0] as string); return undefined;
      case "list": return await serializeRpcValue(await kv.list(deserializeRpcValue(args[0]) as any));
      case "getWithMetadata": return await serializeRpcValue(await (kv as KVNamespace).getWithMetadata(args[0] as string, deserializeRpcValue(args[1]) as any));
      default: throw new Error(`Unsupported KV method "${method}"`);
    }
  }

  private materializeStatement(database: D1Database, descriptor: SerializedD1Statement): D1PreparedStatement {
    let statement = database.prepare(descriptor.sql);
    const params = descriptor.params.map((param) => deserializeRpcValue(param));
    if (params.length > 0) statement = statement.bind(...params);
    return statement;
  }

  private async handleD1Call(database: D1Database, method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "batch": {
        const statements = (args[0] as SerializedD1Statement[]).map((d) => this.materializeStatement(database, d));
        return await serializeRpcValue(await database.batch(statements));
      }
      case "exec": return await serializeRpcValue(await database.exec(args[0] as string));
      case "dump": return await serializeRpcValue(await database.dump());
      case "statement.run": return await serializeRpcValue(await this.materializeStatement(database, args[0] as SerializedD1Statement).run());
      case "statement.all": return await serializeRpcValue(await this.materializeStatement(database, args[0] as SerializedD1Statement).all());
      case "statement.first": {
        const stmt = this.materializeStatement(database, args[0] as SerializedD1Statement);
        const colName = args[1] as string | undefined;
        return await serializeRpcValue(colName ? await stmt.first(colName) : await stmt.first());
      }
      case "statement.raw": return await serializeRpcValue(await this.materializeStatement(database, args[0] as SerializedD1Statement).raw(deserializeRpcValue(args[1]) as any));
      default: throw new Error(`Unsupported D1 method "${method}"`);
    }
  }

  private async handleR2Call(bucket: R2Bucket, method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "head": return serializeR2Object(await bucket.head(args[0] as string));
      case "get": return await serializeR2ObjectBody(await bucket.get(args[0] as string, deserializeRpcValue(args[1]) as any));
      case "put": return serializeR2Object(await bucket.put(args[0] as string, deserializeRpcValue(args[1]) as any, deserializeRpcValue(args[2]) as any));
      case "delete": await bucket.delete(deserializeRpcValue(args[0]) as any); return undefined;
      case "list": {
        const result = await bucket.list(deserializeRpcValue(args[0]) as any);
        return { ...result, objects: result.objects.map((o) => serializeR2Object(o)!) };
      }
      default: throw new Error(`Unsupported R2 method "${method}"`);
    }
  }

  private async handleQueueBindingCall(queue: Queue, method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "send": await queue.send(deserializeRpcValue(args[0]), deserializeRpcValue(args[1]) as any); return undefined;
      case "sendBatch": await queue.sendBatch(deserializeRpcValue(args[0]) as Iterable<unknown>, deserializeRpcValue(args[1]) as any); return undefined;
      default: throw new Error(`Unsupported queue method "${method}"`);
    }
  }

  private async handleAiCall(ai: Ai, method: string, args: unknown[]): Promise<unknown> {
    if (method !== "run") throw new Error(`Unsupported AI method "${method}"`);
    return await serializeRpcValue(await ai.run(args[0] as string, deserializeRpcValue(args[1]) as Record<string, unknown>, deserializeRpcValue(args[2]) as any));
  }

  private async handleVectorizeCall(index: VectorizeIndex, method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "describe": return await serializeRpcValue(await index.describe());
      case "query": return await serializeRpcValue(await index.query(deserializeRpcValue(args[0]) as number[] | Float32Array, deserializeRpcValue(args[1]) as any));
      case "insert": return await serializeRpcValue(await index.insert(deserializeRpcValue(args[0]) as any));
      case "upsert": return await serializeRpcValue(await index.upsert(deserializeRpcValue(args[0]) as any));
      case "deleteByIds": return await serializeRpcValue(await index.deleteByIds(deserializeRpcValue(args[0]) as string[]));
      case "getByIds": return await serializeRpcValue(await index.getByIds(deserializeRpcValue(args[0]) as string[]));
      default: throw new Error(`Unsupported vectorize method "${method}"`);
    }
  }

  private async handleDurableObjectCall(namespace: DurableObjectNamespace, method: string, args: unknown[]): Promise<unknown> {
    if (method !== "stubFetch") throw new Error(`Unsupported durable object method "${method}"`);
    const rawId = args[0] as SerializedDurableObjectId;
    const request = deserializeRpcValue(args[1]);
    if (!(request instanceof Request)) throw new Error("Durable object fetch RPC requires a serialized Request");
    const stub = namespace.get(namespace.idFromString(rawId.id));
    return await serializeRpcValue(await stub.fetch(request));
  }

  private async handleGenericBindingCall(binding: unknown, method: string, args: unknown[]): Promise<unknown> {
    const target = binding as Record<string, unknown>;
    const fn = target[method];
    if (typeof fn !== "function") throw new Error(`Binding method "${method}" is not available`);
    const revivedArgs = args.map((arg) => deserializeRpcValue(arg));
    return await serializeRpcValue(await fn.apply(binding, revivedArgs));
  }
}
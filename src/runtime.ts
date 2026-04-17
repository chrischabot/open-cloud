import type {
  WorkerConfig,
  ExecutionContext,
  ExportedHandler,
  PlatformConfig,
  MessageBatch,
  ScheduledController,
} from "./types.ts";
import { createBindings, disposeBindingCache, takeServiceBindingTarget } from "./bindings.ts";
import { createLogger } from "./logging.ts";
import type { DurableObjectCoordinator } from "./services/durable-objects.ts";
import type { QueueBroker } from "./services/queues.ts";
import { WorkerThread } from "./worker-isolate/thread-pool.ts";
import type { WorkerCapabilities } from "./worker-isolate/rpc.ts";

interface WorkerEntry {
  config: WorkerConfig;
  capabilities: WorkerCapabilities;
  /** Present when isolation="none" (in-process mode) */
  module?: ExportedHandler;
  env?: Record<string, unknown>;
  /** Present when isolation="isolate" (worker thread mode) */
  thread?: WorkerThread;
}

interface RouteEntry {
  pattern: RegExp;
  workerId: string;
  route: string;
}

type InvocationKind = "fetch" | "queue" | "scheduled";

export class WorkerRuntime {
  private workers = new Map<string, WorkerEntry>();
  private routeMap: RouteEntry[] = [];
  private dataDir: string;
  private platformConfig: PlatformConfig;
  private doCoordinator?: DurableObjectCoordinator;
  private queueBroker?: QueueBroker;
  private activeInvocations = new Set<Promise<unknown>>();
  private pendingWaitUntil = new Set<Promise<unknown>>();
  private workerQueueBindings = new Map<string, string[]>();
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private logger = createLogger("runtime");

  constructor(
    platformConfig: PlatformConfig,
    doCoordinator?: DurableObjectCoordinator,
    queueBroker?: QueueBroker,
  ) {
    this.dataDir = platformConfig.storage.dataDir;
    this.platformConfig = platformConfig;
    this.doCoordinator = doCoordinator;
    this.queueBroker = queueBroker;
  }

  private get isolationMode(): "none" | "isolate" {
    return this.platformConfig.runtime.isolation ?? "none";
  }

  async deployWorker(config: WorkerConfig): Promise<void> {
    if (this.closing) throw new Error("Worker runtime is shutting down");

    const previousEntry = this.workers.get(config.id);
    let entry: WorkerEntry;

    if (this.isolationMode === "isolate") {
      const thread = new WorkerThread(config, {
        dataDir: this.dataDir,
        config: this.platformConfig,
        doCoordinator: this.doCoordinator,
        queueBroker: this.queueBroker,
      });

      let capabilities: WorkerCapabilities;
      try {
        capabilities = await thread.ready();
      } catch (error) {
        await thread.terminate();
        throw error;
      }

      if (!capabilities.fetch) {
        await thread.terminate();
        throw new Error(`Worker "${config.name}" must export a fetch handler`);
      }

      entry = { config, capabilities, thread };
    } else {
      const module = await import(config.scriptPath) as ExportedHandler | { default: ExportedHandler };
      const handler: ExportedHandler = "default" in module
        ? (module as { default: ExportedHandler }).default
        : module;

      const capabilities = this.getHandlerCapabilities(handler);
      if (!capabilities.fetch) throw new Error(`Worker "${config.name}" must export a fetch handler`);

      const env = createBindings(config.bindings, {
        dataDir: this.dataDir,
        config: this.platformConfig,
        doCoordinator: this.doCoordinator,
        queueBroker: this.queueBroker,
        dispatchFetch: (request) => this.dispatchFetch(request),
      });

      entry = { config, capabilities, module: handler, env };
    }

    const nextRoutes: RouteEntry[] = (config.routes ?? []).map((route) => ({
      pattern: this.routeToRegex(route),
      workerId: config.id,
      route,
    }));

    const previousQueueBindings = this.workerQueueBindings.get(config.id) ?? [];
    const nextQueueBindings = entry.capabilities.queue ? this.getQueueBindingIds(config) : [];

    this.workers.set(config.id, entry);
    this.routeMap = [
      ...this.routeMap.filter((route) => route.workerId !== config.id),
      ...nextRoutes,
    ];

    if (this.queueBroker) {
      for (const queueName of previousQueueBindings) {
        if (!nextQueueBindings.includes(queueName)) {
          this.queueBroker.unregisterConsumer(queueName);
        }
      }

      if (entry.capabilities.queue) {
        for (const queueName of nextQueueBindings) {
          this.queueBroker.registerConsumer(queueName, async (batch: MessageBatch) => {
            if (this.closing) return;

            if (entry.thread) {
              const dispatch = entry.thread.dispatchQueue(batch);
              this.trackWaitUntil(config.id, "queue", dispatch.waitUntil);
              await this.trackInvocation(config.id, "queue", async () => {
                const { cpuTimeMs } = await dispatch.result;
                this.logCpuTimeIfNeeded(config.id, "queue", cpuTimeMs);
              });
              return;
            }

            const ctx = this.createContext(config.id, "queue");
            await this.trackInvocation(config.id, "queue", async () => {
              await this.measureInvocation(config.id, "queue", async () => {
                await entry.module!.queue!(batch, entry.env!, ctx);
              });
            });
          });
        }
      }
    } else if (nextQueueBindings.length > 0) {
      this.logger.warn("queue_consumer_binding_unavailable", { workerId: config.id, queues: nextQueueBindings });
    }

    this.workerQueueBindings.set(config.id, nextQueueBindings);

    if (previousEntry?.thread && previousEntry.thread !== entry.thread) {
      try {
        await previousEntry.thread.terminate();
      } catch (error) {
        this.logger.warn("worker_thread_replace_terminate_failed", { workerId: config.id, error });
      }
    }

    this.logger.info("worker_deployed", {
      workerId: config.id,
      name: config.name,
      isolation: this.isolationMode,
      routes: nextRoutes.map((r) => r.route),
      queues: nextQueueBindings,
    });
  }

  async removeWorker(workerId: string): Promise<void> {
    const entry = this.workers.get(workerId);
    const queueBindings = this.workerQueueBindings.get(workerId) ?? [];

    if (this.queueBroker) {
      for (const queueName of queueBindings) this.queueBroker.unregisterConsumer(queueName);
    }

    this.workerQueueBindings.delete(workerId);
    this.workers.delete(workerId);
    this.routeMap = this.routeMap.filter((r) => r.workerId !== workerId);

    if (entry?.thread) {
      try {
        await entry.thread.terminate();
      } catch (error) {
        this.logger.warn("worker_thread_remove_terminate_failed", { workerId, error });
      }
    }

    this.logger.info("worker_removed", { workerId });
  }

  async dispatchFetch(request: Request): Promise<Response> {
    if (this.closing) return new Response("Runtime shutting down", { status: 503 });

    const url = new URL(request.url);
    const pathname = url.pathname;
    const serviceTarget = takeServiceBindingTarget(request);

    if (serviceTarget) {
      const target = this.getWorkerTarget(serviceTarget);

      if (!target) {
        this.logger.warn("service_binding_target_not_found", {
          serviceTarget,
          pathname,
        });
        return new Response("Service binding target unavailable", { status: 503 });
      }

      return this.invokeFetchWorker(target.workerId, target.entry, request, pathname);
    }

    for (const routeEntry of this.routeMap) {
      if (!routeEntry.pattern.test(pathname)) continue;

      const entry = this.workers.get(routeEntry.workerId);
      if (!entry?.capabilities.fetch) continue;

      return this.invokeFetchWorker(routeEntry.workerId, entry, request, pathname);
    }

    this.logger.debug("no_matching_worker_route", { pathname });
    return new Response("No worker found for this request", { status: 404 });
  }

  async dispatchScheduled(workerId: string, cron: string): Promise<void> {
    const entry = this.workers.get(workerId);
    if (!entry?.capabilities.scheduled) return;

    const controller: ScheduledController = { scheduledTime: Date.now(), cron, noRetry() {} };

    if (entry.thread) {
      const dispatch = entry.thread.dispatchScheduled(controller);
      this.trackWaitUntil(workerId, "scheduled", dispatch.waitUntil);
      await this.trackInvocation(workerId, "scheduled", async () => {
        const { cpuTimeMs } = await dispatch.result;
        this.logCpuTimeIfNeeded(workerId, "scheduled", cpuTimeMs);
      });
      return;
    }

    if (!entry.module?.scheduled) return;
    const ctx = this.createContext(workerId, "scheduled");
    await this.trackInvocation(workerId, "scheduled", async () => {
      await this.measureInvocation(workerId, "scheduled", async () => {
        await entry.module!.scheduled!(controller, entry.env!, ctx);
      });
    });
  }

  getWorkerIds(): string[] {
    return Array.from(this.workers.keys());
  }

  getWorkerByName(name: string): WorkerEntry | undefined {
    for (const entry of this.workers.values()) {
      if (entry.config.name === name) return entry;
    }
    return undefined;
  }

  getStats() {
    return {
      workers: this.workers.size,
      routes: this.routeMap.length,
      activeInvocations: this.activeInvocations.size,
      pendingWaitUntil: this.pendingWaitUntil.size,
      closing: this.closing,
    };
  }

  async drain(timeoutMs: number = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((this.activeInvocations.size > 0 || this.pendingWaitUntil.size > 0) && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    if (this.activeInvocations.size > 0 || this.pendingWaitUntil.size > 0) {
      this.logger.warn("runtime_drain_timeout", {
        activeInvocations: this.activeInvocations.size,
        pendingWaitUntil: this.pendingWaitUntil.size,
      });
    }
  }

  async close(timeoutMs: number = 10_000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.closing = true;
      if (this.queueBroker) {
        for (const queueNames of this.workerQueueBindings.values()) {
          for (const queueName of queueNames) this.queueBroker.unregisterConsumer(queueName);
        }
      }
      const threads = this.getIsolatedThreads();
      await this.drain(timeoutMs);
      await Promise.allSettled(threads.map((t) => t.terminate()));
      this.workers.clear();
      this.routeMap = [];
      this.workerQueueBindings.clear();
      await disposeBindingCache();
      this.logger.info("runtime_closed");
    })();
    return this.closePromise;
  }

  shutdown(): void {
    if (this.closePromise) return;
    if (this.activeInvocations.size === 0 && this.pendingWaitUntil.size === 0) {
      this.closing = true;
      if (this.queueBroker) {
        for (const queueNames of this.workerQueueBindings.values()) {
          for (const queueName of queueNames) this.queueBroker.unregisterConsumer(queueName);
        }
      }
      const threads = this.getIsolatedThreads();
      this.workers.clear();
      this.routeMap = [];
      this.workerQueueBindings.clear();
      this.closePromise = (async () => {
        await Promise.allSettled(threads.map((t) => t.terminate()));
        await disposeBindingCache();
        this.logger.info("runtime_closed");
      })();
      return;
    }
    void this.close();
  }

  private async invokeFetchWorker(
    workerId: string,
    entry: WorkerEntry,
    request: Request,
    pathname: string,
  ): Promise<Response> {
    if (entry.thread) {
      const dispatch = entry.thread.dispatchFetch(request);
      this.trackWaitUntil(workerId, "fetch", dispatch.waitUntil);

      return this.trackInvocation(workerId, "fetch", async () => {
        try {
          const { value, cpuTimeMs } = await dispatch.result;
          this.logCpuTimeIfNeeded(workerId, "fetch", cpuTimeMs);
          return value;
        } catch (error) {
          this.logger.error("worker_fetch_failed", { workerId, pathname, error });
          return new Response("Internal Worker Error", { status: 500 });
        }
      });
    }

    if (!entry.module?.fetch) {
      this.logger.warn("worker_fetch_handler_missing", { workerId, pathname });
      return new Response("Internal Worker Error", { status: 500 });
    }

    const ctx = this.createContext(workerId, "fetch");
    return this.trackInvocation(workerId, "fetch", async () => {
      try {
        return await this.measureInvocation(workerId, "fetch", async () => {
          return await entry.module!.fetch!(request, entry.env!, ctx);
        });
      } catch (error) {
        this.logger.error("worker_fetch_failed", { workerId, pathname, error });
        return new Response("Internal Worker Error", { status: 500 });
      }
    });
  }

  private getWorkerTarget(target: string): { workerId: string; entry: WorkerEntry } | null {
    const byId = this.workers.get(target);
    if (byId) {
      return { workerId: target, entry: byId };
    }

    for (const [workerId, entry] of this.workers.entries()) {
      if (entry.config.name === target) {
        return { workerId, entry };
      }
    }

    return null;
  }

  private createContext(workerId: string, kind: InvocationKind): ExecutionContext {
    return {
      waitUntil: (promise: Promise<unknown>): void => {
        this.trackWaitUntil(workerId, kind, promise);
      },
      passThroughOnException(): void {},
    };
  }

  private trackWaitUntil(workerId: string, kind: InvocationKind, promise: Promise<unknown>): void {
    const tracked = Promise.resolve(promise)
      .catch((error) => {
        this.logger.error("wait_until_rejected", { workerId, invocationKind: kind, error });
      })
      .finally(() => {
        this.pendingWaitUntil.delete(tracked);
      });
    this.pendingWaitUntil.add(tracked);
  }

  private trackInvocation<T>(workerId: string, kind: InvocationKind, work: () => Promise<T>): Promise<T> {
    const promise = Promise.resolve().then(work);
    this.activeInvocations.add(promise);
    promise
      .catch((error) => {
        this.logger.error("worker_invocation_rejected", { workerId, invocationKind: kind, error });
      })
      .finally(() => {
        this.activeInvocations.delete(promise);
      });
    return promise;
  }

  private async measureInvocation<T>(workerId: string, kind: InvocationKind, work: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    try {
      return await work();
    } finally {
      this.logCpuTimeIfNeeded(workerId, kind, performance.now() - startedAt);
    }
  }

  private logCpuTimeIfNeeded(workerId: string, kind: InvocationKind, cpuTimeMs: number): void {
    const limitMs = this.platformConfig.runtime.workerCpuTimeMs;
    if (cpuTimeMs <= limitMs) return;
    this.logger.warn("worker_cpu_time_exceeded", {
      workerId,
      invocationKind: kind,
      cpuTimeMs: Math.round(cpuTimeMs),
      limitMs,
    });
  }

  private getHandlerCapabilities(handler: ExportedHandler): WorkerCapabilities {
    return {
      fetch: typeof handler.fetch === "function",
      scheduled: typeof handler.scheduled === "function",
      queue: typeof handler.queue === "function",
    };
  }

  private getIsolatedThreads(): WorkerThread[] {
    return Array.from(this.workers.values())
      .map((e) => e.thread)
      .filter((t): t is WorkerThread => Boolean(t));
  }

  private getQueueBindingIds(config: WorkerConfig): string[] {
    const names = new Set<string>();
    for (const binding of Object.values(config.bindings)) {
      if (binding.type === "queue") names.add(binding.resourceId);
    }
    return Array.from(names);
  }

  private routeToRegex(route: string): RegExp {
    let pattern = route;
    if (pattern.includes("/") && !pattern.startsWith("/")) {
      pattern = pattern.slice(pattern.indexOf("/"));
    }
    pattern = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    pattern = pattern.replace(/\*/g, ".*");
    return new RegExp(`^${pattern}$`);
  }
}
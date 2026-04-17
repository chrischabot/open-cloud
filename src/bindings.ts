import type { BindingConfig, PlatformConfig } from "./types.ts";
import { createD1Database } from "./services/d1.ts";
import { createKVNamespace } from "./services/kv.ts";
import { createR2Bucket } from "./services/r2.ts";
import { createAiBinding } from "./services/ai.ts";
import { createVectorizeIndex } from "./services/vectorize.ts";
import { createBrowserBinding } from "./services/browser-rendering.ts";
import { createRateLimiterStore } from "./services/rate-limiter.ts";
import { createSecretsManager } from "./services/secrets.ts";
import { createHyperdrive } from "./services/hyperdrive.ts";
import { createAnalyticsEngineStore } from "./services/analytics-engine.ts";
import type { DurableObjectCoordinator } from "./services/durable-objects.ts";
import type { QueueBroker } from "./services/queues.ts";
import { createLogger } from "./logging.ts";
import { assertSafeResourceId } from "./validation.ts";

interface BindingFactoryDeps {
  dataDir: string;
  config: PlatformConfig;
  doCoordinator?: DurableObjectCoordinator;
  queueBroker?: QueueBroker;
  dispatchFetch?: (request: Request) => Promise<Response>;
}

type ClosableInstance = {
  close?: () => void;
  dispose?: () => void | Promise<void>;
  shutdown?: () => void | Promise<void>;
};

const instanceCache = new Map<string, unknown>();
const serviceBindingTargets = new WeakMap<Request, string>();
const logger = createLogger("bindings");
const SERVICE_BINDING_BASE_URL = "http://service-binding.internal";

function getCached<T>(key: string, factory: () => T): T {
  let instance = instanceCache.get(key) as T | undefined;

  if (!instance) {
    instance = factory();
    instanceCache.set(key, instance);
  }

  return instance;
}

function createServiceBindingRequest(input: RequestInfo | URL, init?: RequestInit): Request {
  if (typeof input === "string") {
    try {
      return new Request(input, init);
    } catch {
      return new Request(new URL(input, SERVICE_BINDING_BASE_URL), init);
    }
  }

  return new Request(input, init);
}

function markServiceBindingRequest(request: Request, targetWorker: string): void {
  serviceBindingTargets.set(request, targetWorker);
}

export function takeServiceBindingTarget(request: Request): string | undefined {
  const targetWorker = serviceBindingTargets.get(request);
  serviceBindingTargets.delete(request);
  return targetWorker;
}

async function disposeInstance(instance: unknown): Promise<void> {
  if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
    return;
  }

  const disposable = instance as ClosableInstance;

  try {
    if (typeof disposable.dispose === "function") {
      await disposable.dispose();
      return;
    }

    if (typeof disposable.shutdown === "function") {
      await disposable.shutdown();
      return;
    }

    if (typeof disposable.close === "function") {
      disposable.close();
    }
  } catch (error) {
    logger.warn("binding_instance_dispose_failed", { error });
  }
}

export function createBindings(
  configs: Record<string, BindingConfig>,
  deps: BindingFactoryDeps,
): Record<string, unknown> {
  const env: Record<string, unknown> = {};
  const durableObjectBindings: Array<[string, BindingConfig]> = [];

  for (const [name, bindingConfig] of Object.entries(configs)) {
    const resourceId = assertSafeResourceId(bindingConfig.resourceId, `binding "${name}" resource ID`);
    const config: BindingConfig = {
      ...bindingConfig,
      resourceId,
    };

    if (config.type === "durable_object") {
      durableObjectBindings.push([name, config]);
      continue;
    }

    switch (config.type) {
      case "kv":
        env[name] = getCached(`kv:${resourceId}`, () =>
          createKVNamespace(deps.dataDir, resourceId)
        );
        break;

      case "d1":
        env[name] = getCached(`d1:${resourceId}`, () =>
          createD1Database(deps.dataDir, resourceId)
        );
        break;

      case "r2":
        env[name] = getCached(`r2:${resourceId}`, () =>
          createR2Bucket(deps.dataDir, resourceId)
        );
        break;

      case "queue":
        if (deps.queueBroker) {
          env[name] = getCached(`queue:${resourceId}`, () =>
            deps.queueBroker!.createProducer(resourceId)
          );
        } else {
          logger.warn("queue_binding_unavailable", { bindingName: name, resourceId });
        }
        break;

      case "ai":
        env[name] = getCached(`ai:${deps.config.ai.defaultProvider}`, () =>
          createAiBinding(deps.config.ai.defaultProvider, deps.config.ai.providers)
        );
        break;

      case "vectorize":
        env[name] = getCached(`vectorize:${resourceId}`, () =>
          createVectorizeIndex(deps.dataDir, resourceId, {
            dimensions: 768,
            metric: "cosine",
          })
        );
        break;

      case "browser": {
        const serviceUrl = deps.config.services?.browserRendering?.serviceUrl ?? "http://localhost:8787";
        env[name] = getCached(`browser:${serviceUrl}`, () =>
          createBrowserBinding(serviceUrl)
        );
        break;
      }

      case "rate_limit": {
        const rateLimiterStore = getCached("rate_limit_store", () =>
          createRateLimiterStore(deps.dataDir)
        ) as import("./services/rate-limiter.ts").RateLimiterStore;
        env[name] = rateLimiterStore.createLimiter(resourceId, { limit: 100, period: 60 });
        break;
      }

      case "secret": {
        const secretsManager = getCached("secrets_manager", () =>
          createSecretsManager(deps.dataDir)
        ) as import("./services/secrets.ts").SecretsManager;
        const secretValue = secretsManager.getSecret("__global__", resourceId);
        env[name] = secretValue ?? "";
        break;
      }

      case "hyperdrive": {
        env[name] = getCached(`hyperdrive:${resourceId}`, () =>
          createHyperdrive(resourceId)
        );
        break;
      }

      case "analytics_engine": {
        const analyticsStore = getCached("analytics_store", () =>
          createAnalyticsEngineStore(deps.dataDir)
        ) as import("./services/analytics-engine.ts").AnalyticsEngineStore;
        env[name] = analyticsStore.createDataset(resourceId);
        break;
      }

      case "service":
        env[name] = {
          fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            if (!deps.dispatchFetch) {
              logger.warn("service_binding_unavailable", { bindingName: name, resourceId });
              return new Response(`Service binding "${name}" is unavailable`, { status: 503 });
            }

            const request = createServiceBindingRequest(input, init);
            markServiceBindingRequest(request, resourceId);
            return deps.dispatchFetch(request);
          },
        };
        break;
    }
  }

  for (const [name, config] of durableObjectBindings) {
    if (!deps.doCoordinator) {
      logger.warn("durable_object_binding_unavailable", {
        bindingName: name,
        resourceId: config.resourceId,
      });
      continue;
    }

    env[name] = deps.doCoordinator.createNamespace(config.resourceId, env);
  }

  return env;
}

export async function disposeBindingCache(): Promise<void> {
  const instances = Array.from(instanceCache.values());
  instanceCache.clear();

  await Promise.allSettled(
    instances.map((instance) => disposeInstance(instance)),
  );
}

export function clearBindingCache(): void {
  void disposeBindingCache();
}
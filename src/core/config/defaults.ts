/**
 * Default platform configuration values and merge/validation utilities.
 */
import * as path from "node:path";
import type { PlatformConfig } from "../../types.ts";

type PlatformServicesConfig = NonNullable<PlatformConfig["services"]>;

/**
 * Canonical default configuration matching the previous config.ts implementation.
 * Every field present in PlatformConfig is accounted for here.
 */
export const DEFAULT_PLATFORM_CONFIG: PlatformConfig = {
  gateway: {
    listenAddress: "0.0.0.0",
    port: 8080,
  },
  runtime: {
    maxWorkers: 64,
    workerMemoryLimitMb: 128,
    workerCpuTimeMs: 30000,
    isolation: "none",
  },
  storage: {
    dataDir: path.join(process.cwd(), "data"),
  },
  cron: {
    pollIntervalMs: 1000,
  },
  ai: {
    defaultProvider: "ollama",
    providers: {
      ollama: {
        baseUrl: "http://localhost:11434",
        providerType: "ollama",
        models: {
          "@cf/meta/llama-3.1-8b-instruct": "llama3.1:8b",
        },
      },
      openai: {
        baseUrl: "https://api.openai.com/v1",
        apiKeyEnvVar: "OPENAI_API_KEY",
        providerType: "openai",
        models: {
          "@cf/meta/llama-3.1-8b-instruct": "gpt-4o-mini",
        },
      },
    },
  },
  browser: {
    maxBrowsers: 4,
    pageTimeoutMs: 30000,
  },
  // services is intentionally omitted (undefined) — optional services are
  // only present when explicitly configured via overrides.
};

export function cloneDefaultPlatformConfig(): PlatformConfig {
  return structuredClone(DEFAULT_PLATFORM_CONFIG);
}

/**
 * Merge one or more partial config sources onto the defaults.
 * Preserves the exact same merge semantics as the previous config.ts loadConfig().
 */
export function mergePlatformConfig(
  ...sources: ReadonlyArray<Partial<PlatformConfig> | undefined>
): PlatformConfig {
  const config = cloneDefaultPlatformConfig();

  for (const source of sources) {
    if (!source) continue;
    applyPlatformConfigSource(config, source);
  }

  return finalizePlatformConfig(config);
}

function applyPlatformConfigSource(
  target: PlatformConfig,
  source: Partial<PlatformConfig>,
): void {
  if (source.gateway) {
    Object.assign(target.gateway, source.gateway);
  }

  if (source.runtime) {
    Object.assign(target.runtime, source.runtime);
  }

  if (source.storage) {
    Object.assign(target.storage, source.storage);
  }

  if (source.cron) {
    target.cron = {
      ...target.cron,
      ...source.cron,
    };
  }

  if (source.ai) {
    target.ai.defaultProvider =
      source.ai.defaultProvider ?? target.ai.defaultProvider;

    if (source.ai.providers) {
      for (const [name, provider] of Object.entries(source.ai.providers)) {
        target.ai.providers[name] = { ...provider };
      }
    }
  }

  if (source.browser) {
    Object.assign(target.browser, source.browser);
  }

  if (source.services) {
    mergeServices(target, source.services);
  }
}

function mergeServices(
  target: PlatformConfig,
  source: PlatformServicesConfig,
): void {
  const services = (target.services ?? {}) as PlatformServicesConfig;

  if (source.staticAssets) {
    services.staticAssets = {
      ...services.staticAssets,
      ...source.staticAssets,
      assetsDir: path.resolve(
        source.staticAssets.assetsDir ?? services.staticAssets?.assetsDir ?? "",
      ),
    };
  }

  if (source.aiGateway) {
    const existing = services.aiGateway;
    const next = source.aiGateway;

    services.aiGateway = {
      ...existing,
      ...next,
      providers: next.providers
        ? { ...(existing?.providers ?? {}), ...next.providers }
        : existing?.providers
          ? { ...existing.providers }
          : undefined,
      caching: next.caching
        ? { ...(existing?.caching ?? {}), ...next.caching }
        : existing?.caching
          ? { ...existing.caching }
          : undefined,
      rateLimit: next.rateLimit
        ? { ...(existing?.rateLimit ?? {}), ...next.rateLimit }
        : existing?.rateLimit
          ? { ...existing.rateLimit }
          : undefined,
      logging: next.logging
        ? { ...(existing?.logging ?? {}), ...next.logging }
        : existing?.logging
          ? { ...existing.logging }
          : undefined,
      fallback: next.fallback
        ? {
            ...(existing?.fallback ?? {}),
            ...next.fallback,
            providerOrder: next.fallback.providerOrder
              ? [...next.fallback.providerOrder]
              : existing?.fallback?.providerOrder
                ? [...existing.fallback.providerOrder]
                : undefined,
          }
        : existing?.fallback
          ? {
              ...existing.fallback,
              providerOrder: existing.fallback.providerOrder
                ? [...existing.fallback.providerOrder]
                : undefined,
            }
          : undefined,
    };
  }

  if (source.browserRendering) {
    services.browserRendering = {
      ...(services.browserRendering ?? {}),
      ...source.browserRendering,
    };
  }

  if (source.mcp) {
    services.mcp = {
      ...(services.mcp ?? {}),
      ...source.mcp,
    };
  }

  if (source.oauth) {
    services.oauth = {
      ...(services.oauth ?? {}),
      ...source.oauth,
    };
  }

  target.services = Object.keys(services).length > 0 ? services : undefined;
}

function finalizePlatformConfig(config: PlatformConfig): PlatformConfig {
  config.runtime.isolation = config.runtime.isolation ?? "none";
  config.storage.dataDir = path.resolve(config.storage.dataDir);
  config.cron = {
    pollIntervalMs: config.cron?.pollIntervalMs ?? 1000,
  };

  if (config.services?.staticAssets) {
    config.services.staticAssets.assetsDir = path.resolve(
      config.services.staticAssets.assetsDir,
    );
  }

  validatePlatformConfig(config);

  if (config.services && Object.keys(config.services).length === 0) {
    config.services = undefined;
  }

  return config;
}

/**
 * Validate all PlatformConfig fields. This is an exact port of the validation
 * logic from the previous config.ts validateConfig() function.
 */
export function validatePlatformConfig(config: PlatformConfig): PlatformConfig {
  if (!config.gateway.listenAddress.trim()) {
    throw new Error("Gateway listenAddress must be a non-empty string");
  }

  if (
    !Number.isInteger(config.gateway.port) ||
    config.gateway.port < 0 ||
    config.gateway.port > 65535
  ) {
    throw new Error("Gateway port must be an integer between 0 and 65535");
  }

  if (
    !Number.isInteger(config.runtime.maxWorkers) ||
    config.runtime.maxWorkers < 1
  ) {
    throw new Error("runtime.maxWorkers must be a positive integer");
  }

  if (
    !Number.isFinite(config.runtime.workerMemoryLimitMb) ||
    config.runtime.workerMemoryLimitMb < 1
  ) {
    throw new Error("runtime.workerMemoryLimitMb must be greater than 0");
  }

  if (
    !Number.isFinite(config.runtime.workerCpuTimeMs) ||
    config.runtime.workerCpuTimeMs < 1
  ) {
    throw new Error("runtime.workerCpuTimeMs must be greater than 0");
  }

  if (
    config.runtime.isolation !== undefined &&
    config.runtime.isolation !== "none" &&
    config.runtime.isolation !== "isolate"
  ) {
    throw new Error('runtime.isolation must be either "none" or "isolate"');
  }

  if (!config.storage.dataDir.trim()) {
    throw new Error("storage.dataDir must be a non-empty string");
  }

  if (config.cron?.pollIntervalMs !== undefined) {
    if (!Number.isInteger(config.cron.pollIntervalMs) || config.cron.pollIntervalMs < 1) {
      throw new Error("cron.pollIntervalMs must be a positive integer");
    }
  }

  if (!(config.ai.defaultProvider in config.ai.providers)) {
    throw new Error(
      `AI default provider "${config.ai.defaultProvider}" is not configured`,
    );
  }

  if (
    !Number.isInteger(config.browser.maxBrowsers) ||
    config.browser.maxBrowsers < 1
  ) {
    throw new Error("browser.maxBrowsers must be a positive integer");
  }

  if (
    !Number.isInteger(config.browser.pageTimeoutMs) ||
    config.browser.pageTimeoutMs < 1
  ) {
    throw new Error("browser.pageTimeoutMs must be a positive integer");
  }

  if (config.services?.staticAssets) {
    if (!config.services.staticAssets.assetsDir.trim()) {
      throw new Error(
        "services.staticAssets.assetsDir must be a non-empty string",
      );
    }

    if (config.services.staticAssets.routePrefix) {
      config.services.staticAssets.routePrefix = normalizeRoutePrefix(
        config.services.staticAssets.routePrefix,
        "services.staticAssets.routePrefix",
      );
    }
  }

  if (config.services?.aiGateway?.routePrefix) {
    config.services.aiGateway.routePrefix = normalizeRoutePrefix(
      config.services.aiGateway.routePrefix,
      "services.aiGateway.routePrefix",
    );
  }

  if (config.services?.browserRendering?.routePrefix) {
    config.services.browserRendering.routePrefix = normalizeRoutePrefix(
      config.services.browserRendering.routePrefix,
      "services.browserRendering.routePrefix",
    );
  }

  if (config.services?.mcp?.routePrefix) {
    config.services.mcp.routePrefix = normalizeRoutePrefix(
      config.services.mcp.routePrefix,
      "services.mcp.routePrefix",
    );
  }

  if (config.services?.oauth?.routePrefix) {
    config.services.oauth.routePrefix = normalizeRoutePrefix(
      config.services.oauth.routePrefix,
      "services.oauth.routePrefix",
    );
  }

  return config;
}

function normalizeRoutePrefix(
  prefix: string,
  label: string = "route prefix",
): string {
  if (!prefix.startsWith("/")) {
    throw new Error(`${label} must start with "/"`);
  }

  if (prefix.length > 1 && prefix.endsWith("/")) {
    return prefix.slice(0, -1);
  }

  return prefix;
}
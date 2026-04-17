/**
 * Effect v4 PlatformConfigService — resolves a validated PlatformConfig
 * from defaults, environment variables, and optional caller-provided overrides.
 */
import { Context, Effect, Layer } from "effect";
import type { PlatformConfig } from "../../types.ts";
import {
  ConfigDecodeError,
  ConfigLoadError,
  type PlatformConfigError,
} from "../errors.ts";
import { mergePlatformConfig } from "./defaults.ts";

/**
 * Strictly parse a string as an integer. Rejects partial parses like "123abc",
 * empty strings, and non-numeric values. Trims whitespace before parsing.
 */
function strictParseInt(name: string, raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`Environment variable ${name} is empty; expected an integer`);
  }
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Environment variable ${name} must be a valid integer, got "${raw}"`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new Error(`Environment variable ${name} must be a valid integer, got "${raw}"`);
  }
  return value;
}

/**
 * Strictly parse a string as a number. Rejects partial parses, empty strings,
 * and non-numeric values. Trims whitespace before parsing.
 */
function strictParseFloat(name: string, raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`Environment variable ${name} is empty; expected a number`);
  }
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    throw new Error(`Environment variable ${name} must be a valid number, got "${raw}"`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new Error(`Environment variable ${name} must be a valid number, got "${raw}"`);
  }
  return value;
}

/**
 * Strictly parse a string as JSON. Throws with a descriptive error on failure.
 */
function strictParseJson<T>(name: string, raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (cause) {
    throw new Error(
      `Environment variable ${name} contains invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/**
 * Check if an environment variable is set (present in process.env).
 * Returns the raw string value or undefined. Does NOT use truthiness —
 * an empty string is considered "set" and will be returned.
 */
function getEnv(name: string): string | undefined {
  return process.env[name] !== undefined ? process.env[name] : undefined;
}

/**
 * Read environment-based configuration overrides from process.env.
 * Uses strict parsing: invalid numeric values, empty required values,
 * and malformed JSON all throw immediately with descriptive errors.
 */
function readEnvironmentOverrides(): Partial<PlatformConfig> {
  const overrides: Partial<PlatformConfig> = {};

  // Gateway
  const gatewayAddress = getEnv("PLATFORM_GATEWAY_LISTEN_ADDRESS");
  const gatewayPortRaw = getEnv("PLATFORM_GATEWAY_PORT");
  if (gatewayAddress !== undefined || gatewayPortRaw !== undefined) {
    const gateway: Partial<PlatformConfig["gateway"]> = {};
    if (gatewayAddress !== undefined) gateway.listenAddress = gatewayAddress;
    if (gatewayPortRaw !== undefined) gateway.port = strictParseInt("PLATFORM_GATEWAY_PORT", gatewayPortRaw);
    overrides.gateway = gateway as PlatformConfig["gateway"];
  }

  // Runtime
  const maxWorkersRaw = getEnv("PLATFORM_RUNTIME_MAX_WORKERS");
  const memoryLimitRaw = getEnv("PLATFORM_RUNTIME_WORKER_MEMORY_LIMIT_MB");
  const cpuTimeRaw = getEnv("PLATFORM_RUNTIME_WORKER_CPU_TIME_MS");
  const isolation = getEnv("PLATFORM_RUNTIME_ISOLATION");
  if (maxWorkersRaw !== undefined || memoryLimitRaw !== undefined || cpuTimeRaw !== undefined || isolation !== undefined) {
    const runtime: Partial<PlatformConfig["runtime"]> = {};
    if (maxWorkersRaw !== undefined) runtime.maxWorkers = strictParseInt("PLATFORM_RUNTIME_MAX_WORKERS", maxWorkersRaw);
    if (memoryLimitRaw !== undefined) runtime.workerMemoryLimitMb = strictParseFloat("PLATFORM_RUNTIME_WORKER_MEMORY_LIMIT_MB", memoryLimitRaw);
    if (cpuTimeRaw !== undefined) runtime.workerCpuTimeMs = strictParseFloat("PLATFORM_RUNTIME_WORKER_CPU_TIME_MS", cpuTimeRaw);
    if (isolation !== undefined) runtime.isolation = isolation as PlatformConfig["runtime"]["isolation"];
    overrides.runtime = runtime as PlatformConfig["runtime"];
  }

  // Storage
  const dataDir = getEnv("PLATFORM_STORAGE_DATA_DIR");
  if (dataDir !== undefined) {
    overrides.storage = { dataDir };
  }

  // AI
  const aiProvider = getEnv("PLATFORM_AI_DEFAULT_PROVIDER");
  const aiProvidersJson = getEnv("PLATFORM_AI_PROVIDERS_JSON");
  if (aiProvider !== undefined || aiProvidersJson !== undefined) {
    const ai: Partial<PlatformConfig["ai"]> = {};
    if (aiProvider !== undefined) ai.defaultProvider = aiProvider;
    if (aiProvidersJson !== undefined) {
      ai.providers = strictParseJson<PlatformConfig["ai"]["providers"]>(
        "PLATFORM_AI_PROVIDERS_JSON",
        aiProvidersJson,
      );
    }
    overrides.ai = ai as PlatformConfig["ai"];
  }

  // Browser
  const chromePath = getEnv("PLATFORM_BROWSER_CHROME_PATH");
  const maxBrowsersRaw = getEnv("PLATFORM_BROWSER_MAX_BROWSERS");
  const pageTimeoutRaw = getEnv("PLATFORM_BROWSER_PAGE_TIMEOUT_MS");
  if (chromePath !== undefined || maxBrowsersRaw !== undefined || pageTimeoutRaw !== undefined) {
    const browser: Partial<PlatformConfig["browser"]> = {};
    if (chromePath !== undefined) browser.chromePath = chromePath;
    if (maxBrowsersRaw !== undefined) browser.maxBrowsers = strictParseInt("PLATFORM_BROWSER_MAX_BROWSERS", maxBrowsersRaw);
    if (pageTimeoutRaw !== undefined) browser.pageTimeoutMs = strictParseInt("PLATFORM_BROWSER_PAGE_TIMEOUT_MS", pageTimeoutRaw);
    overrides.browser = browser as PlatformConfig["browser"];
  }

  // Services (via JSON)
  const servicesJson = getEnv("PLATFORM_SERVICES_JSON");
  if (servicesJson !== undefined) {
    overrides.services = strictParseJson<NonNullable<PlatformConfig["services"]>>(
      "PLATFORM_SERVICES_JSON",
      servicesJson,
    );
  }

  return overrides;
}

export interface PlatformConfigServiceOptions {
  readonly overrides?: Partial<PlatformConfig>;
}

export class PlatformConfigService extends Context.Service<
  PlatformConfigService,
  {
    readonly get: Effect.Effect<PlatformConfig, PlatformConfigError>;
  }
>()("@platform/core/PlatformConfig") {
  static readonly layer = (options: PlatformConfigServiceOptions = {}) =>
    Layer.effect(
      PlatformConfigService,
      Effect.gen(function* () {
        const envOverrides = yield* Effect.try({
          try: () => readEnvironmentOverrides(),
          catch: (cause) =>
            new ConfigLoadError({
              message: cause instanceof Error
                ? cause.message
                : "Failed to load platform configuration from environment",
              cause,
            }),
        });

        const config = yield* Effect.try({
          try: () => mergePlatformConfig(envOverrides, options.overrides),
          catch: (cause) =>
            new ConfigDecodeError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        });

        return {
          get: Effect.try({
            try: () => structuredClone(config),
            catch: (cause) =>
              new ConfigDecodeError({
                message: "Failed to clone platform configuration",
                cause,
              }),
          }),
        };
      }),
    );

  static readonly fromConfig = (config: PlatformConfig) =>
    Layer.succeed(PlatformConfigService, {
      get: Effect.try({
        try: () => structuredClone(config),
        catch: (cause) =>
          new ConfigDecodeError({
            message: "Failed to clone platform configuration",
            cause,
          }),
      }),
    });
}
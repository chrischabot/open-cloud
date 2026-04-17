/**
 * Application composition root.
 * Builds the full Effect service layer graph for the platform.
 * Services are composed in dependency order (leaves first, composites last).
 */
import { Layer } from "effect";
import { PlatformConfigService } from "../core/config/PlatformConfigService.ts";
import { platformLoggerLayer } from "../core/observability/Logging.ts";
import {
  makeTracingLayer,
  tracingLayer,
  type TracingOptions,
} from "../core/observability/Tracing.ts";
import { PlatformPaths } from "../core/paths/PlatformPaths.ts";
import type { PlatformConfig } from "../types.ts";

// Service layers (all wrap existing implementations)
import { KVServiceLive } from "../services/kv/live.ts";
import { D1ServiceLive } from "../services/d1/live.ts";
import { R2ServiceLive } from "../services/r2/live.ts";
import { VectorizeServiceLive } from "../services/vectorize/live.ts";
import { QueuesServiceLive } from "../services/queues/live.ts";
import { DurableObjectsServiceLive } from "../services/durable-objects/live.ts";
import { WorkersAIServiceLive } from "../services/workers-ai/live.ts";
import { AIGatewayServiceLive } from "../services/ai-gateway/live.ts";
import { StaticAssetsServiceLive } from "../services/static-assets/live.ts";
import { BrowserRenderingServiceLive } from "../services/browser-rendering/live.ts";
import { McpServiceLive } from "../services/mcp/live.ts";
import { OAuthServiceLive } from "../services/oauth/live.ts";
import { CacheServiceLive } from "../services/cache/live.ts";
import { CronServiceLive } from "../services/cron/live.ts";
import { RateLimiterServiceLive } from "../services/rate-limiter/live.ts";
import { SecretsServiceLive } from "../services/secrets/live.ts";
import { HyperdriveServiceLive } from "../services/hyperdrive/live.ts";
import { AnalyticsEngineServiceLive } from "../services/analytics-engine/live.ts";
import { EmailServiceLive } from "../services/email/live.ts";
import { WorkflowsServiceLive } from "../services/workflows/live.ts";

// ============================================================================
// Layer options
// ============================================================================

export interface AppLayerOptions {
  readonly overrides?: Partial<PlatformConfig>;
  readonly tracing?: TracingOptions;
}

// ============================================================================
// Depth 0: Foundation layers
// ============================================================================

const defaultConfigLayer = PlatformConfigService.layer();

const defaultPathsLayer = PlatformPaths.layer.pipe(
  Layer.provide(defaultConfigLayer),
);

/** Core infrastructure: config + paths + logging + tracing */
export const coreLayer = Layer.mergeAll(
  defaultConfigLayer,
  defaultPathsLayer,
  platformLoggerLayer,
  tracingLayer,
);

// ============================================================================
// Depth 1: Independent leaf services
// ============================================================================

export const leafServiceLayer = Layer.mergeAll(
  KVServiceLive,
  D1ServiceLive,
  R2ServiceLive,
  VectorizeServiceLive,
  RateLimiterServiceLive,
  SecretsServiceLive,
  CacheServiceLive,
  AnalyticsEngineServiceLive,
);

export const providerServiceLayer = Layer.mergeAll(
  WorkersAIServiceLive,
  HyperdriveServiceLive,
  StaticAssetsServiceLive,
  BrowserRenderingServiceLive,
  EmailServiceLive,
  OAuthServiceLive,
);

// ============================================================================
// Depth 2: Stateful platform services
// ============================================================================

export const statefulServiceLayer = Layer.mergeAll(
  QueuesServiceLive,
  DurableObjectsServiceLive,
);

// ============================================================================
// Depth 3: Composite services
// ============================================================================

export const compositeServiceLayer = Layer.mergeAll(
  AIGatewayServiceLive,
  McpServiceLive,
  WorkflowsServiceLive,
  CronServiceLive,
);

// ============================================================================
// Full app layer composition
// ============================================================================

export const appLayer = compositeServiceLayer.pipe(
  Layer.provideMerge(statefulServiceLayer),
  Layer.provideMerge(providerServiceLayer),
  Layer.provideMerge(leafServiceLayer),
  Layer.provideMerge(coreLayer),
);

export const makeCoreLayer = (options: AppLayerOptions = {}) => {
  if (!options.overrides && !options.tracing) {
    return coreLayer;
  }

  const configLayer = PlatformConfigService.layer({
    overrides: options.overrides,
  });

  const pathsLayer = PlatformPaths.layer.pipe(
    Layer.provide(configLayer),
  );

  return Layer.mergeAll(
    configLayer,
    pathsLayer,
    platformLoggerLayer,
    makeTracingLayer(options.tracing),
  );
};

export const makeAppLayer = (options: AppLayerOptions = {}) => {
  const core = makeCoreLayer(options);

  return compositeServiceLayer.pipe(
    Layer.provideMerge(statefulServiceLayer),
    Layer.provideMerge(providerServiceLayer),
    Layer.provideMerge(leafServiceLayer),
    Layer.provideMerge(core),
  );
};
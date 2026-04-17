// ============================================================================
// Core types (Cloudflare-compatible interfaces)
// ============================================================================

export type {
  KVNamespace,
  D1Database,
  D1PreparedStatement,
  R2Bucket,
  R2Object,
  R2ObjectBody,
  DurableObjectNamespace,
  DurableObjectStub,
  DurableObjectState,
  DurableObjectStorage,
  Queue,
  MessageBatch,
  Message,
  Ai,
  VectorizeIndex,
  VectorizeVector,
  VectorizeMatches,
  ExecutionContext,
  ExportedHandler,
  ScheduledController,
  PlatformConfig,
  CronConfig,
  WorkerConfig,
  BindingConfig,
  StaticAssetsServiceConfig,
  AIGatewayServiceConfig,
  BrowserRenderingServiceConfig,
  McpServiceConfig,
  OAuthServiceConfig,
  RateLimiter,
  RateLimitResult,
  RateLimitOptions,
  Hyperdrive,
  AnalyticsEngineDataset,
  AnalyticsEngineDataPoint,
} from "./types.ts";

// ============================================================================
// Legacy service implementations (backward compatibility)
// ============================================================================

export { D1DatabaseImpl, createD1Database } from "./services/d1.ts";
export { KVNamespaceImpl, createKVNamespace } from "./services/kv.ts";
export { R2BucketImpl, createR2Bucket } from "./services/r2.ts";
export {
  DurableObjectCoordinator,
  DurableObjectStorageImpl,
  TransactionRolledBack,
  createDurableObjectCoordinator,
} from "./services/durable-objects.ts";
export { QueueProducer, QueueBroker, createQueueBroker } from "./services/queues.ts";
export { WorkersAiImpl, createAiBinding } from "./services/ai.ts";
export { VectorizeIndexImpl, createVectorizeIndex } from "./services/vectorize.ts";
export { AIGateway, createAIGateway } from "./services/ai-gateway.ts";
export { StaticAssetServer, createStaticAssetServer } from "./services/static-assets.ts";
export {
  BrowserBinding,
  BrowserRenderingServer,
  createBrowserBinding,
  createBrowserRenderingServer,
} from "./services/browser-rendering.ts";
export { McpServer, OAuthProvider, createMcpServer, createOAuthProvider } from "./services/mcp.ts";

// New legacy services
export { CronScheduler, parseCron, matchesCron, computeNextRun, createCronScheduler } from "./services/cron-scheduler.ts";
export { RateLimiterImpl, RateLimiterStore, createRateLimiterStore } from "./services/rate-limiter.ts";
export { SecretsManager, createSecretsManager } from "./services/secrets.ts";
export { CacheImpl, CacheStorageImpl, createCacheStorage } from "./services/cache.ts";
export { HyperdriveImpl, createHyperdrive } from "./services/hyperdrive.ts";
export { AnalyticsEngineDatasetImpl, AnalyticsEngineStore, createAnalyticsEngineStore } from "./services/analytics-engine.ts";
export { createEmailMessage, createEmailRouter, EmailRouter } from "./services/email.ts";
export { WorkflowEngine, createWorkflowEngine } from "./services/workflows.ts";
export { renderMetrics } from "./services/metrics.ts";

// ============================================================================
// Effect v4 service modules
// ============================================================================

// Core infrastructure
export { PlatformConfigService } from "./core/config/PlatformConfigService.ts";
export { PlatformPaths } from "./core/paths/PlatformPaths.ts";
export { platformLoggerLayer } from "./core/observability/Logging.ts";
export { tracingLayer, makeTracingLayer } from "./core/observability/Tracing.ts";
export type { ResourceId } from "./core/ids.ts";
export { decodeResourceIdSync, isResourceId } from "./core/ids.ts";

// Effect service definitions
export { KVService } from "./services/kv/KVService.ts";
export { KVServiceLive } from "./services/kv/live.ts";
export { D1Service } from "./services/d1/D1Service.ts";
export { D1ServiceLive } from "./services/d1/live.ts";
export { R2Service } from "./services/r2/R2Service.ts";
export { R2ServiceLive } from "./services/r2/live.ts";
export { VectorizeService } from "./services/vectorize/VectorizeService.ts";
export { VectorizeServiceLive } from "./services/vectorize/live.ts";
export { QueuesService } from "./services/queues/QueuesService.ts";
export { QueuesServiceLive } from "./services/queues/live.ts";
export { DurableObjectsService } from "./services/durable-objects/DurableObjectsService.ts";
export { DurableObjectsServiceLive } from "./services/durable-objects/live.ts";
export { WorkersAIService } from "./services/workers-ai/WorkersAIService.ts";
export { WorkersAIServiceLive } from "./services/workers-ai/live.ts";
export { AIGatewayService } from "./services/ai-gateway/AIGatewayService.ts";
export { AIGatewayServiceLive } from "./services/ai-gateway/live.ts";
export { StaticAssetsService } from "./services/static-assets/StaticAssetsService.ts";
export { StaticAssetsServiceLive } from "./services/static-assets/live.ts";
export { BrowserRenderingService } from "./services/browser-rendering/BrowserRenderingService.ts";
export { BrowserRenderingServiceLive } from "./services/browser-rendering/live.ts";
export { McpService } from "./services/mcp/McpService.ts";
export { McpServiceLive } from "./services/mcp/live.ts";
export { OAuthService } from "./services/oauth/OAuthService.ts";
export { OAuthServiceLive } from "./services/oauth/live.ts";
export { CacheService } from "./services/cache/CacheService.ts";
export { CacheServiceLive } from "./services/cache/live.ts";
export { CronService } from "./services/cron/CronService.ts";
export { CronServiceLive } from "./services/cron/live.ts";
export { RateLimiterService } from "./services/rate-limiter/RateLimiterService.ts";
export { RateLimiterServiceLive } from "./services/rate-limiter/live.ts";
export { SecretsService } from "./services/secrets/SecretsService.ts";
export { SecretsServiceLive } from "./services/secrets/live.ts";
export { HyperdriveService } from "./services/hyperdrive/HyperdriveService.ts";
export { HyperdriveServiceLive } from "./services/hyperdrive/live.ts";
export { AnalyticsEngineService } from "./services/analytics-engine/AnalyticsEngineService.ts";
export { AnalyticsEngineServiceLive } from "./services/analytics-engine/live.ts";
export { EmailService } from "./services/email/EmailService.ts";
export { EmailServiceLive } from "./services/email/live.ts";
export { WorkflowsService } from "./services/workflows/WorkflowsService.ts";
export { WorkflowsServiceLive } from "./services/workflows/live.ts";

// Layer composition
export {
  coreLayer,
  appLayer,
  makeCoreLayer,
  makeAppLayer,
  type AppLayerOptions,
} from "./app/layers.ts";

// Runtime and server (legacy)
export { WorkerRuntime } from "./runtime.ts";
export { PlatformServer } from "./server.ts";
export { createBindings, clearBindingCache, disposeBindingCache, takeServiceBindingTarget } from "./bindings.ts";
export { loadConfig, ensureDataDirs, getDataDir } from "./config.ts";

// Testing helpers
export { runEffect, runEffectWith, makeTestLayer, withTempDir } from "./testing/BunEffect.ts";
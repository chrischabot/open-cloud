/**
 * Core type definitions for the Cloudflare replica platform.
 * These mirror the @cloudflare/workers-types interfaces.
 */

// ============================================================================
// KV Namespace Types
// ============================================================================

export interface KVNamespaceListKey<Metadata = unknown> {
  name: string;
  expiration?: number;
  metadata?: Metadata;
}

export type KVNamespaceListResult<Metadata = unknown> = {
  keys: KVNamespaceListKey<Metadata>[];
  list_complete: boolean;
  cursor?: string;
  cacheStatus: string | null;
};

export interface KVNamespaceGetOptions<Type> {
  type: Type;
  cacheTtl?: number;
}

export interface KVNamespacePutOptions {
  expiration?: number;
  expirationTtl?: number;
  metadata?: unknown | null;
}

export interface KVNamespaceGetWithMetadataResult<Value, Metadata> {
  value: Value | null;
  metadata: Metadata | null;
  cacheStatus: string | null;
}

export interface KVNamespaceListOptions {
  limit?: number;
  prefix?: string | null;
  cursor?: string | null;
}

export interface KVNamespace<Key extends string = string> {
  get(key: Key, options?: Partial<KVNamespaceGetOptions<undefined>>): Promise<string | null>;
  get(key: Key, type: "text"): Promise<string | null>;
  get<ExpectedValue = unknown>(key: Key, type: "json"): Promise<ExpectedValue | null>;
  get(key: Key, type: "arrayBuffer"): Promise<ArrayBuffer | null>;
  get(key: Key, type: "stream"): Promise<ReadableStream | null>;
  list<Metadata = unknown>(options?: KVNamespaceListOptions): Promise<KVNamespaceListResult<Metadata>>;
  put(key: Key, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: KVNamespacePutOptions): Promise<void>;
  getWithMetadata<Metadata = unknown>(key: Key, options?: Partial<KVNamespaceGetOptions<undefined>>): Promise<KVNamespaceGetWithMetadataResult<string, Metadata>>;
  getWithMetadata<Metadata = unknown>(key: Key, type: "text"): Promise<KVNamespaceGetWithMetadataResult<string, Metadata>>;
  getWithMetadata<ExpectedValue = unknown, Metadata = unknown>(key: Key, type: "json"): Promise<KVNamespaceGetWithMetadataResult<ExpectedValue, Metadata>>;
  getWithMetadata<Metadata = unknown>(key: Key, type: "arrayBuffer"): Promise<KVNamespaceGetWithMetadataResult<ArrayBuffer, Metadata>>;
  getWithMetadata<Metadata = unknown>(key: Key, type: "stream"): Promise<KVNamespaceGetWithMetadataResult<ReadableStream, Metadata>>;
  delete(key: Key): Promise<void>;
}

// ============================================================================
// D1 Database Types
// ============================================================================

export interface D1Meta {
  duration: number;
  size_after: number;
  rows_read: number;
  rows_written: number;
  last_row_id: number;
  changed_db: boolean;
  changes: number;
  served_by_region?: string;
  served_by_primary?: boolean;
}

export interface D1Response {
  success: true;
  meta: D1Meta & Record<string, unknown>;
  error?: never;
}

export type D1Result<T = unknown> = D1Response & {
  results: T[];
};

export interface D1ExecResult {
  count: number;
  duration: number;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<D1ExecResult>;
  dump(): Promise<ArrayBuffer>;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
}

// ============================================================================
// R2 Bucket Types
// ============================================================================

export interface R2HTTPMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date;
}

export type R2Range =
  | { offset: number; length?: number }
  | { offset?: number; length: number }
  | { suffix: number };

export interface R2Conditional {
  etagMatches?: string;
  etagDoesNotMatch?: string;
  uploadedBefore?: Date;
  uploadedAfter?: Date;
  secondsGranularity?: boolean;
}

export interface R2GetOptions {
  onlyIf?: R2Conditional | Headers;
  range?: R2Range | Headers;
}

export interface R2PutOptions {
  onlyIf?: R2Conditional | Headers;
  httpMetadata?: R2HTTPMetadata | Headers;
  customMetadata?: Record<string, string>;
  md5?: ArrayBuffer | string;
  sha1?: ArrayBuffer | string;
  sha256?: ArrayBuffer | string;
  storageClass?: string;
}

export interface R2MultipartOptions {
  httpMetadata?: R2HTTPMetadata | Headers;
  customMetadata?: Record<string, string>;
  storageClass?: string;
}

export interface R2ListOptions {
  limit?: number;
  prefix?: string;
  cursor?: string;
  delimiter?: string;
  startAfter?: string;
}

export interface R2Checksums {
  readonly md5?: ArrayBuffer;
  readonly sha1?: ArrayBuffer;
  readonly sha256?: ArrayBuffer;
  toJSON(): R2StringChecksums;
}

export interface R2StringChecksums {
  md5?: string;
  sha1?: string;
  sha256?: string;
}

export interface R2Object {
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
  readonly checksums: R2Checksums;
  readonly uploaded: Date;
  readonly httpMetadata?: R2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
  readonly range?: R2Range;
  readonly storageClass: string;
  writeHttpMetadata(headers: Headers): void;
}

export interface R2ObjectBody extends R2Object {
  readonly body: ReadableStream;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T>(): Promise<T>;
  blob(): Promise<Blob>;
}

export type R2Objects = {
  objects: R2Object[];
  delimitedPrefixes: string[];
} & (
  | { truncated: true; cursor: string }
  | { truncated: false }
);

export interface R2UploadedPart {
  partNumber: number;
  etag: string;
}

export interface R2MultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(partNumber: number, value: ReadableStream | ArrayBuffer | string | Blob): Promise<R2UploadedPart>;
  abort(): Promise<void>;
  complete(uploadedParts: R2UploadedPart[]): Promise<R2Object>;
}

export interface R2Bucket {
  head(key: string): Promise<R2Object | null>;
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>;
  put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob, options?: R2PutOptions): Promise<R2Object>;
  createMultipartUpload(key: string, options?: R2MultipartOptions): Promise<R2MultipartUpload>;
  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload;
  delete(keys: string | string[]): Promise<void>;
  list(options?: R2ListOptions): Promise<R2Objects>;
}

// ============================================================================
// Durable Objects Types
// ============================================================================

export interface DurableObjectId {
  toString(): string;
  equals(other: DurableObjectId): boolean;
  readonly name?: string;
}

export interface DurableObjectGetOptions {
  allowConcurrency?: boolean;
  noCache?: boolean;
}

export interface DurableObjectPutOptions {
  allowConcurrency?: boolean;
  allowUnconfirmed?: boolean;
  noCache?: boolean;
}

export interface DurableObjectListOptions {
  start?: string;
  startAfter?: string;
  end?: string;
  prefix?: string;
  reverse?: boolean;
  limit?: number;
}

export interface DurableObjectTransaction {
  get<T = unknown>(key: string, options?: DurableObjectGetOptions): Promise<T | undefined>;
  get<T = unknown>(keys: string[], options?: DurableObjectGetOptions): Promise<Map<string, T>>;
  list<T = unknown>(options?: DurableObjectListOptions): Promise<Map<string, T>>;
  put<T>(key: string, value: T, options?: DurableObjectPutOptions): Promise<void>;
  put<T>(entries: Record<string, T>, options?: DurableObjectPutOptions): Promise<void>;
  delete(key: string, options?: DurableObjectPutOptions): Promise<boolean>;
  delete(keys: string[], options?: DurableObjectPutOptions): Promise<number>;
  rollback(): void;
  getAlarm(options?: DurableObjectGetOptions): Promise<number | null>;
  setAlarm(scheduledTime: number | Date, options?: DurableObjectPutOptions): Promise<void>;
  deleteAlarm(options?: DurableObjectPutOptions): Promise<void>;
}

export interface DurableObjectStorage {
  get<T = unknown>(key: string, options?: DurableObjectGetOptions): Promise<T | undefined>;
  get<T = unknown>(keys: string[], options?: DurableObjectGetOptions): Promise<Map<string, T>>;
  list<T = unknown>(options?: DurableObjectListOptions): Promise<Map<string, T>>;
  put<T>(key: string, value: T, options?: DurableObjectPutOptions): Promise<void>;
  put<T>(entries: Record<string, T>, options?: DurableObjectPutOptions): Promise<void>;
  delete(key: string, options?: DurableObjectPutOptions): Promise<boolean>;
  delete(keys: string[], options?: DurableObjectPutOptions): Promise<number>;
  deleteAll(options?: DurableObjectPutOptions): Promise<void>;
  transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T>;
  getAlarm(options?: DurableObjectGetOptions): Promise<number | null>;
  setAlarm(scheduledTime: number | Date, options?: DurableObjectPutOptions): Promise<void>;
  deleteAlarm(options?: DurableObjectPutOptions): Promise<void>;
  sync(): Promise<void>;
}

export interface DurableObjectState {
  readonly id: DurableObjectId;
  readonly storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  getTags(ws: WebSocket): string[];
  waitUntil(promise: Promise<unknown>): void;
}

export interface DurableObjectStub {
  readonly id: DurableObjectId;
  readonly name?: string;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespace {
  newUniqueId(): DurableObjectId;
  idFromName(name: string): DurableObjectId;
  idFromString(id: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

// ============================================================================
// Queue Types
// ============================================================================

export type QueueContentType = "text" | "bytes" | "json" | "v8";

export interface QueueSendOptions {
  contentType?: QueueContentType;
  delaySeconds?: number;
}

export interface QueueSendBatchOptions {
  delaySeconds?: number;
}

export interface MessageSendRequest<Body = unknown> {
  body: Body;
  contentType?: QueueContentType;
  delaySeconds?: number;
}

export interface QueueRetryOptions {
  delaySeconds?: number;
}

export interface Message<Body = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: Body;
  readonly attempts: number;
  retry(options?: QueueRetryOptions): void;
  ack(): void;
}

export interface MessageBatch<Body = unknown> {
  readonly messages: readonly Message<Body>[];
  readonly queue: string;
  retryAll(options?: QueueRetryOptions): void;
  ackAll(): void;
}

export interface Queue<Body = unknown> {
  send(message: Body, options?: QueueSendOptions): Promise<void>;
  sendBatch(messages: Iterable<MessageSendRequest<Body>>, options?: QueueSendBatchOptions): Promise<void>;
}

// ============================================================================
// Workers AI Types
// ============================================================================

export interface AiOptions {
  gateway?: AiGatewayOptions;
  prefix?: string;
  extraHeaders?: Record<string, string>;
}

export interface AiGatewayOptions {
  id: string;
  skipCache?: boolean;
  cacheTtl?: number;
}

export interface AiTextGenerationInput {
  prompt?: string;
  messages?: Array<{ role: string; content: string }>;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stream?: boolean;
}

export interface AiTextGenerationOutput {
  response?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export interface AiEmbeddingInput {
  text: string | string[];
}

export interface AiEmbeddingOutput {
  data: number[][];
  shape: number[];
}

export interface Ai {
  run(model: string, inputs: Record<string, unknown>, options?: AiOptions): Promise<unknown>;
}

// ============================================================================
// Vectorize Types
// ============================================================================

export interface VectorizeVector {
  id: string;
  values: number[] | Float32Array;
  namespace?: string;
  metadata?: Record<string, VectorizeVectorMetadata>;
}

export type VectorizeVectorMetadata = string | number | boolean | string[];

export interface VectorizeMatch {
  id: string;
  score: number;
  values?: number[] | Float32Array;
  namespace?: string;
  metadata?: Record<string, VectorizeVectorMetadata>;
}

export interface VectorizeMatches {
  matches: VectorizeMatch[];
  count: number;
}

export interface VectorizeVectorMutation {
  ids: string[];
  count: number;
}

export interface VectorizeQueryOptions {
  topK?: number;
  namespace?: string;
  returnValues?: boolean;
  returnMetadata?: boolean | "indexed" | "all";
  filter?: VectorizeVectorMetadataFilter;
}

export type VectorizeVectorMetadataFilter = Record<string, VectorizeVectorMetadataFilterOp>;
export type VectorizeVectorMetadataFilterOp =
  | { $eq: string | number | boolean }
  | { $ne: string | number | boolean }
  | { $in: (string | number | boolean)[] }
  | { $nin: (string | number | boolean)[] }
  | { $lt: number }
  | { $lte: number }
  | { $gt: number }
  | { $gte: number };

export interface VectorizeIndexConfig {
  dimensions: number;
  metric: "cosine" | "euclidean" | "dot-product";
}

export interface VectorizeIndexDetails {
  readonly id: string;
  name: string;
  description?: string;
  config: VectorizeIndexConfig;
  vectorsCount: number;
}

export interface VectorizeIndex {
  describe(): Promise<VectorizeIndexDetails>;
  query(vector: number[] | Float32Array, options?: VectorizeQueryOptions): Promise<VectorizeMatches>;
  insert(vectors: VectorizeVector[]): Promise<VectorizeVectorMutation>;
  upsert(vectors: VectorizeVector[]): Promise<VectorizeVectorMutation>;
  deleteByIds(ids: string[]): Promise<VectorizeVectorMutation>;
  getByIds(ids: string[]): Promise<VectorizeVector[]>;
}

// ============================================================================
// Scheduled Event Types
// ============================================================================

export interface ScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
  noRetry(): void;
}

// ============================================================================
// Worker Execution Context Types
// ============================================================================

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface ExportedHandler<Env = Record<string, unknown>> {
  fetch?(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response;
  scheduled?(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> | void;
  queue?(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void> | void;
}

// ============================================================================
// Rate Limiting Types
// ============================================================================

export interface RateLimitOptions {
  key: string;
}

export interface RateLimitResult {
  success: boolean;
}

export interface RateLimiter {
  limit(options: RateLimitOptions): Promise<RateLimitResult>;
}

// ============================================================================
// Hyperdrive Types
// ============================================================================

export interface Hyperdrive {
  readonly connectionString: string;
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

// ============================================================================
// Analytics Engine Types
// ============================================================================

export interface AnalyticsEngineDataPoint {
  indexes?: (string | null)[];
  doubles?: number[];
  blobs?: (string | null)[];
}

export interface AnalyticsEngineDataset {
  writeDataPoint(event?: AnalyticsEngineDataPoint): void;
}

// ============================================================================
// Binding Configuration Types
// ============================================================================

export type BindingType = "kv" | "r2" | "d1" | "durable_object" | "queue" | "ai" | "vectorize" | "browser" | "service" | "rate_limit" | "secret" | "hyperdrive" | "analytics_engine";

export interface BindingConfig {
  type: BindingType;
  name: string;
  resourceId: string;
}

export interface WorkerConfig {
  id: string;
  name: string;
  scriptPath: string;
  bindings: Record<string, BindingConfig>;
  routes?: string[];
  cronTriggers?: string[];
  durableObjectClasses?: string[];
}

// ============================================================================
// Platform Configuration Types
// ============================================================================

export interface CronConfig {
  pollIntervalMs?: number;
}

export interface StaticAssetsServiceConfig {
  assetsDir: string;
  routePrefix?: string;
  enableGzip?: boolean;
  immutableCacheControl?: string;
  mutableCacheControl?: string;
}

export interface AIGatewayServiceConfig {
  routePrefix?: string;
  providers?: Record<string, AiProviderConfig>;
  caching?: {
    enabled?: boolean;
    ttlSeconds?: number;
    maxCacheSize?: number;
  };
  rateLimit?: {
    requestsPerMinute?: number;
  };
  logging?: {
    enabled?: boolean;
  };
  fallback?: {
    enabled?: boolean;
    providerOrder?: string[];
  };
}

export interface BrowserRenderingServiceConfig {
  routePrefix?: string;
  serviceUrl?: string;
}

export interface McpServiceConfig {
  routePrefix?: string;
  name?: string;
  version?: string;
  oauthEnabled?: boolean;
}

export interface OAuthServiceConfig {
  routePrefix?: string;
}

export interface PlatformConfig {
  gateway: {
    listenAddress: string;
    port: number;
  };
  runtime: {
    maxWorkers: number;
    workerMemoryLimitMb: number;
    workerCpuTimeMs: number;
    isolation?: "none" | "isolate";
  };
  storage: {
    dataDir: string;
  };
  cron?: CronConfig;
  ai: {
    defaultProvider: string;
    providers: Record<string, AiProviderConfig>;
  };
  browser: {
    chromePath?: string;
    maxBrowsers: number;
    pageTimeoutMs: number;
  };
  services?: {
    staticAssets?: StaticAssetsServiceConfig;
    aiGateway?: AIGatewayServiceConfig;
    browserRendering?: BrowserRenderingServiceConfig;
    mcp?: McpServiceConfig;
    oauth?: OAuthServiceConfig;
  };
}

export interface AiProviderConfig {
  baseUrl: string;
  apiKeyEnvVar?: string;
  models?: Record<string, string>;
  /**
   * Provider API type. Determines endpoint paths and response format parsing.
   * - "openai": OpenAI-compatible API (default). Uses /chat/completions and /embeddings.
   * - "ollama": Ollama API. Uses /api/chat and /api/embed.
   * Falls back to port-based detection (port 11434 = Ollama) if not specified.
   */
  providerType?: "openai" | "ollama";
}
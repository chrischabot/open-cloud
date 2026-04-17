# Cloudflare Replica Platform

A self-hosted replica of the Cloudflare developer platform, built with **Bun** (TypeScript runtime) and backed by **SQLite** for storage. Implements 12 Cloudflare services with API-compatible interfaces and production hardening.

## Services

| Service | Cloudflare Equivalent | Implementation |
|---------|----------------------|----------------|
| **D1** | D1 Database | SQLite via `bun:sqlite` with full `prepare/bind/run/all/first/raw/batch` API |
| **KV** | Workers KV | SQLite-backed with TTL, metadata, cursor pagination, type-aware retrieval |
| **R2** | R2 Object Storage | Filesystem blobs + SQLite metadata, content-addressed, multipart uploads |
| **Durable Objects** | Durable Objects | Actor model with per-object SQLite, sequential processing, alarms with restart recovery |
| **Queues** | Cloudflare Queues | SQLite-persisted messages, retry with backoff, dead letters, crash recovery |
| **Workers AI** | Workers AI | Model routing proxy to OpenAI/Ollama/Anthropic providers |
| **Vectorize** | Vectorize | In-memory vector index with SQLite persistence, cosine/euclidean/dot-product search |
| **AI Gateway** | AI Gateway | Proxy with bounded caching, rate limiting, logging, analytics, provider fallback |
| **Static Assets** | Pages/Workers Assets | File serving with ETag, gzip, cache-control, symlink-safe path resolution |
| **Browser Rendering** | Browser Rendering | Chrome/Puppeteer Quick Actions (screenshot, PDF, scrape, content) |
| **MCP** | Managed MCP | MCP protocol server with tool/resource registration, Streamable HTTP transport |
| **OAuth** | Workers OAuth | OAuth 2.1 provider with authorization code flow, redirect_uri validation |

### Additional Features

| Feature | Implementation |
|---------|----------------|
| **Service Bindings** | Worker-to-Worker `env.SERVICE.fetch()` routed by worker id or name |
| **Cron Triggers** | Persistent cron scheduler with per-minute resolution, survives restarts |
| **Rate Limiter** | SQLite-backed sliding window rate limiting binding |
| **Secrets** | Encrypted secret storage with per-worker scoping |
| **Hyperdrive** | Connection string parsing for database clients |
| **Analytics Engine** | SQLite-backed event dataset writer |
| **Cache API** | SQLite-backed Request/Response cache with TTL |
| **Email Workers** | Email routing with forward/reply/reject actions |
| **Workflows** | Durable multi-step workflow execution with sleep and replay |
| **Worker Isolation** | Optional Bun Worker thread isolation with binding RPC |

## Quick Start

```bash
# Install dependencies
bun install

# Run tests (343 tests, 827 assertions)
bun test

# Start the platform server
bun start

# Start with file watching (dev mode)
bun run dev
```

## Production Features

- **Structured JSON logging** with configurable log levels (`PLATFORM_LOG_LEVEL=debug|info|warn|error`)
- **Graceful shutdown** — drains in-flight requests, queue deliveries, and DO work before closing
- **Admin authentication** — admin endpoints require `PLATFORM_ADMIN_TOKEN` or localhost access
- **Health checks** — `/__admin/health` verifies SQLite connectivity and service status
- **Liveness probe** — `/__admin/livez` for container orchestrators
- **Prometheus metrics** — `/__admin/metrics` with gauges for workers, queues, DOs, and requests
- **Persistent worker registry** — deployed workers survive server restarts via SQLite
- **Cron scheduler** — wired into server lifecycle, persists across restarts
- **Resource ID validation** — all binding resource IDs validated against path traversal
- **Queue crash recovery** — stuck `processing` messages recovered to `pending` on startup
- **DO alarm restoration** — persisted alarms scanned and rescheduled on coordinator startup
- **Bounded AI Gateway cache** — configurable max cache size with FIFO eviction
- **Config validation** — port ranges, provider availability, path normalization checked at startup
- **Worker-to-Worker service bindings** — `env.SERVICE.fetch()` dispatched by worker id or name
- **Static asset symlink hardening** — `realpathSync` containment prevents symlink escapes

## Worker Thread Isolation

The platform supports two execution modes for worker scripts:

### In-Process Mode (default)

```typescript
runtime: { isolation: "none" }  // default
```

Worker scripts are loaded via `import()` directly into the main Bun process. Suitable for trusted code.

### Isolate Mode

```typescript
runtime: { isolation: "isolate" }
```

Each deployed worker runs in a separate **Bun Worker thread** with its own JavaScriptCore heap:

- **Heap isolation** — each worker has its own memory space
- **Warm threads** — worker threads kept alive across requests
- **Binding RPC** — bindings proxied via structured-clone messages to main thread
- **CPU time monitoring** — per-invocation timing with configurable limits
- **Memory limits** — `workerMemoryLimitMb` enforced via V8 resource limits

```
Main Thread                          Worker Thread
┌──────────────────────┐            ┌──────────────────────┐
│ HTTP Server           │            │ JavaScriptCore Heap   │
│ Service Layer (SQLite)│◄──RPC───►│ User's fetch() handler│
│ Binding Dispatcher    │            │ Binding Proxies       │
└──────────────────────┘            └──────────────────────┘
```

## Running Tests

```bash
# Run all 343 tests
bun test

# Run specific service tests
bun test tests/d1.test.ts
bun test tests/kv.test.ts
bun test tests/r2.test.ts
bun test tests/durable-objects.test.ts
bun test tests/queues.test.ts
bun test tests/vectorize.test.ts
bun test tests/ai-gateway.test.ts
bun test tests/static-assets.test.ts
bun test tests/mcp.test.ts
bun test tests/integration.test.ts
bun test tests/admin-auth.test.ts
```

## Project Structure

```
platform/
├── src/
│   ├── index.ts              # Public API exports
│   ├── types.ts              # Cloudflare-compatible type definitions
│   ├── config.ts             # Configuration loading and validation
│   ├── validation.ts         # Resource ID and path validation
│   ├── logging.ts            # Structured JSON logging
│   ├── bindings.ts           # Binding factory with service binding support
│   ├── runtime.ts            # Worker runtime with invocation tracking
│   ├── server.ts             # HTTP server with graceful shutdown
│   ├── core/                 # Effect v4 service infrastructure
│   │   ├── config/           # PlatformConfigService
│   │   ├── observability/    # Logging + Tracing layers
│   │   └── paths/            # PlatformPaths service
│   ├── services/
│   │   ├── d1.ts             # D1 Database (SQLite)
│   │   ├── kv.ts             # KV Namespace (SQLite)
│   │   ├── r2.ts             # R2 Bucket (filesystem + SQLite)
│   │   ├── durable-objects.ts # Durable Objects coordinator
│   │   ├── queues.ts         # Queue broker and producer
│   │   ├── ai.ts             # Workers AI proxy
│   │   ├── vectorize.ts      # Vectorize index
│   │   ├── ai-gateway.ts     # AI Gateway proxy
│   │   ├── static-assets.ts  # Static asset server
│   │   ├── browser-rendering.ts # Browser rendering
│   │   ├── mcp.ts            # MCP server + OAuth provider
│   │   ├── metrics.ts        # Prometheus metrics renderer
│   │   ├── kv/               # Effect v4 KV service module
│   │   ├── d1/               # Effect v4 D1 service module
│   │   ├── r2/               # Effect v4 R2 service module
│   │   └── ...               # 20 Effect service modules total
│   ├── worker-isolate/       # Worker thread isolation + RPC
│   └── testing/              # Effect test helpers
├── tests/                    # 343 tests across 20 files
├── docs/
│   ├── technical-design-document.md
│   ├── production-readiness-audit.md
│   └── effect-migration-status.md
├── .github/workflows/ci.yml  # CI/CD pipeline
├── Dockerfile
└── package.json
```

## Worker Deployment

```typescript
await server.deployWorker({
  id: "my-worker",
  name: "my-worker",
  scriptPath: "./workers/my-worker.ts",
  bindings: {
    MY_KV: { type: "kv", name: "MY_KV", resourceId: "my-namespace" },
    MY_DB: { type: "d1", name: "MY_DB", resourceId: "my-database" },
    MY_BUCKET: { type: "r2", name: "MY_BUCKET", resourceId: "my-bucket" },
    INTERNAL_API: { type: "service", name: "INTERNAL_API", resourceId: "internal-worker" },
  },
  routes: ["/api/*"],
  cronTriggers: ["*/5 * * * *"],
});
```

Workers use the standard Cloudflare `export default { fetch }` pattern:

```typescript
export default {
  async fetch(request: Request, env: any, ctx: any): Promise<Response> {
    await env.MY_KV.put("key", "value");
    const value = await env.MY_KV.get("key");
    const result = await env.MY_DB.prepare("SELECT * FROM users").all();
    await env.MY_BUCKET.put("file.txt", "content");

    // Service binding: call another worker
    const upstream = await env.INTERNAL_API.fetch("/health");

    return Response.json({ value, users: result.results });
  },
};
```

## Admin API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/__admin/health` | GET | Readiness check with SQLite connectivity verification |
| `/__admin/livez` | GET | Liveness probe |
| `/__admin/workers` | GET | List deployed workers |
| `/__admin/metrics` | GET | Prometheus-format metrics |

Admin endpoints require either `PLATFORM_ADMIN_TOKEN` authentication or localhost access.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `PLATFORM_LOG_LEVEL` | Logging level: debug, info, warn, error | `info` |
| `PLATFORM_ADMIN_TOKEN` | Bearer token for admin API access | (localhost only) |
| `OPENAI_API_KEY` | OpenAI API key for Workers AI proxy | — |

## Docker Deployment

```bash
docker build -t platform .

docker run -p 8080:8080 \
  -v platform-data:/app/data \
  -e PLATFORM_ADMIN_TOKEN=your-secret-token \
  -e PLATFORM_LOG_LEVEL=info \
  platform
```

The Docker image includes a health check against `/__admin/livez` and runs as a non-root user.

## Requirements

- **Bun** 1.2+ (runtime and test runner)
- **Chrome/Chromium** (optional, for Browser Rendering service)
- **puppeteer-core** (optional, `bun add puppeteer-core`)
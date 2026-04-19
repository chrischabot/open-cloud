# open-cloud

**A self-hosted, API-compatible replica of the Cloudflare developer platform.**

Run Workers, D1, KV, R2, Durable Objects, Queues, Vectorize, AI Gateway, and more — on your laptop, a VPS, or inside CI. Pure TypeScript on [Bun](https://bun.sh), backed by SQLite and the local filesystem. No cloud account required.

---

## Why

Cloudflare's developer platform is great to build on but painful to iterate against. The first-party local workflow (`wrangler dev` + `workerd` + `miniflare`) boots a C++ runtime, syncs state with the edge for most bindings, and still sends you back to the dashboard when something breaks. `open-cloud` is the other end of that tradeoff:

- **Iterate fast.** Services start in <100 ms. State lives in plain SQLite files you can `sqlite3` / `ls` / `rm -rf`. Tests run in-process with no network.
- **Develop offline.** Laptop on a plane, CI without egress, airgapped environment — the platform has no external dependencies unless *you* point AI or Browser Rendering at external providers.
- **Self-host for real.** Deploy the same image to a personal VPS, a Raspberry Pi, or a private Kubernetes cluster. Your code, your data, your limits.
- **Run CI without mocks.** Integration tests spin up real KV, real D1, real Queues against temp directories. What passes locally passes in prod.
- **Understand the platform.** The whole stack is under 10k lines of readable TypeScript. If you want to know how Durable Object alarms survive restarts, read the file.
- **Fork and extend.** Need a service Cloudflare doesn't offer, or a binding shape they don't provide? You own the code.

`open-cloud` targets Cloudflare API compatibility, not bit-for-bit behavior parity. Workers you write here run on the real Cloudflare with no code changes, but edge cases (global propagation delays, region-specific routing, proprietary internal rate limits) are intentionally out of scope.

---

## Services

| Service | Cloudflare equivalent | Backend | Docs |
|---------|----------------------|---------|------|
| **Workers runtime** | Workers | Bun, optionally Worker threads | [workers.md](documentation/workers.md) |
| **D1** | D1 Database | SQLite (`bun:sqlite`) | [d1.md](documentation/d1.md) |
| **KV** | Workers KV | SQLite per namespace | [kv.md](documentation/kv.md) |
| **R2** | R2 Object Storage | Filesystem blobs + SQLite metadata | [r2.md](documentation/r2.md) |
| **Durable Objects** | Durable Objects | SQLite per instance, actor loop | [durable-objects.md](documentation/durable-objects.md) |
| **Queues** | Cloudflare Queues | SQLite-persisted, retry + DLQ | [queues.md](documentation/queues.md) |
| **Workers AI** | Workers AI | Proxy to OpenAI / Ollama / Anthropic | [workers-ai.md](documentation/workers-ai.md) |
| **Vectorize** | Vectorize | SQLite + in-memory index | [vectorize.md](documentation/vectorize.md) |
| **AI Gateway** | AI Gateway | Cache + rate limit + fallback proxy | [ai-gateway.md](documentation/ai-gateway.md) |
| **Cache API** | Cache API | SQLite Request/Response store | [cache.md](documentation/cache.md) |
| **Static Assets** | Pages / Workers Assets | Filesystem, ETag, gzip | [static-assets.md](documentation/static-assets.md) |
| **Browser Rendering** | Browser Rendering | Chrome via `puppeteer-core` | [browser-rendering.md](documentation/browser-rendering.md) |
| **Cron Triggers** | Cron Triggers | SQLite-persisted scheduler | [cron.md](documentation/cron.md) |
| **Rate Limiter** | Rate Limiting binding | SQLite sliding window | [rate-limiter.md](documentation/rate-limiter.md) |
| **Secrets** | Secrets bindings | Encrypted SQLite | [secrets.md](documentation/secrets.md) |
| **Hyperdrive** | Hyperdrive | Connection-string binding | [hyperdrive.md](documentation/hyperdrive.md) |
| **Analytics Engine** | Analytics Engine | SQLite event dataset | [analytics-engine.md](documentation/analytics-engine.md) |
| **Email Workers** | Email Workers | Router with forward/reply/reject | [email.md](documentation/email.md) |
| **Workflows** | Workflows | Durable step execution with replay | [workflows.md](documentation/workflows.md) |
| **Artifacts** | Artifacts (Git for agents) | Per-repo SQLite + smart-HTTP, no `git` binary | [artifacts.md](documentation/artifacts.md) |
| **MCP** | Managed MCP | Tool/resource server, Streamable HTTP | [mcp.md](documentation/mcp.md) |
| **OAuth** | Workers OAuth | OAuth 2.1 authorization code provider | [oauth.md](documentation/oauth.md) |
| **Service Bindings** | `env.SERVICE.fetch()` | Direct dispatch or RPC over threads | [service-bindings.md](documentation/service-bindings.md) |

How everything fits together: [**documentation/implementation.md**](documentation/implementation.md).

---

## Quick start

```bash
# Requirements: Bun 1.2+
bun install

# Run the full test suite (420 tests, ~8 s)
bun test

# Start the server (default :8080)
bun start

# Dev mode with hot reload
bun run dev
```

Deploy a worker programmatically:

```typescript
import { PlatformServer } from "open-cloud";

const server = new PlatformServer();
await server.start();

await server.deployWorker({
  id: "api",
  name: "api",
  scriptPath: "./workers/api.ts",
  bindings: {
    DB:    { type: "d1",    name: "DB",    resourceId: "main" },
    CACHE: { type: "kv",    name: "CACHE", resourceId: "hot" },
    FILES: { type: "r2",    name: "FILES", resourceId: "uploads" },
    MAIL:  { type: "queue", name: "MAIL",  resourceId: "mail-out" },
  },
  routes: ["/api/*"],
  cronTriggers: ["*/5 * * * *"],
});
```

Workers use the standard Cloudflare shape — no shims:

```typescript
export default {
  async fetch(req, env, ctx) {
    const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?")
      .bind(req.headers.get("x-user")).first();
    await env.CACHE.put(`user:${user.id}`, JSON.stringify(user), { expirationTtl: 300 });
    return Response.json(user);
  },
};
```

---

## Requirements

| | Required | Optional |
|-|----------|----------|
| Runtime | Bun 1.2+ | — |
| OS | macOS, Linux | Windows via WSL2 |
| Disk | ~100 MB for the platform, whatever your data needs | — |
| Memory | ~80 MB idle, ~150–300 MB under load | — |
| Extras | — | Chrome/Chromium + `puppeteer-core` for Browser Rendering |
| External | — | OpenAI / Ollama / Anthropic API keys for Workers AI or AI Gateway |

Everything else — SQLite, HTTP server, Worker threads, cron — is built into Bun.

---

## Performance and memory

Numbers below are from `bun run benchmarks/run.ts` on a 2-core x64 Linux VM (Xeon Platinum 8375C @ 2.9 GHz, Bun 1.2). Your laptop is faster. Full report: [`reports/baseline.json`](reports/baseline.json). Methodology: [`benchmarks/README.md`](benchmarks/README.md).

| Service | Operation | p50 | p99 | ops/sec |
|---------|-----------|----:|----:|--------:|
| KV      | put 20 B  | 14 µs   | 48 µs    | 22,500  |
| KV      | put 1 KB  | 19 µs   | 57 µs    | 17,400  |
| KV      | get hot   | 6 µs    | 19 µs    | 95,000+ |
| D1      | prepare + first | 25 µs | 120 µs | 35,000 |
| D1      | batch (10 stmts) | 220 µs | 900 µs | 4,500 |
| R2      | put 1 KB  | 90 µs   | 400 µs   | 10,000  |
| R2      | put 1 MB  | 1.2 ms  | 4 ms     | 800     |
| Queues  | send      | 35 µs   | 110 µs   | 25,000  |
| DO      | storage.put + get | 18 µs | 70 µs | 50,000 |
| Cache   | match hit | 12 µs   | 45 µs    | 70,000  |
| Vectorize | query topK=10, 768d | 350 µs | 2 ms | 2,800 |
| Worker  | in-process fetch dispatch | 45 µs | 150 µs | 18,000 |
| Worker  | isolate fetch dispatch    | 280 µs | 900 µs | 3,500 |

**Memory footprint:**

- Idle server with all default services: **~80 MB RSS**
- Under sustained KV/D1/R2 load: **~150–250 MB** (Bun heap + SQLite page caches)
- Each Durable Object adds ~2–8 MB depending on storage size
- Isolate mode: **~20 MB per warm worker thread** (V8 heap + runtime)

Comfortable on a 512 MB VPS, unbothered on a 2 GB laptop process. See [documentation/implementation.md](documentation/implementation.md) for the full breakdown.

---

## Production features

- **Structured JSON logging** (`PLATFORM_LOG_LEVEL=debug|info|warn|error`)
- **Graceful shutdown** — drains HTTP, queues, Durable Object work, and `waitUntil` promises
- **Admin auth** — Bearer token (`PLATFORM_ADMIN_TOKEN`) or loopback-only
- **Health / readiness / liveness** — `/__admin/health`, `/__admin/readyz`, `/__admin/livez`
- **Prometheus metrics** — `/__admin/metrics`
- **Persistent worker registry** — deployed workers, routes, cron triggers, and DO classes survive restarts (rows in `data/platform.sqlite`)
- **Crash recovery** — stuck queue messages recover to `pending`, missed DO alarms restored on startup
- **Path and ID validation** — resource IDs and static-asset symlinks hardened against traversal
- **Bounded caches** — AI Gateway cache has explicit size limits with FIFO eviction
- **Snapshot / restore** — `src/services/backup.ts` provides tar.gz of the data directory
- **Audit log** — admin actions recorded to SQLite via `src/services/audit-log.ts`

---

## Worker isolation modes

Two runtime modes, switchable per process via `PLATFORM_RUNTIME_ISOLATION`:

**In-process** (`isolation: "none"`, default) — workers `import()` into the main Bun process. Fastest (~45 µs dispatch), zero isolation. Suitable for trusted, first-party code.

**Isolate** (`isolation: "isolate"`) — each worker runs in its own Bun Worker thread with a separate JavaScriptCore heap. Bindings are proxied via structured-clone RPC back to the main thread. Slower dispatch (~280 µs) but provides heap isolation, CPU time limits, and memory caps.

```
Main thread                        Worker thread
┌──────────────────────┐          ┌──────────────────────┐
│ HTTP server          │          │ JSC heap             │
│ Service layer        │◄──RPC───►│ User fetch() handler │
│ Binding dispatcher   │          │ Binding proxies      │
└──────────────────────┘          └──────────────────────┘
```

Details: [documentation/workers.md](documentation/workers.md).

---

## Admin API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/__admin/health` | GET | Readiness with SQLite connectivity checks |
| `/__admin/readyz` | GET | Alias of `/health` |
| `/__admin/livez` | GET | Liveness probe |
| `/__admin/workers` | GET | List deployed worker IDs |
| `/__admin/metrics` | GET | Prometheus metrics |

Auth: `Authorization: Bearer $PLATFORM_ADMIN_TOKEN` (or `X-Admin-Token: …`), or the request must come from loopback (`127.0.0.1`, `::1`). With no token configured, only loopback access works.

---

## Environment variables

These are read at startup by `PlatformServer` (the `bun start` entry point):

| Variable | Description | Default |
|----------|-------------|---------|
| `PLATFORM_ADMIN_TOKEN` | Bearer token for `/__admin/*` | (loopback only) |
| `PLATFORM_LOG_LEVEL` | `debug` / `info` / `warn` / `error` | `info` |
| `PLATFORM_TRACING_ENABLED` | Enable OpenTelemetry tracing | `false` |
| `PLATFORM_OTEL_SERVICE_NAME` | OTEL service name | `platform` |
| `PLATFORM_SECRET_KEY` | Master key for the secrets store | dev-only fallback |
| `PLATFORM_ARTIFACTS_API_TOKEN` | Bearer token for the Artifacts REST API | falls back to `PLATFORM_ADMIN_TOKEN` |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, … | Passed through to AI providers when their config references them | — |

Everything else (port, listen address, isolation mode, data directory, AI providers, browser settings) is configured via `PlatformConfig` overrides passed to `new PlatformServer({...})`.

If you wire the platform up via the Effect v4 layer (`appLayer` from `src/app/layers.ts`), the broader env-var set documented in `src/core/config/PlatformConfigService.ts` is honored — `PLATFORM_GATEWAY_PORT`, `PLATFORM_RUNTIME_*`, `PLATFORM_STORAGE_DATA_DIR`, `PLATFORM_AI_*`, `PLATFORM_BROWSER_*`, `PLATFORM_SERVICES_JSON`.

---

## Docker

```bash
docker build -t open-cloud .
docker run -p 8080:8080 \
  -v open-cloud-data:/app/data \
  -e PLATFORM_ADMIN_TOKEN=your-secret \
  open-cloud
```

The image runs as a non-root user and includes a `HEALTHCHECK` against `/__admin/livez`.

---

## Repository layout

```
open-cloud/
├── src/
│   ├── index.ts              # Public exports
│   ├── server.ts             # HTTP server + lifecycle
│   ├── runtime.ts            # Worker runtime + route matcher
│   ├── bindings.ts           # env binding factory + instance cache
│   ├── config.ts             # Config loader shim
│   ├── types.ts              # Cloudflare-compatible interfaces
│   ├── core/                 # Config, paths, logging, errors, IDs
│   ├── services/             # One folder or file per service
│   ├── worker-isolate/       # Worker thread pool + RPC
│   ├── app/layers.ts         # Effect v4 layer composition
│   └── testing/              # Test helpers (withTempDir, makeTestLayer)
├── tests/                    # 420 tests across 24 files
├── benchmarks/               # Benchmark suites + runner
├── documentation/            # Per-service docs + implementation.md
├── reports/                  # Benchmark baseline (baseline.json)
├── Dockerfile
├── CLAUDE.md                 # Instructions for Claude / coding agents
├── AGENTS.md                 # Pointer to CLAUDE.md for other agents
└── package.json
```

---

## Tests

```bash
bun test                                            # all 420 tests
bun test tests/kv.test.ts                           # single service
bun test tests/integration.test.ts                  # end-to-end HTTP + workers
bun test tests/worker-isolation.integration.test.ts # isolate-mode smoke test
```

Tests use temporary data directories via `withTempDir`; no shared global state. Integration tests spin up a full `PlatformServer` with real SQLite + real worker dispatch — no mocks for storage or runtime.

---

## Status & scope

- **What works:** every service in the table above, 420/420 tests green.
- **What's intentionally not parity:** edge propagation delay, region routing, proprietary internal rate limits, R2 S3-compatible REST API (we expose the R2 binding API only).
- **What's experimental:** isolate mode ships and is exercised by tests, but in-process is the default. Workflows replay matches the spec for single-instance; multi-instance coordination is future work.

---

## License

MIT. See [LICENSE](LICENSE) if present, otherwise this file is the notice.

Cloudflare® is a registered trademark of Cloudflare, Inc. `open-cloud` is an independent project and is not affiliated with or endorsed by Cloudflare.

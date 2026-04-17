# Implementation

This document describes how `open-cloud` is put together internally: request flow, service topology, dependency graph, folder layout, and how to add new things.

---

## 1. High-level architecture

```mermaid
graph TB
    client([HTTP Client])
    client --> server[PlatformServer<br/>src/server.ts]

    server -->|/__admin/*| admin[Admin Handlers]
    server -->|/__ai/*| aig[AI Gateway]
    server -->|/__browser/*| br[Browser Rendering]
    server -->|/__mcp/*| mcp[MCP Server]
    server -->|/__oauth/*| oauth[OAuth Provider]
    server -->|everything else| runtime[WorkerRuntime<br/>src/runtime.ts]

    runtime -->|route match| worker[Deployed Worker]
    runtime -.->|fallback| assets[Static Assets<br/>src/services/static-assets.ts]

    worker -->|env binding access| bindings[Bindings<br/>src/bindings.ts]

    bindings --> kv[(KV<br/>SQLite)]
    bindings --> d1[(D1<br/>SQLite)]
    bindings --> r2[(R2<br/>FS + SQLite)]
    bindings --> queues[(Queues<br/>SQLite)]
    bindings --> do[Durable Objects<br/>Coordinator]
    bindings --> vec[(Vectorize<br/>SQLite)]
    bindings --> cache[(Cache<br/>SQLite + LRU)]
    bindings --> rl[(Rate Limiter<br/>SQLite)]
    bindings --> sec[(Secrets<br/>SQLite)]
    bindings --> ae[(Analytics<br/>SQLite)]
    bindings --> hd[Hyperdrive<br/>passthrough]
    bindings --> ai[Workers AI<br/>provider proxy]
    bindings --> svc[Service Binding<br/>→ Worker]

    svc -.-> runtime

    do --> dostore[(DO Storage<br/>per-instance SQLite)]
    queues --> broker[Queue Broker Loop]
    cron[Cron Scheduler] -->|matches → scheduled()| runtime
    broker -->|dispatch batch → queue()| runtime
```

The HTTP server is the only entry point. Everything else is routed from there: either to a built-in handler (admin, optional services), to a deployed worker via the runtime, or to the static asset handler as a fallback.

---

## 2. Request flow: worker fetch

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant S as PlatformServer.fetch
    participant R as WorkerRuntime.dispatchFetch
    participant B as Bindings
    participant Svc as Services (KV/D1/R2/…)
    participant W as Worker.fetch

    C->>S: GET /api/users
    S->>S: routeRequest(req)
    Note over S: Tries /__admin, /__ai, /__browser,<br/>/__mcp, /__oauth in order
    S->>R: dispatchFetch(req)
    R->>R: routeToRegex("/api/*")<br/>matches "/api/users"
    R->>B: env already built at deploy time<br/>(cached instances)
    R->>W: worker.fetch(req, env, ctx)
    W->>B: env.DB.prepare(sql).first()
    B->>Svc: D1DatabaseImpl.prepare(...).first()
    Svc-->>B: row
    B-->>W: row
    W-->>R: Response.json(row)
    R->>R: measureInvocation()<br/>trackWaitUntil()
    R-->>S: Response
    S-->>C: 200 OK
```

Key points:

- **Route matching** happens once at `dispatchFetch`. Patterns are compiled to regex at deploy time.
- **Bindings are built at deploy time** — `env` is a stable object. Shared services (KV, D1, R2, Queues, Vectorize, AI) are cached globally so two workers binding the same `resourceId` get the same instance.
- **`ctx.waitUntil`** pushes onto `runtime.pendingWaitUntil`. Graceful shutdown drains it.

---

## 3. Request flow: admin endpoint

```mermaid
sequenceDiagram
    participant C as Client
    participant S as PlatformServer
    participant A as Admin Auth
    participant M as Metrics Renderer

    C->>S: GET /__admin/metrics<br/>Authorization: Bearer ...
    S->>A: isAdminRequestAuthorized(req)
    A->>A: check Bearer token OR loopback IP
    alt authorized
        S->>M: renderMetrics(runtime, queueBroker, doCoordinator, server)
        M-->>S: Prometheus text
        S-->>C: 200 text/plain
    else unauthorized
        S-->>C: 401 Unauthorized
    end
```

---

## 4. Request flow: service binding call

```mermaid
sequenceDiagram
    participant A as Worker A (caller)
    participant R as WorkerRuntime
    participant B as Worker B (target)

    A->>A: env.INTERNAL.fetch("/health")
    Note over A: Binding proxy sets<br/>X-Platform-Service-Target: internal-api
    A->>R: dispatchFetch(req)
    R->>R: takeServiceBindingTarget(req)<br/>strips header, resolves worker
    R->>B: worker.fetch(req, envB, ctxB)
    B-->>R: Response
    R-->>A: Response
```

In **isolate mode**, steps 1 and 5 cross a Worker-thread boundary via structured-clone RPC; the main thread does the routing.

---

## 5. Queue consumer flow

```mermaid
sequenceDiagram
    participant P as Producer Worker
    participant Q as Queue Broker
    participant DB as SQLite
    participant C as Consumer Worker

    P->>Q: env.MAIL.send(body)
    Q->>DB: INSERT row status='pending'
    loop every pollIntervalMs
        Q->>DB: SELECT pending, LIMIT batchSize
        Q->>DB: UPDATE status='processing'
        Q->>C: worker.queue(batch, env, ctx)
        C->>C: process each message
        alt msg.ack()
            C->>DB: DELETE row
        else msg.retry()
            C->>DB: UPDATE status='pending'<br/>attempts++, visibleAt=now+backoff
        else attempts >= maxRetries
            C->>DB: INSERT into {queue}-dlq<br/>DELETE original
        end
    end
```

---

## 6. Durable Object call flow

```mermaid
sequenceDiagram
    participant W as Worker
    participant N as DurableObjectNamespace
    participant C as Coordinator
    participant I as Instance (class)
    participant S as per-instance SQLite

    W->>N: env.COUNTER.idFromName("room-42")
    W->>N: stub = env.COUNTER.get(id)
    W->>C: stub.fetch(req)
    C->>C: enqueue on instance mailbox
    Note over C: Serialized per instance
    alt instance not loaded
        C->>I: import class + new instance(state, env)
        I->>S: open SQLite
    end
    C->>I: instance.fetch(req)
    I->>S: storage.get/put/transaction
    S-->>I: result
    I-->>C: Response
    C-->>W: Response

    Note over C: Eviction loop (60s):<br/>closes instances idle > 5min
```

---

## 7. Server lifecycle

```mermaid
stateDiagram-v2
    [*] --> Constructed: new PlatformServer()

    Constructed --> Starting: start()
    Starting --> PhaseA: open platform.sqlite<br/>init services
    PhaseA --> PhaseB: reloadWorkers()<br/>no loops yet
    PhaseB --> Running: start bg loops<br/>start Bun.serve()

    Running --> Deploying: deployWorker(cfg)
    Deploying --> Running: registered

    Running --> ShuttingDown: stop()
    ShuttingDown --> DrainHTTP: stop accepting
    DrainHTTP --> StopLoops: cron, queues, DO eviction
    StopLoops --> DrainRuntime: activeInvocations,<br/>waitUntil
    DrainRuntime --> Closed: close services

    Closed --> [*]
```

Two-phase start is deliberate:

- **Phase A** reloads persisted workers from SQLite with all background loops stopped. A broken script only fails itself; the server still starts.
- **Phase B** brings up cron, queue polling, DO eviction, then opens the HTTP listener. If any step fails, everything started in this phase is cleanly torn down.

---

## 8. Service dependency graph

```mermaid
graph TD
    env[Env Vars / Config overrides]
    env --> config[PlatformConfigService<br/>src/core/config/]
    config --> paths[PlatformPaths<br/>src/core/paths/]
    config --> logger[Logger Layer<br/>src/core/observability/]

    paths --> d1s[D1]
    paths --> kvs[KV]
    paths --> r2s[R2]
    paths --> vecs[Vectorize]
    paths --> rls[RateLimiter]
    paths --> secs[Secrets]
    paths --> caches[Cache]
    paths --> ans[Analytics Engine]
    paths --> hds[Hyperdrive]
    paths --> qs[Queues]
    paths --> dos[Durable Objects]

    config --> aig[AI Gateway]
    config --> mcps[MCP]
    config --> wfs[Workflows]
    config --> crons[Cron]
    config --> ais[Workers AI]
    config --> brs[Browser Rendering]
    config --> oauths[OAuth]
    config --> emails[Email]
    config --> sas[Static Assets]

    qs --> dos
    ais --> aig
    oauths --> mcps
```

Depth-0 is config. Depth-1 is stateful leaves that only need paths. Depth-2 (Queues, DOs) are stateful with their own loops. Depth-3 (AI Gateway, MCP, Workflows, Cron) composes lower services.

Full layer composition is in `src/app/layers.ts`.

---

## 9. Binding factory internals

```mermaid
flowchart LR
    cfg[BindingConfig<br/>{ type, name, resourceId }]
    cfg --> switch{type?}

    switch -->|kv| k["instanceCache['kv:id']<br/>→ KVNamespaceImpl"]
    switch -->|d1| d[D1DatabaseImpl]
    switch -->|r2| r[R2BucketImpl]
    switch -->|queue| q[queueBroker.createProducer]
    switch -->|durable_object| o[doCoordinator.createNamespace]
    switch -->|service| s["{ fetch: proxy }<br/>dispatches via runtime"]
    switch -->|ai| a[WorkersAiImpl]
    switch -->|vectorize| v[VectorizeIndexImpl]
    switch -->|browser| b[BrowserBinding]
    switch -->|rate_limit| rl[RateLimiterImpl]
    switch -->|secret| sec[string value]
    switch -->|hyperdrive| h[HyperdriveImpl]
    switch -->|analytics_engine| ae[AnalyticsEngineDatasetImpl]

    k --> envobj[env { NAME: instance }]
    d --> envobj
    r --> envobj
    q --> envobj
    o --> envobj
    s --> envobj
    a --> envobj
    v --> envobj
    b --> envobj
    rl --> envobj
    sec --> envobj
    h --> envobj
    ae --> envobj
```

- Instances are cached by `"{type}:{resourceId}"`. Two bindings with the same key get the same underlying object.
- On `runtime.close()`, `disposeBindingCache()` iterates instances and calls `dispose()` / `close()` where defined.
- `service` bindings are NOT cached — each binding creates a synthetic `{ fetch }` object that captures the target id.

---

## 10. Worker isolate RPC

```mermaid
graph TB
    main[Main Thread]
    subgraph MainSide[" "]
      http[HTTP Server]
      disp[WorkerRuntime]
      pool[Worker Thread Pool]
      svcs[Real Services<br/>KV, D1, R2, …]
    end

    subgraph WorkerSide[Worker Thread]
      sb[Sandbox entry<br/>sandbox.ts]
      mod[User Module]
      proxy[Binding Proxies]
    end

    http --> disp
    disp -->|postMessage<br/>FetchRequest| pool
    pool --> sb
    sb --> mod
    mod -->|env.DB.prepare| proxy
    proxy -->|postMessage<br/>BindingCall| pool
    pool -->|dispatch| svcs
    svcs -->|result| pool
    pool -->|postMessage<br/>BindingResult| proxy
    proxy --> mod
    mod -->|Response| sb
    sb -->|postMessage<br/>FetchResponse| pool
    pool --> disp
```

Every message carries a `requestId` so main and worker can correlate responses in flight.

Message types live in `src/worker-isolate/rpc.ts`:

- `FetchRequestMessage`, `ScheduledRequestMessage`, `QueueRequestMessage` (main → worker)
- `FetchResponseMessage`, `ScheduledResponseMessage`, `QueueResponseMessage` (worker → main)
- `BindingCallMessage` (worker → main) / `BindingResultMessage` (main → worker)

---

## 11. Folder structure

```
open-cloud/
├── src/
│   ├── index.ts                 # Public surface of the package
│   ├── types.ts                 # Cloudflare-compatible type declarations
│   ├── config.ts                # loadConfig / ensureDataDirs / getDataDir
│   ├── server.ts                # PlatformServer (HTTP + lifecycle)
│   ├── runtime.ts               # WorkerRuntime (dispatch + route match)
│   ├── bindings.ts              # createBindings + instance cache
│   ├── validation.ts            # Resource ID & path validation
│   ├── logging.ts               # Legacy structured logger
│   │
│   ├── core/                    # Cross-cutting foundation (Effect v4)
│   │   ├── config/              # PlatformConfigService + defaults
│   │   ├── observability/       # Logging + tracing layers
│   │   ├── paths/               # PlatformPaths service
│   │   ├── errors.ts            # PlatformError, ConfigError, …
│   │   └── ids.ts               # ResourceId branded type
│   │
│   ├── services/                # One folder or flat file per service
│   │   ├── kv.ts + kv/          # Legacy class + Effect v4 wrapper
│   │   ├── d1.ts + d1/
│   │   ├── r2.ts + r2/
│   │   ├── durable-objects.ts + durable-objects/
│   │   ├── queues.ts + queues/
│   │   ├── vectorize.ts + vectorize/
│   │   ├── ai.ts + workers-ai/
│   │   ├── ai-gateway.ts + ai-gateway/
│   │   ├── static-assets.ts + static-assets/
│   │   ├── browser-rendering.ts + browser-rendering/
│   │   ├── mcp.ts + mcp/ + oauth/
│   │   ├── cron-scheduler.ts + cron/
│   │   ├── rate-limiter.ts + rate-limiter/
│   │   ├── secrets.ts + secrets/
│   │   ├── hyperdrive.ts + hyperdrive/
│   │   ├── analytics-engine.ts + analytics-engine/
│   │   ├── email.ts + email/
│   │   ├── workflows.ts + workflows/
│   │   ├── cache.ts + cache/
│   │   ├── audit-log.ts         # Admin audit events
│   │   ├── backup.ts            # Snapshot / restore helpers
│   │   └── metrics.ts           # Prometheus renderer
│   │
│   ├── worker-isolate/
│   │   ├── thread-pool.ts       # WorkerThread pool + dispatch
│   │   ├── sandbox.ts           # Worker-thread entry, binding proxies
│   │   └── rpc.ts               # Message type definitions
│   │
│   ├── app/
│   │   └── layers.ts            # Effect v4 layer composition
│   │
│   └── testing/
│       └── BunEffect.ts         # withTempDir, runEffect, makeTestLayer
│
├── tests/                       # Bun test; one file per service
├── benchmarks/
│   ├── run.ts                   # CLI entry
│   ├── lib/                     # runner, reporter, stats
│   ├── services/                # *.bench.ts one per service
│   └── reports/                 # JSON output
├── documentation/               # This folder
├── docs/                        # Historical design docs
├── reports/                     # Baseline benchmark JSON
├── Dockerfile
├── .github/workflows/ci.yml
├── package.json
├── tsconfig.json
├── README.md
├── CLAUDE.md
└── AGENTS.md
```

### Convention: service files

Most services exist in two forms:

- `src/services/{name}.ts` — the **legacy** class implementation. This is the real code: connects to SQLite, runs algorithms, owns state.
- `src/services/{name}/` — the **Effect v4 wrapper** (thin):
  - `{Name}Service.ts` — `Context.Service` tag + interface
  - `live.ts` — Layer that wraps the legacy class, adds validation, error typing
  - `errors.ts` — tagged error classes
  - `binding.ts` — (when relevant) facade shaped like the Cloudflare binding
  - `handle.ts` / `store.ts` / `index.ts` — helpers

Both entry points are exported from `src/index.ts`. Most application code (including `bindings.ts`) calls the legacy factories (`createKVNamespace`, etc.) for backward compatibility.

---

## 12. How to add a new service

1. **Pick a name**. Use kebab-case for file (`my-service.ts`) and folder (`my-service/`) names, PascalCase for classes (`MyServiceImpl`, `MyService`).

2. **Write the legacy class**. Drop a file at `src/services/my-service.ts` exporting:
   - `class MyServiceImpl` — the actual implementation.
   - `function createMyService(dataDir, ...args)` — factory used by `bindings.ts`.
   - If it holds resources (SQLite, filesystem): expose `close()` or `dispose()` for graceful shutdown.

3. **Add types to `src/types.ts`**. Extend:
   - `BindingType` if it has a binding.
   - Your own interface matching `@cloudflare/workers-types` if one exists.

4. **Wire the binding**. In `src/bindings.ts`, add a `case "my_service":` to the switch, using `instanceCache` keyed by `"my_service:{resourceId}"`.

5. **Add Effect v4 wrapper** (recommended but not strictly required). In `src/services/my-service/`:
   - `MyService.ts` — `class MyService extends Context.Service<MyService>()("MyService", { open: ... })`
   - `live.ts` — `MyServiceLive` Layer that delegates to the legacy class
   - `errors.ts` — `class MyServiceStorageError extends Schema.TaggedErrorClass(...)`
   - Add both to `src/app/layers.ts` (`appLayer`).

6. **Export from `src/index.ts`** — both legacy and Effect entry points.

7. **Test it**. `tests/my-service.test.ts`. Use `withTempDir` for isolation:

   ```typescript
   import { test, expect } from "bun:test";
   import { withTempDir } from "../src/testing/BunEffect.ts";
   import { createMyService } from "../src/services/my-service.ts";

   test("my-service does X", async () => {
     await withTempDir(async (dir) => {
       const svc = createMyService(dir);
       // …
     });
   });
   ```

8. **Benchmark it**. `benchmarks/services/my-service.bench.ts` plus an entry in `benchmarks/run.ts`.

9. **Document it**. Add `documentation/my-service.md` following the template used by existing services: what it is, how to use, API, Cloudflare docs links, our docs, implementation file map, performance notes. Add a row to the README service table.

10. **Update CLAUDE.md** if the service introduces new conventions an agent would need to know.

---

## 13. How to modify an existing service

- **Behavioral change** — edit `src/services/{name}.ts`, keep the Effect wrapper thin. Add or update tests in `tests/{name}.test.ts`; run `bun test tests/{name}.test.ts` until green.
- **New method** — add to the legacy class, expose via the binding facade in `src/services/{name}/binding.ts`, add to the TypeScript interface in `src/types.ts`.
- **Schema migration** — `open-cloud` doesn't have a migrations framework; do an idempotent `CREATE TABLE IF NOT EXISTS` or `ALTER TABLE ADD COLUMN IF NOT EXISTS` in the service's setup. Test by deleting the service's data dir and restarting.
- **Performance tuning** — run the relevant benchmark before and after: `bun run benchmarks/run.ts {name}`. Commit both JSON reports and reference them in the PR.

---

## 14. Testing

```bash
bun test                               # all ~343 tests, ~5s
bun test tests/kv.test.ts              # single service
bun test tests/integration.test.ts     # full server + worker e2e
bun test tests/worker-isolation.integration.test.ts  # isolate mode
```

- Every test uses an isolated temp dir via `withTempDir`.
- Integration tests spin up a real `PlatformServer` with a real HTTP listener on an ephemeral port.
- No mocks for SQLite, filesystem, or worker dispatch. Fast enough you don't need them.

## 15. Benchmarking

```bash
bun run benchmarks/run.ts              # everything, ~10 min
bun run benchmarks/run.ts kv d1 r2     # selected suites
bun run benchmarks/run.ts --output reports/my-run.json
```

- Warm-up 100 iterations → GC → measure N iterations with `performance.now()`.
- Reports include percentiles, throughput, memory delta.
- Compare baselines by diffing JSON files; scripted comparison is a future todo.

---

## 16. Observability

- **Logs** — JSON per line, `PLATFORM_LOG_LEVEL=debug` to see everything. Each log has `ts`, `level`, `component`, and an event-specific payload.
- **Metrics** — Prometheus at `/__admin/metrics`. Counters for requests / queue messages / DO invocations; gauges for deployed workers, warm DO instances, in-flight requests.
- **Traces** — `src/core/observability/Tracing.ts` is a placeholder. An OpenTelemetry span layer can be plugged in via `tracingLayer`.

---

## 17. Configuration surface

All configuration flows through `PlatformConfigService`:

```typescript
interface PlatformConfig {
  gateway: { listenAddress: string; port: number };
  runtime: { maxWorkers: number; workerMemoryLimitMb: number; workerCpuTimeMs: number; isolation: "none" | "isolate" };
  storage: { dataDir: string };
  cron: { pollIntervalMs: number };
  ai: { defaultProvider: string; providers: Record<string, AiProviderConfig> };
  browser: { maxBrowsers: number; pageTimeoutMs: number };
  services?: {
    staticAssets?: StaticAssetsServiceConfig;
    aiGateway?: AIGatewayServiceConfig;
    browserRendering?: BrowserRenderingServiceConfig;
    mcp?: McpServiceConfig;
    oauth?: OAuthServiceConfig;
  };
}
```

Precedence: env vars → programmatic overrides → defaults. Env-var names mirror the path: `PLATFORM_GATEWAY_PORT`, `PLATFORM_RUNTIME_ISOLATION`, `PLATFORM_STORAGE_DATA_DIR`, etc.

Default data directory: `./data` (relative to `process.cwd()`).

---

## 18. What state lives where

| Data | Location |
|------|----------|
| Worker deploy registry | `{dataDir}/platform.sqlite` |
| KV | `{dataDir}/kv/{namespaceId}.sqlite` |
| D1 | `{dataDir}/d1/{databaseId}.sqlite` |
| R2 metadata | `{dataDir}/r2/{bucketId}/bucket.sqlite` |
| R2 blobs | `{dataDir}/r2/{bucketId}/blobs/{hashPrefix}/{hash}` |
| Durable Objects | `{dataDir}/durable-objects/{className}/{id}.sqlite` |
| Queues | `{dataDir}/queues.sqlite` |
| Vectorize | `{dataDir}/vectorize/{indexId}.sqlite` |
| Cache API | `{dataDir}/cache.sqlite` |
| Rate limiter | `{dataDir}/rate-limiter.sqlite` |
| Secrets | `{dataDir}/secrets.sqlite` |
| Analytics | `{dataDir}/analytics-engine.sqlite` |
| AI Gateway logs | `{dataDir}/ai-gateway.sqlite` |
| OAuth / MCP | `{dataDir}/oauth.sqlite` |
| Cron registrations | `{dataDir}/crons.sqlite` |
| Workflows | `{dataDir}/workflows.sqlite` |
| Audit log | `{dataDir}/audit.sqlite` |
| Logs output | `{dataDir}/logs/` (when file logging is enabled) |

Safe to `rm -rf {dataDir}` for a clean slate. Workers are un-deployed; all state is gone.

---

## 19. Dependency surface

Runtime dependencies (see `package.json`):

- `effect@4.0.0-beta.48` — Effect v4 runtime
- `@effect/sql-sqlite-bun@4.0.0-beta.48` — Effect + `bun:sqlite` integration
- `@effect/opentelemetry@4.0.0-beta.48` — tracing placeholder
- `@opentelemetry/sdk-metrics`, `@opentelemetry/sdk-trace-base` — OTel SDKs

Dev-only:

- `@cloudflare/workers-types` — for TypeScript parity with the target platform
- `@types/bun` — Bun types

Optional (install only if you need the service):

- `puppeteer-core` — Browser Rendering

Everything else (`bun:sqlite`, `node:worker_threads`, HTTP server, cron parser) comes from Bun stdlib or is implemented in-tree.

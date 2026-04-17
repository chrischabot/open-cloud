# Workers

The runtime: HTTP dispatch, cron dispatch, queue dispatch, `waitUntil`, service bindings, and two isolation modes.

## What it is

Cloudflare Workers execute JavaScript / TypeScript via a V8 isolate per request, loaded from a deployed bundle and fed an `env` of bindings. `open-cloud`'s runtime runs your `export default { fetch, scheduled, queue }` handler either in-process (fast, trusted) or in a Bun Worker thread (isolated, RPC-ed bindings).

- Deployed workers persist in `{dataDir}/platform.sqlite` (survives restart)
- Route patterns compiled to regex, matched in deploy order
- `ctx.waitUntil(promise)` tracked and drained on shutdown
- CPU time per invocation logged; `workerCpuTimeMs` limit (30 s default) enforced
- Isolate mode gives heap isolation and per-worker memory limits

## How to use

Write a worker:

```typescript
// workers/api.ts
export default {
  async fetch(req, env, ctx) {
    ctx.waitUntil(env.ANALYTICS.writeDataPoint({ indexes: ["view"] }));
    return Response.json({ ok: true });
  },

  async scheduled(controller, env, ctx) {
    console.log("ran at", new Date(controller.scheduledTime));
  },

  async queue(batch, env, ctx) {
    for (const m of batch.messages) m.ack();
  },
};
```

Deploy it:

```typescript
import { PlatformServer } from "open-cloud";

const server = new PlatformServer({
  runtime: { isolation: "none" },   // or "isolate"
});

await server.start();

await server.deployWorker({
  id: "api",
  name: "api",
  scriptPath: "./workers/api.ts",
  bindings: {
    DB: { type: "d1", name: "DB", resourceId: "main" },
  },
  routes: ["/api/*"],
  cronTriggers: ["*/5 * * * *"],
});
```

Route conventions:

- `"/api/*"` — prefix match, trailing segment wildcard
- `"example.com/api/*"` — host + path (only matches when `Host` equals)
- `"*/api/*"` — any host
- Paths without wildcards match exactly

## API

```typescript
interface ExportedHandler<Env = unknown> {
  fetch?(req: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response>;
  scheduled?(controller: ScheduledController, env: Env, ctx: ExecutionContext): void | Promise<void>;
  queue?(batch: MessageBatch, env: Env, ctx: ExecutionContext): void | Promise<void>;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

interface ScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
  noRetry(): void;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/workers/
- **Runtime APIs** — https://developers.cloudflare.com/workers/runtime-apis/
- **`wrangler` CLI** — https://developers.cloudflare.com/workers/wrangler/ (not required for `open-cloud`)
- **TypeScript types** — `@cloudflare/workers-types`

## Our docs

### Deployment

Deployed workers are persisted to SQLite. On server start, `reloadWorkers()` re-imports each `scriptPath` and rebuilds `env`. A worker's script file must still exist at the path recorded on deploy. If it moves, redeploy.

### Isolation modes

**In-process** (`isolation: "none"`)

```
HTTP → routeRequest → runtime.dispatchFetch → entry.module.fetch(req, env, ctx)
```

Your handler runs in the main Bun event loop. Fastest possible dispatch (~45 µs). Bindings are the actual service instances. One misbehaving worker affects everything.

**Isolate** (`isolation: "isolate"`)

```
HTTP → runtime.dispatchFetch → thread.dispatchFetch (RPC) → sandbox.ts → user.fetch
                                                         ↕ RPC for each binding call
```

Each worker owns a Bun Worker thread with a separate JSC heap. `fetch` requests are serialized via structured clone and sent to the thread. Every binding call (`env.DB.prepare`, etc.) is an RPC back to the main thread where the real service lives. Slower (~280 µs dispatch + RPC per binding call) but isolates faults and memory.

Switch per-server with `PLATFORM_RUNTIME_ISOLATION=isolate` or programmatically:

```typescript
new PlatformServer({ runtime: { isolation: "isolate", workerMemoryLimitMb: 256 } });
```

### `waitUntil`

```typescript
ctx.waitUntil(slowBackgroundWork());
return Response.json({ ok: true });   // returns immediately
```

`slowBackgroundWork()` continues after the response is sent. The runtime tracks all `waitUntil` promises per invocation; graceful shutdown drains them (10 s timeout). A `waitUntil` rejection is logged but doesn't fail the response.

### `passThroughOnException`

Marks the invocation so that if the handler throws, the runtime returns a 500 with the stack only when `PLATFORM_LOG_LEVEL=debug`. In production, exceptions yield a generic 500 and are logged as `worker_error` entries.

### Service bindings

```typescript
bindings: {
  INTERNAL: { type: "service", name: "INTERNAL", resourceId: "internal-api" },
}

// In the worker:
const res = await env.INTERNAL.fetch("/health");
```

How it works: `env.INTERNAL.fetch()` constructs a `Request` tagged with an `X-Platform-Service-Target: internal-api` header. The runtime unwraps it in `takeServiceBindingTarget`, looks up the target worker, and dispatches directly — no HTTP loopback.

In isolate mode the binding is an RPC proxy; the main thread does the routing.

### Schedules

`cronTriggers: ["*/5 * * * *"]` registers a cron for the worker. The scheduler (see [cron.md](cron.md)) polls every second and invokes `scheduled()` when an expression matches. Multiple cron triggers per worker are allowed.

### Queue consumers

```typescript
queueConsumers: [{ queue: "mail-out", batchSize: 25, maxRetries: 5 }]
```

The broker dispatches batches to the worker's `queue()` handler. See [queues.md](queues.md).

### Implementation file map

| File | Role |
|------|------|
| `src/runtime.ts` | `WorkerRuntime`, route matcher, dispatch, `waitUntil` tracking |
| `src/bindings.ts` | Build `env` from `BindingConfig` map, manage shared instances |
| `src/server.ts` | HTTP server, admin endpoints, lifecycle |
| `src/worker-isolate/thread-pool.ts` | Bun Worker thread pool |
| `src/worker-isolate/sandbox.ts` | Worker thread entry, binding proxies |
| `src/worker-isolate/rpc.ts` | Message types for main ↔ worker thread |
| `tests/worker-isolation.integration.test.ts` | Isolate mode end-to-end |
| `tests/integration.test.ts` | Full-server tests |
| `benchmarks/services/runtime.bench.ts` | Dispatch benchmarks |

### Performance notes

- In-process fetch dispatch: p50 45 µs, p99 150 µs, ~18 000 ops/sec
- Isolate fetch dispatch: p50 280 µs, p99 900 µs, ~3 500 ops/sec
- Isolate binding RPC (single call): ~50 µs overhead per call
- Memory in-process: negligible extra beyond your handler allocations
- Memory isolate: ~20 MB per warm worker thread (V8 heap + sandbox)

# open-cloud

open-cloud is a self-hosted replica of the Cloudflare developer platform, written in TypeScript and running on [Bun](https://bun.sh). A Worker keeps its usual `fetch`, `scheduled` and `queue` handlers and makes the same calls to its KV, D1, R2, Durable Object and Queue bindings that it would make on Cloudflare, but the whole platform runs as one process on your laptop, a VPS or a CI machine, with its state in SQLite files and plain directories under `./data`.

Cloudflare's platform is good to build on, but its local workflow of `wrangler dev`, `workerd` and Miniflare boots a C++ runtime to simulate services that in production only Cloudflare hosts. open-cloud takes the other end of that trade-off by reimplementing the services as ordinary TypeScript over SQLite and the filesystem, for people who want to develop offline, run CI against real storage instead of mocks, or host a small service on a machine they control. It also means you can read how a Durable Object alarm survives a restart, open your state with `sqlite3`, clear it with `rm -rf data`, and change a binding that doesn't do what you need.

The goal is API compatibility on one machine rather than a copy of Cloudflare's network, so there is no edge, no replication and no global coordination, and the services below cover the common surface rather than all of it. open-cloud is an independent project, not affiliated with or endorsed by Cloudflare.

## How it works

A single `PlatformServer` owns the HTTP listener, the [worker runtime](documentation/workers.md) and the services. When you deploy a worker, the platform imports its module, builds an `env` object from the binding configuration and records the deployment in `data/platform.sqlite`, which is how workers come back after a restart. An incoming request goes first to the admin endpoints and any optional services you have enabled, then to static assets, and finally to the first worker whose route matches its path.

The bindings are in-process objects rather than network clients. KV, D1 and Queues sit directly on `bun:sqlite` in WAL mode, R2 writes content-addressed blobs to disk and keeps its metadata in SQLite, and each Durable Object gets its own SQLite file and handles one request at a time. Timers in the same process deliver queue batches, fire cron triggers, wake Durable Object alarms and evict idle instances.

Workers normally run in the main process, which makes dispatch a direct function call but lets one badly behaved worker stall the others. Setting `runtime: { isolation: "isolate" }` moves each worker to its own Bun Worker thread with a separate JavaScript heap, and every binding call becomes a structured-clone message back to the main thread, where the services and Durable Object classes stay. That keeps a worker's globals, crashes and busy loops out of the main thread, but it isn't a security sandbox: the thread still has Bun's filesystem and network APIs, `workerMemoryLimitMb` isn't enforced on Bun, and going over `workerCpuTimeMs` only logs a warning. In either mode, run only code you trust.

## Quick start

You need Bun 1.2 or newer on macOS or Linux, or WSL2 on Windows.

```bash
git clone https://github.com/chrischabot/open-cloud.git
cd open-cloud
bun install
```

`bun start` now runs the server on port 8080, but application requests get a 404 because nothing is deployed, and deployment happens in code rather than through a CLI or an upload API. To deploy something, add a worker at `workers/hello.ts`:

```typescript
export default {
  async fetch(request, env) {
    const visits = Number((await env.STATS.get("visits")) ?? 0) + 1;
    await env.STATS.put("visits", String(visits));
    return Response.json({ visits });
  },
};
```

and a host script at `serve.ts`. The package is private, so the script imports from the checkout:

```typescript
import { PlatformServer } from "./src/server.ts";

const server = new PlatformServer();
await server.start();

await server.deployWorker({
  id: "hello",
  name: "hello",
  scriptPath: `${import.meta.dir}/workers/hello.ts`,
  bindings: {
    STATS: { type: "kv", name: "STATS", resourceId: "stats" },
  },
  routes: ["/*"],
});
```

Then run it and make a request:

```bash
bun run serve.ts
curl http://localhost:8080/
```

Each request returns a higher `visits` count. The count lives in `data/kv/stats.sqlite`, and the next start brings the deployment back as well, even from a plain `bun start`. For development, use `bun --watch run serve.ts`, and delete `data/` whenever you want a clean slate. Keep `scriptPath` absolute, because the runtime passes it straight to `import()` from inside `src/`, so a relative path resolves against that directory and not your working directory.

## Using more of the platform

A larger worker can use several bindings, a Durable Object class, a queue consumer and a cron handler:

```typescript
// workers/api.ts
export class Counter {
  constructor(state) {
    this.state = state;
  }

  async fetch() {
    const n = ((await this.state.storage.get("n")) ?? 0) + 1;
    await this.state.storage.put("n", n);
    return Response.json({ n });
  }
}

export default {
  async fetch(request, env) {
    const stub = env.COUNTER.get(env.COUNTER.idFromName("global"));
    const { n } = await (await stub.fetch("https://do/increment")).json();
    await env.FILES.put(`hits/${n}.txt`, request.url);
    await env.HITS.send({ n });
    return Response.json({ n });
  },

  async queue(batch, env) {
    await env.DB.exec("CREATE TABLE IF NOT EXISTS hits (n INTEGER)");
    for (const message of batch.messages) {
      await env.DB.prepare("INSERT INTO hits (n) VALUES (?)").bind(message.body.n).run();
      message.ack();
    }
  },

  async scheduled(controller) {
    console.log(`cron ${controller.cron} ran`);
  },
};
```

Its deployment names each binding, along with the class, routes and cron triggers. If you ran the quick start, call `await server.removeWorker("hello")` before this deployment so its persisted `/*` route does not intercept these requests:

```typescript
await server.deployWorker({
  id: "api",
  name: "api",
  scriptPath: `${import.meta.dir}/workers/api.ts`,
  bindings: {
    DB:      { type: "d1", name: "DB", resourceId: "main" },
    FILES:   { type: "r2", name: "FILES", resourceId: "uploads" },
    HITS:    { type: "queue", name: "HITS", resourceId: "hits" },
    COUNTER: { type: "durable_object", name: "COUNTER", resourceId: "Counter" },
  },
  durableObjectClasses: ["Counter"],
  routes: ["/api/*"],
  cronTriggers: ["*/5 * * * *"],
});
```

Routes match the path only, so a hostname in a pattern is ignored and `/api/*` doesn't match a bare `/api`. The first match in deployment order wins, which means specific routes should be deployed before catch-alls. Every worker must export `fetch`, even one that only consumes a queue. A worker that exports `queue` becomes the consumer of every queue it binds, and [cron triggers](documentation/cron.md) use five-field expressions evaluated in the server's local time zone.

## What a worker can use

These binding types work in a deployed worker. A `resourceId` can contain letters, digits, `.`, `_` and `-`.

| Service | `type` | How it behaves here |
|---------|--------|---------------------|
| [KV](documentation/kv.md) | `kv` | One SQLite file per namespace, with TTLs, metadata and cursor pagination |
| [D1](documentation/d1.md) | `d1` | One SQLite file per database; `batch()` runs in a transaction |
| [R2](documentation/r2.md) | `r2` | Content-addressed blobs on disk with metadata in SQLite, including multipart uploads but no S3-compatible API or range reads |
| [Durable Objects](documentation/durable-objects.md) | `durable_object` | One SQLite file per instance, one request at a time, alarms that survive restarts; stubs expose `fetch` only |
| [Queues](documentation/queues.md) | `queue` | Stored in SQLite and polled once a second in batches of 10, with a dead-letter table after three failed deliveries |
| [Vectorize](documentation/vectorize.md) | `vectorize` | Vectors in SQLite, searched by a linear scan in memory; the binding is fixed at 768 dimensions and cosine similarity |
| [Workers AI](documentation/workers-ai.md) | `ai` | Forwards text generation and embeddings to Ollama or an OpenAI-compatible API |
| [Browser Rendering](documentation/browser-rendering.md) | `browser` | Client for the Quick Actions server below |
| [Rate Limiting](documentation/rate-limiter.md) | `rate_limit` | Fixed windows in SQLite; the binding allows 100 calls per 60 seconds |
| [Analytics Engine](documentation/analytics-engine.md) | `analytics_engine` | Appends events to SQLite, readable with `createAnalyticsEngineStore(dataDir).query(name)` |
| [Secrets](documentation/secrets.md) | `secret` | AES-256-GCM in SQLite; store values with `createSecretsManager(dataDir).setSecret("__global__", name, value)`, and the binding reads them at deploy time |
| [Service bindings](documentation/service-bindings.md) | `service` | `fetch` dispatches directly to another deployed worker, by ID or name |

## Optional HTTP services

These stay off until you name them in the `services` config of `new PlatformServer({...})`.

| Service | Key | Default route | What you get |
|---------|-----|---------------|--------------|
| [Static assets](documentation/static-assets.md) | `staticAssets` | `/`, tried before workers | Files from `assetsDir`, with ETags and pre-compressed `.gz` variants |
| [AI Gateway](documentation/ai-gateway.md) | `aiGateway` | `/__ai` | OpenAI-style chat proxy with an in-memory response cache, a per-client rate limit, provider fallback and a SQLite request log |
| [Browser Rendering](documentation/browser-rendering.md) | `browserRendering` | `/__browser` | `screenshot`, `pdf`, `content`, `scrape` and `markdown` actions, given Chrome or Chromium and `bun add puppeteer-core`; set `serviceUrl` to point the `browser` binding here |
| [MCP](documentation/mcp.md) | `mcp` | `/__mcp` | JSON-RPC over POST for tools and resources; this route starts with no tools, so create your own server with `createMcpServer` when you need them |
| [OAuth](documentation/oauth.md) | `oauth` | `/__oauth` | Authorization-code and refresh-token grants for development: every request is approved as `default-user`, with no login step or PKCE |

## Not wired into the server

The [Cache API](documentation/cache.md), [Workflows](documentation/workflows.md) and [Email](documentation/email.md) exist as tested classes that the server doesn't use. `src/index.ts` exports `createCacheStorage`, `createWorkflowEngine` and `createEmailRouter` for your own code, but nothing hands them to a deployed worker, so there is no `caches` global and an `email()` handler is never called. Workflows skips completed steps when an instance re-executes, though nothing resumes instances at startup, and the email router records forwards, replies and rejections without sending mail. Backups in `src/services/backup.ts` and the audit log in `src/services/audit-log.ts` likewise act only when your code calls them.

## Current limitations

- **Wrangler.** You describe bindings in `deployWorker`, not `wrangler.toml`, and there is no `cloudflare:workers` module, so Durable Objects are plain classes. Handler code that stays on this surface keeps the Cloudflare shape, but deploying it there means describing its bindings again.
- **WebSockets and SQL storage.** The server doesn't accept upgrades, and Durable Objects have no working `acceptWebSocket()` or `storage.sql`.
- **Large uploads.** The server rejects any request that declares a body over 10 MB, and R2 `put` holds the whole object in memory.
- **Hyperdrive.** `createHyperdrive` parses a connection string and doesn't pool, and the [`hyperdrive` binding](documentation/hyperdrive.md) can't currently be deployed, because it parses its resource ID as that URL and resource IDs can't contain `:` or `/`.
- **Isolate mode.** R2 multipart uploads throw, service bindings answer 503, and secret bindings don't arrive as strings.

## Running it on a server

The defaults suit a trusted network. The server listens on `0.0.0.0:8080`, sends `Access-Control-Allow-Origin: *` unless a response sets its own, and puts no authentication in front of workers or the optional services. `/__admin/*` accepts `Authorization: Bearer $PLATFORM_ADMIN_TOKEN` or `X-Admin-Token`, and it always accepts loopback requests, so a reverse proxy on the same machine shouldn't forward those paths.

`bun start` drains in-flight work on `SIGINT` and `SIGTERM`. A host script of your own should call `await server.shutdown()` from its signal handlers.

### Configuration

`new PlatformServer()` and `bun start` read only these environment variables:

| Variable | Effect |
|----------|--------|
| `PLATFORM_ADMIN_TOKEN` | Token for non-loopback access to `/__admin/*` |
| `PLATFORM_LOG_LEVEL` | `debug`, `info`, `warn` or `error`; defaults to `info` |
| `PLATFORM_SECRET_KEY` | Master key for the secret store; without it, secrets use a fixed development key |
| `OPENAI_API_KEY`, or any name in a provider's `apiKeyEnvVar` | API key sent to that AI provider |

Everything else goes in the object you pass to the constructor, so changing the port or data directory means using a host script rather than `bun start`:

```typescript
const server = new PlatformServer({
  gateway: { listenAddress: "127.0.0.1", port: 8080 },
  storage: { dataDir: "/var/lib/open-cloud" },
  runtime: { isolation: "isolate" },
  services: {
    aiGateway: {},
    staticAssets: { assetsDir: "./public" },
  },
});
```

The `PLATFORM_GATEWAY_*`, `PLATFORM_RUNTIME_*`, `PLATFORM_STORAGE_DATA_DIR`, `PLATFORM_AI_*`, `PLATFORM_BROWSER_*` and `PLATFORM_SERVICES_JSON` variables apply only if you compose the Effect layers in `src/app/layers.ts`.

With the default AI config, `@cf/meta/llama-3.1-8b-instruct` goes to OpenAI, because both default providers map that name and the later one wins, and every other model name goes to Ollama at `http://localhost:11434` unchanged.

### Admin endpoints

| Endpoint | Purpose |
|----------|---------|
| `GET /__admin/health`, `GET /__admin/readyz` | Readiness, including SQLite connectivity |
| `GET /__admin/livez` | Liveness |
| `GET /__admin/workers` | IDs of deployed workers |
| `GET /__admin/metrics` | Prometheus metrics |

Logs are JSON lines on stdout and stderr.

### Docker

```bash
docker build -t open-cloud .
docker run -p 8080:8080 -v open-cloud-data:/app/data --env-file platform.env open-cloud
```

Here `platform.env` holds `PLATFORM_ADMIN_TOKEN` and `PLATFORM_SECRET_KEY`. The image runs as a non-root user with a health check against `/__admin/livez`, but it contains only the platform, without Chrome or `puppeteer-core`, so serving your own workers means mounting them with your host script and overriding the command:

```bash
docker run -p 8080:8080 \
  -v open-cloud-data:/app/data \
  -v "$PWD/serve.ts:/app/serve.ts:ro" \
  -v "$PWD/workers:/app/workers:ro" \
  --env-file platform.env \
  open-cloud bun run serve.ts
```

## Development

```bash
bun test                                             # whole suite
bun test tests/kv.test.ts                            # one service
bun test tests/integration.test.ts                   # full server and worker dispatch
bun test tests/worker-isolation.integration.test.ts  # isolate mode
bun run dev                                          # bare server with --watch
```

The suite has about 400 test cases in 23 files. Storage and worker dispatch are exercised for real against temporary directories rather than mocked.

[`documentation/implementation.md`](documentation/implementation.md) walks through request flow, isolate RPC and the server lifecycle with diagrams, and [`CLAUDE.md`](CLAUDE.md) holds the conventions and the checklist for adding a service, with [`AGENTS.md`](AGENTS.md) pointing other coding agents to it. Some per-service notes in [`documentation/`](documentation/) describe config keys and endpoints the code doesn't have yet, so when one disagrees with this README, trust `src/types.ts` and the source.

### Benchmarks

```bash
bun run benchmarks/run.ts                       # all suites
bun run benchmarks/run.ts kv d1 r2              # selected suites
bun run benchmarks/run.ts --output report.json  # custom report path
```

These figures come from [`reports/baseline.json`](reports/baseline.json), recorded on 15 April 2026 with Bun 1.2.23 on a 2-core x64 Linux machine. They are direct calls to the service classes in one process, so they show what the storage layer costs and leave out HTTP and worker dispatch. The Vectorize rows show the linear scan, with query time growing in step with the index. Worker dispatch has its own suite, `bun run benchmarks/run.ts runtime`, and [`benchmarks/README.md`](benchmarks/README.md) explains the method.

| Operation | p50 | p99 |
|-----------|----:|----:|
| KV `get`, hot key | 8.4 µs | 22.7 µs |
| KV `put`, 1 KB | 18.7 µs | 57.1 µs |
| D1 `first`, by ID | 8.3 µs | 19.5 µs |
| R2 `put`, 1 MB | 870 µs | 3.7 ms |
| Durable Object `stub.fetch` | 21.5 µs | 56.8 µs |
| Queues `send` | 14.8 µs | 46.2 µs |
| Vectorize `query`, top 10 of 1,000 at 384 dimensions | 675 µs | 1.3 ms |
| Vectorize `query`, top 10 of 10,000 at 384 dimensions | 7.6 ms | 10.8 ms |
| Cache `match`, hit | 1.1 ms | 1.7 ms |

### Repository layout

```
src/
  server.ts          HTTP server, admin endpoints, lifecycle
  runtime.ts         worker deployment, route matching, dispatch
  bindings.ts        builds env from binding config
  types.ts           Cloudflare-compatible interfaces
  services/          <name>.ts implementations and <name>/ Effect v4 layers
  worker-isolate/    worker threads and binding RPC
  app/layers.ts      Effect layer composition
tests/               service and integration tests
benchmarks/          suites and runner
documentation/       per-service notes and implementation.md
reports/             checked-in benchmark baseline
```

## Project background

- [open-cloud project overview](https://chabot.dev/projects/#open-cloud) on Chris Chabot’s site.
- [Cloudflare Workers without leaving the laptop](https://chabot.dev/blog/cloudflare-local-bindings/): running Worker bindings together in one local process.

## License

MIT, as declared by the project. There is no separate `LICENSE` file yet.

The binding interfaces in `src/types.ts` mirror Cloudflare's `@cloudflare/workers-types`, and the platform builds on [Bun](https://bun.sh) and [Effect](https://effect.website). Cloudflare® is a registered trademark of Cloudflare, Inc.

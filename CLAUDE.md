# CLAUDE.md — agent instructions for `open-cloud`

This file is what you read before doing anything else here. It is meant for Claude and other coding agents, and is intentionally terse.

## What this repo is

A self-hosted replica of the Cloudflare developer platform — Workers, KV, D1, R2, Durable Objects, Queues, Vectorize, AI Gateway, and more — written in TypeScript, running on Bun, backed by SQLite and the local filesystem.

**Full overview:** [README.md](README.md)
**Internals & diagrams:** [documentation/implementation.md](documentation/implementation.md)
**Per-service docs:** [documentation/](documentation/)

## Running it

```bash
bun install              # once
bun start                # HTTP server on :8080, all services on
bun run dev              # same, with file watch
```

Data directory defaults to `./data` (override with `PLATFORM_STORAGE_DATA_DIR`). Safe to delete for a clean slate.

## Testing

```bash
bun test                                   # full suite (~343 tests, ~5 s)
bun test tests/<service>.test.ts           # single service
bun test tests/integration.test.ts         # full server + worker e2e
bun test tests/worker-isolation.integration.test.ts
```

**Rules:**

- Every test uses `withTempDir` from `src/testing/BunEffect.ts` for isolation. No global state.
- Do **not** mock SQLite, filesystem, or worker dispatch. Tests spin up real services; it's fast enough.
- A change is "done" only when `bun test` is green.

## Benchmarking

```bash
bun run benchmarks/run.ts                  # all suites, ~10 min
bun run benchmarks/run.ts kv d1 r2         # specific
bun run benchmarks/run.ts --output reports/my-run.json
```

Before and after performance-sensitive changes, capture JSON reports and reference them in your summary. Baseline is `reports/baseline.json`.

## Layout (memorize this)

```
src/
  server.ts          # HTTP server, admin endpoints, lifecycle
  runtime.ts         # WorkerRuntime — route matching, dispatch, waitUntil
  bindings.ts        # createBindings() — env factory + shared instance cache
  config.ts          # loadConfig shim
  types.ts           # Cloudflare-compatible type declarations
  index.ts           # Public surface (what the package exports)
  core/              # PlatformConfigService, PlatformPaths, logging, errors, ids
  services/
    <name>.ts        # LEGACY class impl — the real code
    <name>/          # Effect v4 wrapper (thin): Service tag, live layer, errors
  worker-isolate/    # Bun Worker thread pool + RPC
  app/layers.ts      # Effect layer composition
  testing/           # withTempDir, makeTestLayer
tests/               # one file per service
benchmarks/          # lib/, services/<name>.bench.ts, run.ts
documentation/       # per-service docs + implementation.md
```

Most services have both a legacy class file (`src/services/kv.ts`) and an Effect folder (`src/services/kv/`). **The legacy class is the real implementation.** Effect wrappers are thin — don't duplicate logic there.

## Adding or modifying a service

**Adding** — full checklist in [documentation/implementation.md §12](documentation/implementation.md).

Short version:

1. `src/services/my-service.ts` — `class MyServiceImpl` + `createMyService(dataDir, …)` factory
2. `src/types.ts` — extend `BindingType` if there's a binding; add interface
3. `src/bindings.ts` — add `case "my_service":` in the switch, cache keyed by `"my_service:{resourceId}"`
4. `src/services/my-service/` — Effect wrapper (service tag + live + errors), then register in `src/app/layers.ts`
5. `src/index.ts` — export both legacy and Effect entry points
6. `tests/my-service.test.ts` — tests using `withTempDir`
7. `benchmarks/services/my-service.bench.ts` + entry in `benchmarks/run.ts`
8. `documentation/my-service.md` matching the style of existing service docs
9. Link in the README service table

**Modifying** — edit the legacy class; keep Effect wrappers thin. Always add or update tests in the matching `tests/<name>.test.ts`.

## Conventions

- **Cloudflare API parity first.** Binding shapes must match `@cloudflare/workers-types` so worker code runs unchanged on real Cloudflare.
- **SQLite for durable state.** WAL mode, busy timeout, idempotent `CREATE TABLE IF NOT EXISTS` on service setup.
- **No in-memory-only state for things the user wrote.** If a worker pushed data in, that data must survive a restart.
- **No over-engineering.** We do not have a migrations framework; do additive schema changes. We do not have feature flags; just change the code.
- **No comments explaining what code does.** Comments are only for non-obvious *why*.
- **Don't add backward-compat shims** unless an external caller depends on the shape. Internal refactors update all call sites.
- **Graceful shutdown matters.** If your service holds a resource, expose `close()` / `dispose()` and hook into `disposeBindingCache()` or the server's shutdown path.

## Code style

- TypeScript with strict types from `tsconfig.json`. Prefer explicit over inferred when it's a public API.
- Functions stay small; one SQLite call per method is common.
- Throw typed errors (`KVStorageError`, etc.) from Effect layers. Legacy classes can throw plain `Error` — binding-level wrappers add the tag.
- Formatting is Bun-default / Prettier-default. Don't introduce `.prettierrc` or `.editorconfig` unless asked.

## Observability

- Logs are JSON to stdout. Use `createLogger(component)` from `src/logging.ts`.
- Prometheus metrics at `/__admin/metrics` — register counters/gauges in `src/services/metrics.ts`.
- No tracing SDK wired up yet; `src/core/observability/Tracing.ts` is a stub.

## Admin endpoints

All under `/__admin/*`. Require `Authorization: Bearer $PLATFORM_ADMIN_TOKEN` **or** loopback. Never expose to the public internet without a token.

| Endpoint | Purpose |
|----------|---------|
| `/__admin/health`, `/__admin/readyz` | Readiness + SQLite connectivity |
| `/__admin/livez` | Liveness probe |
| `/__admin/workers` | List deployed workers |
| `/__admin/metrics` | Prometheus metrics |

## Things not to do

- **Don't hit the network from tests.** Stub your HTTP upstream; Workers AI / AI Gateway have testing seams.
- **Don't import from `node_modules` at runtime** except for declared dependencies. Prefer Bun stdlib.
- **Don't introduce new build steps.** This runs directly via `bun`; no `tsc` build, no bundler.
- **Don't touch `reports/baseline.json`** in a change unrelated to performance. Regenerate only when comparing runs.
- **Don't rename binding types or config keys** without a migration plan — persisted worker configs will break.
- **Don't call `rm -rf` on `data/`** from tests; always use `withTempDir`.

## If you're stuck

1. Read the relevant `documentation/<service>.md`.
2. Read the legacy class in `src/services/<service>.ts`.
3. Read the tests in `tests/<service>.test.ts` — they show the intended usage.
4. Search for similar patterns in sibling services; the codebase is internally consistent.

## Performance budget (rule of thumb)

- Server idle: **≤ 100 MB RSS**
- Binding call dispatch overhead: **< 50 µs** in-process, **< 500 µs** in isolate
- Cold service open: **< 5 ms**
- `bun test` full suite: **< 10 s**

A change that regresses any of these by > 10 % needs a justification in the commit/PR description.

## License & authorship

MIT. Not affiliated with Cloudflare.

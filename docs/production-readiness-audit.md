# Production Readiness Audit

**Date:** 2026-04-15
**Baseline:** 20 services, 330 tests, 779 assertions, Effect v4 service modules

---

## Executive Summary

The platform is a **strong functional prototype** with significant production hardening already done. The 330 passing tests cover core behavior well. Key areas addressed: admin auth, graceful shutdown, queue crash recovery, DO alarm restoration, structured logging, config validation, resource ID validation, worker thread isolation, CORS, request body limits, Docker deployment, persistent worker registry, cron scheduler wiring, Prometheus metrics, static asset symlink hardening, and worker error sanitization.

**Remaining blockers for production:** R2 write durability, backup mechanism, browser rendering SSRF, and operational tooling gaps.

---

## What's Already Been Addressed

| Area | Status | Evidence |
|------|--------|----------|
| Admin API authentication | Done | Token + loopback check in `server.ts` |
| Graceful shutdown with drain | Done | `shutdown()` method drains in-flight, queues, DOs |
| Queue crash recovery | Done | `processing` → `pending` on startup in `queues.ts` |
| DO alarm restoration | Done | `restoreAlarms()` scans persisted state on startup |
| Health/readiness checks | Done | `/__admin/health`, `/__admin/livez` endpoints |
| Structured JSON logging | Done | `logging.ts` → `emitStructuredEntry()` |
| Config validation | Done | `defaults.ts` validates all fields |
| Resource ID validation | Done | `validation.ts` + `core/ids.ts` pattern check |
| Worker thread isolation | Done | `worker-isolate/` with RPC bridge |
| CORS headers | Done | `server.ts` preflight + response headers |
| Request body size limits | Done | 10MB default in `server.ts` |
| Binding cache disposal | Done | `disposeBindingCache()` in `bindings.ts` |
| Queue consumer cleanup | Done | `unregisterConsumer()` on worker removal |
| Docker deployment | Done | `Dockerfile` with non-root user, health check |
| Effect v4 service modules | Done | All 20 services have Effect Context.Service definitions |
| Persistent worker registry | Done | SQLite `workers` table in `server.ts`, reload on startup |
| Cron scheduler wiring | Done | `CronScheduler` integrated in `server.ts` lifecycle |
| Prometheus metrics endpoint | Done | `/__admin/metrics` in Prometheus text format |
| Static asset symlink hardening | Done | `realpathSync.native()` containment in `static-assets.ts` |
| Worker error sanitization | Done | Generic "Internal Worker Error" in `runtime.ts` |

---

## Gap Analysis by Category

### 1. Security

| # | Severity | Gap | File(s) | Fix | Effort |
|---|----------|-----|---------|-----|--------|
| S1 | **Critical** | Workers run unsandboxed in default `isolation: "none"` mode | `runtime.ts` | Default to `isolation: "isolate"` for untrusted code. Document "none" as trusted-only | S |
| S3 | **Critical** | Browser Rendering runs Chrome with `--no-sandbox` and accepts arbitrary URLs (SSRF) | `browser-rendering.ts` | Block private IPs/localhost/file/data schemes. Remove `--no-sandbox` or document risk | M |
| S4 | **Critical** | OAuth stores secrets in plaintext, has no PKCE, issues codes for hardcoded `"default-user"` | `mcp.ts` (OAuthProvider) | Hash secrets at rest, add PKCE support, implement real user authentication | L |
| S5 | **Important** | No per-worker secret scoping in bindings — `secret` binding uses `__global__` scope | `bindings.ts` | Use worker ID as secret scope, not `__global__` | S |
| S7 | **Important** | Browser sessions share state between callers (cookies, cache) | `browser-rendering.ts` | Use incognito browser contexts per request | M |
| S8 | **Important** | No request logging for admin endpoints | `server.ts` | Log admin request details (who, what, when) | S |

### 2. Reliability & Durability

| # | Severity | Gap | File(s) | Fix | Effort |
|---|----------|-----|---------|-----|--------|
| R2 | **Critical** | R2 writes are not crash-safe — blob then metadata without temp+fsync+rename | `r2.ts` | Write to temp file, fsync, atomic rename, then commit metadata in transaction | L |
| R3 | **Critical** | R2 never garbage-collects orphaned blobs (delete/replace leaves old blobs) | `r2.ts` | Add blob reference counting or mark-and-sweep GC | L |
| R4 | **Critical** | R2 multipart completion loads entire object into memory | `r2.ts` | Stream parts into temp file or append-only writer | L |
| R6 | **Important** | `waitUntil()` background tasks tracked but not awaited on shutdown in in-process mode | `runtime.ts` | Drain `pendingWaitUntil` set during shutdown | S |
| R7 | **Important** | `blockConcurrencyWhile()` is a no-op — just calls callback directly | `durable-objects.ts` | Implement proper request gating during startup/critical sections | M |
| R8 | **Important** | D1 `dump()` reads .sqlite file directly — may miss WAL data | `d1.ts` | Use SQLite backup API or `VACUUM INTO` | M |
| R9 | **Important** | All service schemas use `CREATE TABLE IF NOT EXISTS` with no migration path | All service `.ts` files | Add versioned migration system with `schema_migrations` table | L |
| R10 | **Important** | DO WebSocket support is stubbed (`acceptWebSocket`, `getWebSockets`, `getTags`) | `durable-objects.ts` | Either implement or explicitly reject/document as unsupported | L |
| R12 | **Important** | Route redeploy is not atomic — append new routes after filtering old ones | `runtime.ts` | Stage new routes, validate no conflicts, swap atomically | M |

### 3. Observability

| # | Severity | Gap | File(s) | Fix | Effort |
|---|----------|-----|---------|-----|--------|
| O2 | **Important** | No request-level access logging (method, path, status, latency for every request) | `server.ts` | Log at `info` level for every request (currently `debug`) | S |
| O3 | **Important** | No tracing/context propagation across service boundaries | Core + services | Wire `@effect/opentelemetry` when tracing is enabled | L |
| O4 | **Important** | No audit log for deploys, admin actions, OAuth events | `server.ts` | Add append-only audit records in platform.sqlite | M |
| O5 | **Important** | AI Gateway `request_log` grows unbounded — no retention policy | `ai-gateway.ts` | Add log retention/compaction (delete entries older than N days) | S |
| O6 | **Nice-to-have** | No dashboards or alert definitions | New files | Add Grafana dashboard JSON + alerting rules | M |

### 4. Deployment & Operations

| # | Severity | Gap | File(s) | Fix | Effort |
|---|----------|-----|---------|-----|--------|
| D1 | **Critical** | No backup/restore mechanism for any service data | New file needed | Add `/__admin/backup` endpoint using `VACUUM INTO` for SQLite, tar for R2 blobs | L |
| D2 | **Important** | No CI/CD pipeline | New `.github/workflows/` | Add lint/typecheck/test/build-image pipeline | M |
| D3 | **Important** | No worker script upload API — deploy by file path only | `server.ts` | Add `POST /__admin/workers` with script body + config | L |
| D4 | **Important** | No environment separation (dev/staging/prod) | `config.ts` | Support profiles/environments, separate data dirs | M |
| D5 | **Important** | `package.json` lacks runtime deps/scripts/engine pinning | `package.json` | Pin Bun version, add lockfile verification | S |
| D6 | **Important** | No runbooks for common operational tasks | New docs | Write restart, backup, rollback, queue-DLQ, disk-full procedures | M |
| D7 | **Nice-to-have** | No hot reload or canary deployment strategy | `runtime.ts` | Add versioned route swaps and canary percentage routing | L |

### 5. API Completeness

| # | Severity | Gap | File(s) | Fix | Effort |
|---|----------|-----|---------|-----|--------|
| A1 | **Important** | Service bindings (Worker-to-Worker) unimplemented | `bindings.ts` | Implement `"service"` binding type as in-process fetch proxy | M |
| A2 | **Important** | `caches` API not injected into worker context | `runtime.ts` | Inject CacheStorageImpl as `caches` global in worker env | M |
| A3 | **Important** | HTMLRewriter not implemented | New file | Use `lol-html` or implement subset SAX parser | L |
| A4 | **Important** | R2 range requests not fully implemented | `r2.ts` | Support `Range` header in get(), return partial content | M |
| A5 | **Important** | MCP SSE/Streamable HTTP transport incomplete | `mcp.ts` | Implement GET with SSE for server-to-client notifications | M |
| A6 | **Important** | Queue `contentType: "v8"` declared in types but not implemented | `queues.ts` | Either implement V8 serialization or remove from type | S |
| A7 | **Nice-to-have** | D1 Sessions API (sequential consistency) not implemented | `d1.ts` | Add `withSession()` method with bookmark tracking | M |

### 6. Testing Gaps

| # | Severity | Gap | Fix | Effort |
|---|----------|-----|-----|--------|
| T1 | **Important** | No restart/crash recovery tests | Add tests that create data, close, reopen, verify persistence | M |
| T2 | **Important** | No security tests (path traversal, SSRF, injection) | Add tests for `../` paths, null bytes, internal IPs | M |
| T3 | **Important** | No load/stress tests | Add test that sends N concurrent requests | M |
| T4 | **Important** | Integration test doesn't test server HTTP endpoints | Add tests that start server and make real HTTP requests | M |
| T5 | **Important** | No tests for admin API auth | Add tests verifying auth rejection/acceptance | S |
| T6 | **Important** | Worker isolation test only covers basic global separation | Add tests for fs/net/process access blocking | M |
| T7 | **Nice-to-have** | No Cloudflare SDK compatibility test suite | Add tests verifying exact type/behavior match | L |

### 7. Effect v4 Migration Completion

| # | Severity | Gap | Fix | Effort |
|---|----------|-----|-----|--------|
| E1 | **Important** | `bindings.ts` still uses imperative service instantiation | Migrate to use Effect service layers | L |
| E2 | **Important** | `runtime.ts` uses Promise sets instead of Effect Fibers | Migrate to Effect Fiber-based tracking | L |
| E3 | **Important** | `server.ts` uses imperative request handling | Migrate request pipeline to Effect | L |
| E4 | **Important** | Effect service modules not yet consumed by bindings/runtime | Wire bindings.ts to use Effect services | L |
| E5 | **Important** | Effect Logger is noop Layer.empty | Implement real Effect Logger routing to emitStructuredEntry | M |
| E6 | **Important** | Effect Tracing is noop — @effect/opentelemetry not wired | Wire OpenTelemetry SDK when enabled | M |
| E7 | **Nice-to-have** | Tests don't exercise Effect service layers directly | Add Effect-native tests | L |

---

## Resource Management Issues

| # | File | Issue | Fix |
|---|------|-------|-----|
| RM1 | `bindings.ts` | Instance cache grows unbounded | Add LRU eviction or size limit |
| RM2 | `vectorize.ts` | Loads entire vector index into memory | Add memory budget or lazy loading |
| RM3 | `ai-gateway.ts` | Rate limit map grows unbounded | Prune expired windows periodically |
| RM4 | `browser-rendering.ts` | Browser pool waiters busy-wait | Use async queue with timeout |
| RM5 | `kv.ts` | Sweep expired keys on every read | Move to background sweeper |

---

## Prioritized Top 10 Action Items

| Priority | Item | Category | Gap Ref | Effort | Impact |
|----------|------|----------|---------|--------|--------|
| **1** | R2 atomic writes + blob GC | Durability | R2, R3 | L | Data loss risk |
| **2** | Backup/restore mechanism | Operations | D1 | L | No recovery path |
| **3** | Browser rendering SSRF protection | Security | S3 | M | Server-side request forgery |
| **4** | Worker script upload API | Operations | D3 | L | Deploy workflow blocked |
| **5** | Service bindings (Worker-to-Worker) | API | A1 | M | Common Cloudflare pattern |
| **6** | CI/CD pipeline | Operations | D2 | M | No automated quality gates |
| **7** | Request access logging (promote to info) | Observability | O2 | S | Operational visibility |
| **8** | OAuth hardening (PKCE, hashed secrets) | Security | S4 | L | Security vulnerability |
| **9** | Schema migrations for all services | Reliability | R9 | L | No upgrade path |
| **10** | OpenTelemetry tracing integration | Observability | O3 | L | Distributed tracing |

---

## Effort Estimates

| Category | Effort |
|----------|--------|
| Security hardening (S1, S3-S8) | 2-4 engineer-weeks |
| Reliability/durability (R2-R12) | 4-6 engineer-weeks |
| Observability (O2-O6) | 1.5-2.5 engineer-weeks |
| Deployment/operations (D1-D7) | 3-4 engineer-weeks |
| API completeness (A1-A7) | 3-5 engineer-weeks |
| Testing gaps (T1-T7) | 2-3 engineer-weeks |
| Effect migration completion (E1-E7) | 4-6 engineer-weeks |

### Realistic Totals

- **Internal beta (trusted team, single operator):** 4-6 engineer-weeks
  - Must-do: D2, T5, O2, S8
- **Internal production (team deployment):** 10-14 engineer-weeks
  - Add: R2, R3, D1, D3, S3, S5, A1, O4, E1-E4
- **Public/multi-tenant production:** 18-24 engineer-weeks
  - Add: S1, S4, S7, R7, R10, A2-A7, T1-T7, E5-E7

---

## Recommended Phased Plan

### Phase A: Internal Beta (completed items + 1-2 weeks remaining)

Already done:
- ~~Persistent worker registry~~ (server.ts)
- ~~Cron scheduler wiring~~ (server.ts)
- ~~Prometheus metrics~~ (/__admin/metrics)
- ~~Static asset symlink fix~~ (static-assets.ts)
- ~~Worker error sanitization~~ (runtime.ts)

Remaining:
1. **CI/CD pipeline** — GitHub Actions for test + build
2. **Admin auth tests** — verify token and loopback logic
3. **Request access logging** — promote request_completed to info level

### Phase B: Internal Production (4-6 weeks)

4. **R2 atomic writes** — temp+fsync+rename pattern
5. **R2 blob GC** — mark-and-sweep for orphaned blobs
6. **Backup/restore** — `VACUUM INTO` for SQLite, tar for blobs
7. **Worker script upload API** — HTTP deploy workflow
8. **Service bindings** — Worker-to-Worker fetch proxy
9. **Audit logging** — admin actions to platform.sqlite
10. **Effect service wiring** — migrate bindings.ts to use Effect layers

### Phase C: Hardened Production (6-8 weeks)

11. **Browser rendering hardening** — SSRF protection, incognito contexts
12. **OAuth hardening** — PKCE, hashed secrets, real user auth
13. **R2 streaming multipart** — don't load full object into memory
14. **Schema migrations** — versioned upgrade path for all services
15. **DO WebSocket support** — implement or document gap
16. **Effect runtime/server migration** — Fibers, Effect.gen request pipeline
17. **OpenTelemetry integration** — wire @effect/opentelemetry
18. **Load testing** — establish performance baselines
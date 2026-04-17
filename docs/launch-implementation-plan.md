# Launch Implementation Plan

**Baseline:** 20 services, 328 tests, 760 assertions, 19 test files
**Methodology:** Red/Green TDD — write failing tests first from Cloudflare SDK contracts, then implement until green
**SDK Reference:** `@cloudflare/workers-types@4.20260413.1` (installed as devDependency)

---

## Tier 1: Before First Deploy (1-2 days)

### 1.1 Persistent Worker Registry

**Problem:** Server restart loses all deployed workers, routes, and cron triggers.

**TDD Approach:**

```
RED tests (write first):
├── tests/worker-registry.test.ts
│   ├── "stores worker config on deploy"
│   ├── "reloads all workers on server restart"
│   ├── "preserves routes across restart"
│   ├── "preserves cron triggers across restart"
│   ├── "preserves DO class registrations across restart"
│   ├── "removes worker config on undeploy"
│   ├── "lists all registered workers via admin API"
│   ├── "atomic deploy: old worker removed before new one added"
│   └── "handles corrupt/missing worker script gracefully"
```

**Implementation:**
- New file: `src/services/worker-registry.ts`
- SQLite table in platform.sqlite:
  ```sql
  CREATE TABLE workers (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    script_path TEXT NOT NULL,
    bindings TEXT NOT NULL,        -- JSON
    routes TEXT DEFAULT '[]',      -- JSON array
    cron_triggers TEXT DEFAULT '[]', -- JSON array
    durable_object_classes TEXT DEFAULT '[]', -- JSON array
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );
  ```
- Modify `PlatformServer`:
  - On `deployWorker()`: persist config to SQLite before loading
  - On `start()`: query all workers from registry, deploy each
  - On `removeWorker()`: delete from registry
  - New method: `reloadWorkers()` for hot-reload
- Modify admin API:
  - `GET /__admin/workers` returns full config, not just IDs
  - `DELETE /__admin/workers/:id` undeploys and removes from registry

**Cloudflare SDK Reference:**
- `wrangler deploy` persists worker config in wrangler.toml + Cloudflare API
- Our equivalent: persist in SQLite, reload on startup

**Acceptance Criteria:**
- [ ] Deploy worker, restart server, worker still handles requests
- [ ] Cron triggers resume after restart
- [ ] DO classes re-registered after restart
- [ ] Admin API shows all persisted workers

---

### 1.2 Wire Cron Scheduler into Server

**Problem:** CronScheduler is implemented but not connected to server lifecycle.

**TDD Approach:**

```
RED tests (write first):
├── tests/cron-integration.test.ts
│   ├── "server registers cron triggers from worker config"
│   ├── "cron fires and calls worker's scheduled() handler"
│   ├── "cron triggers are cleaned up when worker is removed"
│   ├── "multiple cron expressions per worker"
│   └── "cron state persists across server restart"
```

**Implementation:**
- In `PlatformServer` constructor: create `CronScheduler`
- In `deployWorker()`: register worker's `cronTriggers` with scheduler
- In `start()`: call `scheduler.startPolling(dispatch)` where dispatch calls `runtime.dispatchScheduled()`
- In `shutdown()`: call `scheduler.close()`
- In `removeWorker()`: call `scheduler.unregisterAll(workerId)`

**Cloudflare SDK Reference:**
```typescript
// wrangler.toml
// [triggers]
// crons = ["*/5 * * * *", "0 0 * * *"]

// Worker script
export default {
  async scheduled(controller, env, ctx) {
    // controller.scheduledTime, controller.cron
  }
};
```

**Acceptance Criteria:**
- [ ] Worker with `cronTriggers: ["* * * * *"]` has scheduled() called every minute
- [ ] Removing the worker stops the cron
- [ ] Cron state survives restart (via persistent registry)

---

### 1.3 Wire New Binding Types for Isolate Mode

**Problem:** New binding types (rate_limit, secret, hyperdrive, analytics_engine) work in in-process mode but have no RPC proxy for worker thread isolation mode.

**TDD Approach:**

```
RED tests (write first):
├── tests/isolate-bindings.test.ts
│   ├── "rate_limit binding works in isolate mode"
│   ├── "secret binding works in isolate mode"
│   ├── "hyperdrive binding works in isolate mode"
│   ├── "analytics_engine binding works in isolate mode"
│   └── "cache binding works in isolate mode"
```

**Implementation:**
- In `worker-isolate/binding-proxy.ts`: add proxy classes for new binding types
- In `worker-isolate/thread-pool.ts`: add handler cases in `executeBindingCall()`
- Each new proxy follows the same pattern as existing ones: serialize args → RPC → deserialize result

**Acceptance Criteria:**
- [ ] All binding types work identically in both "none" and "isolate" modes

---

### 1.4 Update README and Documentation

**Implementation:**
- Update service count: 12 → 20
- Update test count: 249 → 328+
- Add new services to the services table
- Add cron triggers to worker config example
- Add new binding types to documentation
- Update architecture diagram with new services

---

## Tier 2: Before Team Sharing (1 week)

### 2.1 Worker Script Upload API

**Problem:** Workers are deployed by file path only. Teams need to upload scripts via HTTP.

**TDD Approach:**

```
RED tests (write first):
├── tests/worker-upload.test.ts
│   ├── "POST /__admin/workers deploys a worker from request body"
│   ├── "uploaded script is stored as immutable artifact"
│   ├── "redeploying same worker ID creates new version"
│   ├── "rollback to previous version"
│   ├── "GET /__admin/workers/:id/versions lists all versions"
│   ├── "DELETE /__admin/workers/:id removes worker and all versions"
│   ├── "rejects scripts that don't export a fetch handler"
│   ├── "rejects scripts with syntax errors"
│   └── "uploaded scripts survive server restart"
```

**Implementation:**
- Store scripts in `data/workers/{workerId}/{version}.js`
- Version tracking in SQLite:
  ```sql
  CREATE TABLE worker_versions (
    worker_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    script_hash TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch()),
    PRIMARY KEY (worker_id, version)
  );
  ```
- Admin API endpoints:
  - `POST /__admin/workers` — body: `{ name, script, bindings, routes, cronTriggers }`
  - `GET /__admin/workers` — list all workers with current version
  - `GET /__admin/workers/:id` — get worker details + version history
  - `DELETE /__admin/workers/:id` — undeploy + remove all artifacts
  - `POST /__admin/workers/:id/rollback` — body: `{ version }`

**Cloudflare SDK Reference:**
- `wrangler deploy` uploads script + config to Cloudflare API
- `wrangler rollback` restores previous deployment

---

### 2.2 Secrets Admin API

**Problem:** SecretsManager exists but has no HTTP API for management.

**TDD Approach:**

```
RED tests (write first):
├── tests/secrets-api.test.ts
│   ├── "POST /__admin/secrets sets a secret for a worker"
│   ├── "GET /__admin/secrets/:workerId lists secret names (not values)"
│   ├── "DELETE /__admin/secrets/:workerId/:name removes a secret"
│   ├── "secrets are available as env bindings after deploy"
│   ├── "updating a secret takes effect on next request"
│   ├── "admin auth required for all secret endpoints"
│   └── "secret values never appear in logs or API responses"
```

**Implementation:**
- Wire SecretsManager into PlatformServer
- Admin API endpoints:
  - `POST /__admin/secrets` — body: `{ workerId, name, value }`
  - `GET /__admin/secrets/:workerId` — returns `{ names: string[] }`
  - `DELETE /__admin/secrets/:workerId/:name`
- Modify binding creation: resolve `secret` bindings from per-worker storage (not `__global__`)
- Require `PLATFORM_ADMIN_TOKEN` for all secret endpoints

**Cloudflare SDK Reference:**
```bash
wrangler secret put API_KEY    # prompts for value
wrangler secret list           # shows names only
wrangler secret delete API_KEY
```

---

### 2.3 Schema Migrations

**Problem:** All services use `CREATE TABLE IF NOT EXISTS` with no upgrade path.

**TDD Approach:**

```
RED tests (write first):
├── tests/migrations.test.ts
│   ├── "migration runner applies pending migrations in order"
│   ├── "migration runner skips already-applied migrations"
│   ├── "migration runner records applied migrations with timestamp"
│   ├── "migration failure rolls back the failed migration"
│   ├── "getAppliedMigrations returns migration history"
│   └── "new service schema is versioned from v1"
```

**Implementation:**
- New file: `src/services/migrations.ts`
- Each service DB gets a `schema_migrations` table:
  ```sql
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER DEFAULT (unixepoch())
  );
  ```
- Migration registry: ordered list of `{ version, name, up: (db) => void }`
- Run on service initialization after `CREATE TABLE IF NOT EXISTS`
- Example migration: adding an index to an existing table

---

### 2.4 Backup/Restore

**Problem:** No way to back up platform state.

**TDD Approach:**

```
RED tests (write first):
├── tests/backup-restore.test.ts
│   ├── "backup creates a timestamped archive of all SQLite databases"
│   ├── "backup includes R2 blob directory"
│   ├── "backup excludes WAL/SHM journal files"
│   ├── "restore from backup restores all state"
│   ├── "backup via admin API returns download"
│   └── "scheduled automatic backup runs at configured interval"
```

**Implementation:**
- New file: `src/services/backup.ts`
- Backup procedure:
  1. For each SQLite DB: `VACUUM INTO '/tmp/backup/{dbname}.sqlite'`
  2. Archive R2 blob directory
  3. Create tar.gz of all backed-up files
- Admin API: `POST /__admin/backup` returns the archive
- Configurable auto-backup interval
- Restore: `POST /__admin/restore` with archive upload

---

## Tier 3: Before Production Traffic (2-3 weeks)

### 3.1 Worker Filesystem/Network Isolation

**Problem:** Worker threads can access filesystem and make arbitrary network requests.

**TDD Approach:**

```
RED tests (write first):
├── tests/worker-sandbox-security.test.ts
│   ├── "isolated worker cannot read files outside its sandbox"
│   ├── "isolated worker cannot access process.env directly"
│   ├── "isolated worker cannot require('fs')"
│   ├── "isolated worker cannot require('child_process')"
│   ├── "isolated worker fetch() is intercepted and logged"
│   └── "isolated worker global scope is restricted"
```

**Implementation:**
- Modify `worker-isolate/sandbox.ts` to intercept dangerous globals
- Override `globalThis.process` with a restricted proxy
- Override `require` to block filesystem/process modules
- Wrap `fetch()` to log outbound requests and optionally enforce allowlists
- Use Bun's `--smol` flag or V8 resource limits for memory

**Cloudflare SDK Reference:**
- Cloudflare Workers can only access the network via `fetch()` — no `fs`, `net`, `child_process`
- Our implementation approximates this by blocking those modules in the sandbox

---

### 3.2 Hyperdrive Connection Pooling

**Problem:** Hyperdrive currently just parses connection strings. Real pooling needed.

**TDD Approach:**

```
RED tests (write first — using a local SQLite or mock TCP server):
├── tests/hyperdrive-pool.test.ts
│   ├── "connection pool reuses connections"
│   ├── "pool respects max connection limit"
│   ├── "idle connections are closed after timeout"
│   ├── "pool handles connection failures gracefully"
│   └── "pool drains on shutdown"
```

**Implementation:**
- Extend HyperdriveImpl with a connection pool manager
- Use Bun's TCP API for persistent connections
- Configuration: `maxConnections`, `idleTimeout`, `connectionTimeout`
- Pool lifecycle: create on first use, drain on shutdown

---

### 3.3 CI/CD Pipeline

**Implementation:**
- `.github/workflows/ci.yml`:
  ```yaml
  name: CI
  on: [push, pull_request]
  jobs:
    test:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v4
        - uses: oven-sh/setup-bun@v2
        - run: bun install
        - run: bun test
    build:
      runs-on: ubuntu-latest
      needs: test
      steps:
        - uses: actions/checkout@v4
        - uses: docker/build-push-action@v5
          with:
            push: ${{ github.ref == 'refs/heads/main' }}
            tags: platform:latest
  ```

---

### 3.4 Prometheus Metrics Endpoint

**TDD Approach:**

```
RED tests (write first):
├── tests/metrics.test.ts
│   ├── "GET /__admin/metrics returns Prometheus text format"
│   ├── "metrics include platform_requests_total counter"
│   ├── "metrics include platform_request_duration_seconds histogram"
│   ├── "metrics include platform_queue_depth gauge"
│   ├── "metrics include platform_workers_active gauge"
│   ├── "metrics include platform_do_instances gauge"
│   ├── "metrics include platform_cache_hit_ratio gauge"
│   └── "metrics are updated on each request"
```

**Implementation:**
- New file: `src/services/metrics.ts`
- Prometheus text exposition format at `/__admin/metrics`
- Counters: requests_total, errors_total, queue_messages_total
- Histograms: request_duration_seconds, worker_cpu_time_seconds
- Gauges: active_workers, do_instances, queue_depth, cache_entries
- Collect from runtime.getStats(), queueBroker.getStats(), doCoordinator.getStats()

---

## Tier 4: Backlog

### 4.1 WebSocket Support in Durable Objects

**TDD Approach (from Cloudflare SDK):**

```
RED tests (write first):
├── tests/do-websocket.test.ts
│   ├── "DO accepts WebSocket connection via state.acceptWebSocket()"
│   ├── "DO receives messages via webSocketMessage() handler"
│   ├── "DO detects close via webSocketClose() handler"
│   ├── "state.getWebSockets() returns connected sockets"
│   ├── "state.getWebSockets(tag) filters by tag"
│   ├── "WebSocket hibernation: DO evicted but connections maintained"
│   ├── "WebSocket message wakes hibernated DO"
│   └── "Tags are preserved across hibernation"
```

**Cloudflare SDK Reference:**
```typescript
// From @cloudflare/workers-types
interface DurableObjectState {
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  getTags(ws: WebSocket): string[];
}

// Worker handler
export class MyDO {
  async fetch(request: Request) {
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {}
  async webSocketClose(ws: WebSocket, code: number, reason: string) {}
}
```

---

### 4.2 R2 Blob Garbage Collection

**TDD Approach:**

```
RED tests (write first):
├── tests/r2-gc.test.ts
│   ├── "GC identifies orphaned blobs (no metadata reference)"
│   ├── "GC does not delete blobs still referenced by objects"
│   ├── "GC does not delete blobs referenced by multipart uploads"
│   ├── "GC runs on configurable schedule"
│   ├── "GC reports number of bytes reclaimed"
│   └── "concurrent put/delete during GC is safe"
```

**Implementation:**
- Add `gc()` method to R2BucketImpl
- Walk blob directory, check each hash against `objects.blob_hash`
- Delete unreferenced blobs in batches
- Run periodically (configurable interval, default 24h)

---

### 4.3 D1 Sessions API (Sequential Consistency)

**TDD Approach (from Cloudflare SDK):**

```
RED tests (write first):
├── tests/d1-sessions.test.ts
│   ├── "withSession() returns a D1DatabaseSession"
│   ├── "session.prepare() creates statements"
│   ├── "session.batch() executes atomically"
│   ├── "session.getBookmark() returns null before first query"
│   ├── "session.getBookmark() returns bookmark after query"
│   ├── "sequential queries in same session see consistent state"
│   └── "different sessions may see different state"
```

**Cloudflare SDK Reference:**
```typescript
// From @cloudflare/workers-types
declare abstract class D1Database {
  withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint): D1DatabaseSession;
}

declare abstract class D1DatabaseSession {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  getBookmark(): D1SessionBookmark | null;
}
```

---

### 4.4 Service Bindings (Worker-to-Worker)

**TDD Approach (from Cloudflare SDK):**

```
RED tests (write first):
├── tests/service-bindings.test.ts
│   ├── "worker A can fetch worker B via service binding"
│   ├── "service binding fetch returns B's response"
│   ├── "service binding respects B's routes"
│   ├── "circular service bindings work (A→B→A)"
│   ├── "service binding works in isolate mode"
│   └── "service binding error propagates to caller"
```

**Cloudflare SDK Reference:**
```typescript
// In wrangler.toml
// [[services]]
// binding = "AUTH_SERVICE"
// service = "auth-worker"

// In worker script
const res = await env.AUTH_SERVICE.fetch(new Request("https://auth/verify"));
```

**Implementation:**
- In bindings.ts: `case "service"` creates a Fetcher proxy
- Fetcher.fetch() calls runtime.dispatchFetch() targeting the bound worker
- Zero network overhead (in-process dispatch)

---

### 4.5 HTMLRewriter

**TDD Approach:**

```
RED tests (write first):
├── tests/html-rewriter.test.ts
│   ├── "HTMLRewriter transforms elements by selector"
│   ├── "element.setInnerContent() replaces content"
│   ├── "element.setAttribute() modifies attributes"
│   ├── "element.remove() removes matched elements"
│   ├── "text handler receives text chunks"
│   ├── "comment handler receives comments"
│   ├── "document handler receives doctype and end"
│   └── "chained selectors all apply"
```

**Implementation options:**
- Use `lol-html` (Cloudflare's own streaming HTML rewriter, available as npm package)
- Or implement a subset using a SAX-style HTML parser
- Expose as `new HTMLRewriter().on(selector, handler).transform(response)`

---

## Test Organization

All new tests follow the red/green TDD pattern:

```
1. Write the test file with all assertions (RED — tests fail)
2. Implement the minimum code to make tests pass (GREEN)
3. Refactor while keeping tests green (REFACTOR)
4. Run full suite to verify no regressions
```

### Test Naming Convention

```typescript
// Pattern: "service_name > API_method > specific_behavior"
test("worker registry stores config on deploy", ...);
test("worker registry reloads all workers on restart", ...);
test("cron scheduler fires and calls scheduled handler", ...);
```

### Test Infrastructure

Each test file follows the existing pattern:
```typescript
import { describe, test, expect, beforeEach, afterEach } from "bun:test";

const TEST_DIR = "/tmp/platform-test-{service}";

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  // Create service instance
});

afterEach(() => {
  // Close service instance
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});
```

### Cloudflare SDK Compatibility Verification

For each service, the test suite includes a "Cloudflare API compatibility" describe block that tests against the exact type signatures from `@cloudflare/workers-types`:

```typescript
describe("Cloudflare API Compatibility", () => {
  test("implements KVNamespace interface", () => {
    // Verify every method exists with correct signature
    const kv: KVNamespace = createKVNamespace(dataDir, "test");
    expect(typeof kv.get).toBe("function");
    expect(typeof kv.put).toBe("function");
    expect(typeof kv.delete).toBe("function");
    expect(typeof kv.list).toBe("function");
    expect(typeof kv.getWithMetadata).toBe("function");
  });
});
```

---

## Implementation Order

| Phase | Items | Effort | Cumulative Tests |
|-------|-------|--------|-----------------|
| **Tier 1** | Registry, Cron wiring, Isolate bindings, README | 2 days | ~360 |
| **Tier 2** | Upload API, Secrets API, Migrations, Backup | 1 week | ~410 |
| **Tier 3** | Sandbox security, Hyperdrive pool, CI/CD, Metrics | 2 weeks | ~460 |
| **Tier 4** | WebSocket, R2 GC, D1 Sessions, Service bindings, HTMLRewriter | 3 weeks | ~520 |

**Total estimated: ~190 new tests across ~15 new test files**

---

## Definition of Done

Each item is considered "done" when:
1. All RED tests are written and failing
2. Implementation makes all tests GREEN
3. Full test suite passes (no regressions)
4. Code passes overseer review
5. README/docs updated if user-facing
6. Committed with descriptive commit message
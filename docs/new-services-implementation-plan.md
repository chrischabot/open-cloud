# Implementation Plan: 8 New Platform Services

**Status:** Planning → Implementation
**Baseline:** 250 tests, 12 services

---

## Service 1: Cron Triggers (Scheduled Events)

### What Cloudflare Does
Workers can register cron expressions that trigger the `scheduled()` handler at specified intervals. Configured in `wrangler.toml` as `[triggers] crons = ["*/5 * * * *"]`.

### API Surface
```typescript
// Worker script
export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    // controller.scheduledTime — epoch ms when the trigger fired
    // controller.cron — the cron expression that triggered this
    // controller.noRetry() — opt out of automatic retry on failure
  }
};

// WorkerConfig
interface WorkerConfig {
  cronTriggers?: string[]; // e.g. ["*/5 * * * *", "0 0 * * *"]
}
```

### Implementation
- **New file:** `src/services/cron-scheduler.ts`
- **Schema:** SQLite table for cron state (last_run, next_run per worker+cron)
- **Engine:** Parse cron expressions, compute next fire time, run a polling loop
- **Integration:** On fire, call `runtime.dispatchScheduled(workerId, cronExpression)`
- **Persistence:** Survive restarts by storing last_run in SQLite
- **Cron parser:** Implement a minimal 5-field cron parser (minute, hour, day-of-month, month, day-of-week) supporting `*`, `*/N`, `N`, `N-M`, `N,M`

### Files Changed
- `src/services/cron-scheduler.ts` (new, ~200 lines)
- `src/server.ts` — wire cron scheduler into startup/shutdown
- `tests/cron-scheduler.test.ts` (new)

### Effort: Small (1-2 hours)

---

## Service 2: Rate Limiting Binding

### What Cloudflare Does
A binding that provides per-key rate limiting. Workers call `env.RATE_LIMITER.limit({ key })` and get back `{ success: boolean }`.

### API Surface
```typescript
interface RateLimiter {
  limit(options: { key: string }): Promise<RateLimitResult>;
}

interface RateLimitResult {
  success: boolean; // true if under limit, false if rate limited
}

// Binding config
{ type: "rate_limit", name: "MY_LIMITER", resourceId: "api-limiter" }
```

### Configuration
```typescript
interface RateLimitConfig {
  limit: number;       // max requests per period
  period: number;      // period in seconds (e.g. 60)
}
```

### Implementation
- **New file:** `src/services/rate-limiter.ts`
- **Storage:** SQLite sliding window counter per key
- **Schema:** `rate_limit_entries (key TEXT, window_start INTEGER, count INTEGER)`
- **Algorithm:** Fixed-window counter (simple, efficient). Key + current window → increment count, check against limit
- **Cleanup:** Periodically delete old windows

### Files Changed
- `src/services/rate-limiter.ts` (new, ~120 lines)
- `src/types.ts` — add RateLimiter types
- `src/bindings.ts` — add rate_limit binding type
- `tests/rate-limiter.test.ts` (new)

### Effort: Small (1-2 hours)

---

## Service 3: Secrets Management

### What Cloudflare Does
Encrypted secrets stored per worker, accessible as `env.SECRET_NAME` (string values). Managed via `wrangler secret put SECRET_NAME`.

### API Surface
```typescript
// In worker script, secrets appear as plain string bindings:
env.API_KEY // → "sk-abc123..."

// Binding config
{ type: "secret", name: "API_KEY", resourceId: "api-key-value" }

// Admin API for managing secrets
POST /__admin/secrets { workerId, name, value }
DELETE /__admin/secrets { workerId, name }
GET /__admin/secrets/:workerId → list of secret names (not values)
```

### Implementation
- **New file:** `src/services/secrets.ts`
- **Storage:** SQLite table `secrets (worker_id TEXT, name TEXT, encrypted_value BLOB, PRIMARY KEY (worker_id, name))`
- **Encryption:** AES-256-GCM using a platform master key derived from `PLATFORM_SECRET_KEY` env var (or auto-generated and stored in platform.sqlite on first run)
- **Binding:** Secret bindings resolve to decrypted string values at worker deploy time
- **Admin API:** Add secret management endpoints to server.ts

### Files Changed
- `src/services/secrets.ts` (new, ~150 lines)
- `src/types.ts` — add secret binding type
- `src/bindings.ts` — add secret binding resolution
- `src/server.ts` — add admin endpoints
- `tests/secrets.test.ts` (new)

### Effort: Small-Medium (2-3 hours)

---

## Service 4: Cache API

### What Cloudflare Does
`caches.default` provides a Request/Response cache. Workers can `match(request)` to check cache, `put(request, response)` to store, and `delete(request)` to invalidate.

### API Surface
```typescript
interface CacheStorage {
  default: Cache;
  open(name: string): Promise<Cache>;
}

interface Cache {
  match(request: RequestInfo, options?: CacheQueryOptions): Promise<Response | undefined>;
  put(request: RequestInfo, response: Response): Promise<void>;
  delete(request: RequestInfo, options?: CacheQueryOptions): Promise<boolean>;
}

interface CacheQueryOptions {
  ignoreMethod?: boolean;
}
```

### Implementation
- **New file:** `src/services/cache.ts`
- **Storage:** SQLite table `cache_entries (cache_name TEXT, url TEXT, method TEXT, status INTEGER, headers TEXT, body BLOB, expires_at INTEGER, created_at INTEGER)`
- **Key:** Cache key is derived from URL (+ method unless ignoreMethod)
- **TTL:** Respect `Cache-Control` headers from the stored response
- **Size limit:** Configurable max cache size, LRU eviction
- **Integration:** Inject `caches` global into worker env

### Files Changed
- `src/services/cache.ts` (new, ~250 lines)
- `src/types.ts` — add Cache/CacheStorage types
- `src/runtime.ts` — inject caches into worker context
- `tests/cache.test.ts` (new)

### Effort: Medium (3-4 hours)

---

## Service 5: Hyperdrive (Database Connection Pooling)

### What Cloudflare Does
Hyperdrive is a managed connection pool for PostgreSQL. Workers access it via `env.DB.connect()` which returns a pooled TCP connection to the upstream database. It handles connection pooling, caching of query results, and regional routing.

### API Surface
```typescript
interface Hyperdrive {
  readonly connectionString: string;
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

// Binding config
{
  type: "hyperdrive",
  name: "DB",
  resourceId: "my-pg-pool",
  connectionString: "postgresql://user:pass@host:5432/db"
}
```

### Implementation
- **New file:** `src/services/hyperdrive.ts`
- **Model:** Hyperdrive in our replica is simpler than Cloudflare's — we don't need regional routing or edge caching. We provide the connection string as a binding, and optionally maintain a connection pool.
- **Connection pooling:** Use a configurable pool of persistent TCP connections to the upstream database (via a lightweight pool manager)
- **Binding:** Returns an object with `connectionString`, `host`, `port`, `user`, `password`, `database` properties parsed from the configured connection string
- **For MVP:** Just expose the parsed connection string as a binding. Workers use their own PostgreSQL client library (e.g., `pg`, `postgres`) with the provided credentials.

### Files Changed
- `src/services/hyperdrive.ts` (new, ~100 lines)
- `src/types.ts` — add Hyperdrive types
- `src/bindings.ts` — add hyperdrive binding
- `tests/hyperdrive.test.ts` (new)

### Effort: Small (1-2 hours for MVP)

---

## Service 6: Email Workers

### What Cloudflare Does
Workers can receive inbound emails via an `email()` handler. The Email Workers API provides access to the raw email message, sender/recipient addresses, and the ability to forward, reply, or reject.

### API Surface
```typescript
export default {
  async email(message: EmailMessage, env: Env, ctx: ExecutionContext) {
    // message.from — sender address
    // message.to — recipient address
    // message.headers — email headers (Headers object)
    // message.raw — ReadableStream of raw email
    // message.rawSize — size in bytes
    // message.forward(to) — forward to another address
    // message.reply(message) — send a reply
    // message.setReject(reason) — reject the email
  }
};
```

### Implementation
- **New file:** `src/services/email.ts`
- **SMTP Server:** Lightweight SMTP listener (use Bun's TCP server) that accepts inbound emails
- **Email parsing:** Parse MIME headers, extract From/To/Subject
- **Worker dispatch:** Route inbound emails to workers based on configured recipient patterns
- **Actions:** `forward()` sends via an upstream SMTP relay, `reply()` constructs and sends a reply, `setReject()` returns SMTP rejection
- **Configuration:** SMTP listen port, upstream relay for forwarding

### Files Changed
- `src/services/email.ts` (new, ~300 lines)
- `src/types.ts` — add EmailMessage types
- `src/server.ts` — wire SMTP server into startup/shutdown
- `tests/email.test.ts` (new)

### Effort: Medium-Large (4-6 hours)

---

## Service 7: Analytics Engine

### What Cloudflare Does
Workers can write custom analytics events via `env.ANALYTICS.writeDataPoint()`. Events have indexes (for grouping), doubles (numeric values), and blobs (string/binary data). Data can be queried via GraphQL.

### API Surface
```typescript
interface AnalyticsEngineDataset {
  writeDataPoint(event?: AnalyticsEngineDataPoint): void;
}

interface AnalyticsEngineDataPoint {
  indexes?: (string | null)[];   // up to 1 index for grouping
  doubles?: number[];            // up to 20 numeric values
  blobs?: (string | null)[];     // up to 20 string values
}

// Query via admin API
GET /__admin/analytics/:datasetId?index=value&since=timestamp&until=timestamp
```

### Implementation
- **New file:** `src/services/analytics-engine.ts`
- **Storage:** SQLite table `analytics_events (id INTEGER PRIMARY KEY, dataset TEXT, index1 TEXT, doubles TEXT, blobs TEXT, timestamp INTEGER)`
- **Write path:** Synchronous `writeDataPoint()` that inserts into SQLite (fire-and-forget, no await needed)
- **Query path:** Admin API endpoint with time range and index filtering
- **Retention:** Auto-delete events older than configurable retention period (default 90 days)

### Files Changed
- `src/services/analytics-engine.ts` (new, ~180 lines)
- `src/types.ts` — add AnalyticsEngine types
- `src/bindings.ts` — add analytics_engine binding
- `src/server.ts` — add query endpoint
- `tests/analytics-engine.test.ts` (new)

### Effort: Medium (2-3 hours)

---

## Service 8: Workflows (Durable Execution)

### What Cloudflare Does
Workflows provide multi-step, long-running durable execution. Each step is persisted, and if the workflow crashes, it resumes from the last completed step. Similar to Temporal/Inngest.

### API Surface
```typescript
class MyWorkflow extends WorkflowEntrypoint {
  async run(event: WorkflowEvent, step: WorkflowStep) {
    const result1 = await step.do("step-1", async () => {
      return await fetchData();
    });

    await step.sleep("wait-1-hour", "1 hour");

    const result2 = await step.do("step-2", async () => {
      return await processData(result1);
    });

    return result2;
  }
}

interface WorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
}

interface WorkflowInstance {
  id: string;
  status: "running" | "completed" | "failed" | "paused";
  pause(): Promise<void>;
  resume(): Promise<void>;
  terminate(): Promise<void>;
}
```

### Implementation
- **New file:** `src/services/workflows.ts`
- **Storage:** SQLite tables:
  - `workflow_instances (id TEXT PRIMARY KEY, workflow_name TEXT, status TEXT, input TEXT, output TEXT, error TEXT, created_at INTEGER, updated_at INTEGER)`
  - `workflow_steps (instance_id TEXT, step_name TEXT, status TEXT, result TEXT, error TEXT, started_at INTEGER, completed_at INTEGER)`
- **Execution model:** Each workflow instance is a state machine. The `run()` method is re-executed from the beginning on each resume, but `step.do()` checks if the step already completed and returns the cached result if so (replay semantics).
- **Sleep:** Implemented via the alarm scheduler — schedule a wake-up, pause the workflow, resume when alarm fires
- **Instance management:** Create, pause, resume, terminate via admin API and binding

### Files Changed
- `src/services/workflows.ts` (new, ~400 lines)
- `src/types.ts` — add Workflow types
- `src/bindings.ts` — add workflow binding
- `src/server.ts` — add workflow admin endpoints
- `tests/workflows.test.ts` (new)

### Effort: Large (6-8 hours)

---

## Implementation Order

| # | Service | Effort | Dependencies | Priority |
|---|---------|--------|-------------|----------|
| 1 | Cron Triggers | Small | runtime.dispatchScheduled (exists) | Highest |
| 2 | Rate Limiting | Small | None | Highest |
| 3 | Secrets Management | Small-Medium | platform.sqlite | High |
| 4 | Cache API | Medium | None | High |
| 5 | Hyperdrive | Small | None | High |
| 6 | Analytics Engine | Medium | None | Medium |
| 7 | Email Workers | Medium-Large | TCP server | Medium |
| 8 | Workflows | Large | Cron/Alarms | Lower |

**Total estimated effort: 20-30 hours**

---

## Type Additions Summary

New binding types to add to `BindingType`:
```typescript
type BindingType = 
  | "kv" | "r2" | "d1" | "durable_object" | "queue" 
  | "ai" | "vectorize" | "browser" | "service"
  // New:
  | "rate_limit"     // Service 2
  | "secret"         // Service 3
  | "hyperdrive"     // Service 5
  | "analytics_engine" // Service 7
  | "workflow"       // Service 8
  ;
```

Cache API and Cron Triggers don't need new binding types — they're injected as globals or configured via WorkerConfig.
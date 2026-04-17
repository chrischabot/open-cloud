# Durable Objects

Single-actor objects with per-instance SQLite storage, sequential request processing, and alarm support.

## What it is

Durable Objects are named actors: each `id` maps to exactly one instance, all requests to that instance run sequentially, and its storage is private SQLite. Cloudflare uses DOs for coordination, counters, rooms, rate limiting, anything that wants strong single-writer semantics. `open-cloud`'s implementation is faithful to that model:

- One SQLite file per instance at `{dataDir}/durable-objects/{className}/{id}.sqlite`
- Each class runs in a `DurableObjectCoordinator` that serializes `fetch` calls per instance
- Alarms survive restarts (persisted, rescheduled on coordinator start)
- Instances are evicted after inactivity (eviction loop runs every 60 s)

## How to use

Define your class:

```typescript
export class Counter {
  state: DurableObjectState;
  constructor(state: DurableObjectState) {
    this.state = state;
  }
  async fetch(req: Request) {
    const n = (await this.state.storage.get<number>("n")) ?? 0;
    await this.state.storage.put("n", n + 1);
    return Response.json({ n: n + 1 });
  }
}
```

Register and bind it:

```typescript
await server.deployWorker({
  id: "counter",
  name: "counter",
  scriptPath: "./workers/counter.ts",
  durableObjectClasses: ["Counter"],
  bindings: {
    COUNTER: { type: "durable_object", name: "COUNTER", resourceId: "Counter" },
  },
});
```

Call it from any worker:

```typescript
const id = env.COUNTER.idFromName("global");
const stub = env.COUNTER.get(id);
const response = await stub.fetch("https://do/increment");
```

## API

```typescript
interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  idFromString(hex: string): DurableObjectId;
  newUniqueId(): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

interface DurableObjectStub {
  fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;
  id: DurableObjectId;
}

interface DurableObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put<T>(key: string, value: T): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(key: string | string[]): Promise<number>;
  list<T>(options?: { prefix?: string; limit?: number; reverse?: boolean; start?: string; end?: string }): Promise<Map<string, T>>;
  transaction<T>(closure: (txn: DurableObjectStorage) => Promise<T>): Promise<T>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/durable-objects/
- **API reference** — https://developers.cloudflare.com/durable-objects/api/
- **TypeScript types** — `@cloudflare/workers-types` → `DurableObjectNamespace`, `DurableObjectStub`, `DurableObjectState`, `DurableObjectStorage`

## Our docs

### Identity

- `idFromName("room-42")` hashes a name to a stable 256-bit ID. Same name → same instance, forever.
- `newUniqueId()` generates a random ID. Stash it somewhere (KV, D1) if you want it again.
- `idFromString(hex)` round-trips an `id.toString()`.

### Request serialization

Every `stub.fetch()` is enqueued on a per-instance mailbox. The coordinator invokes the instance's `fetch` strictly one-at-a-time. If a handler is slow, subsequent calls to the same instance wait. Calls to *different* instances of the same class run in parallel.

### Storage

Storage is a transactional SQLite key-value table with `get` / `put` / `delete` / `list` plus range scans via `start`/`end`.

```typescript
await this.state.storage.transaction(async (txn) => {
  const balance = (await txn.get<number>("balance")) ?? 0;
  if (balance < 100) throw new Error("insufficient");
  await txn.put("balance", balance - 100);
});
```

If the closure throws, the entire transaction rolls back. Nested transactions are flattened into the outermost.

### Alarms

```typescript
await this.state.storage.setAlarm(Date.now() + 60_000);  // wake up in 1 minute
```

When the alarm fires, the coordinator invokes `this.alarm()` on the instance. Alarms are persisted — the coordinator scans on startup and reschedules any that should have fired while we were down (they fire immediately on startup, matching Cloudflare's behavior).

### Eviction

Instances are kept in a `Map<id, Instance>`. The eviction loop runs every 60 seconds and closes instances idle for longer than `workerIdleTimeoutMs` (default 5 minutes). Closing an instance flushes pending storage writes and closes its SQLite file. Next `fetch` reloads it.

### Differences from Cloudflare Durable Objects

- **No geographic migration** — instances live where they're created.
- **No input gate / output gate nuance** — request serialization is the whole story here.
- **Alarm granularity** — wake-up polling is 1 s, so alarms fire with ≤1 s latency.
- **No WebSocket hibernation API** — planned, not yet implemented.

### Implementation file map

| File | Role |
|------|------|
| `src/services/durable-objects.ts` | Coordinator, storage, alarm scheduler, eviction loop |
| `src/services/durable-objects/` | Effect v4 wrapper (service / live / errors) |
| `tests/durable-objects.test.ts` | 502 lines of coverage |
| `benchmarks/services/durable-objects.bench.ts` | Performance suite |

### Performance notes

- `storage.put` + `storage.get` round trip: p50 18 µs, p99 70 µs, ~50 000 ops/sec
- `transaction` with 5 ops: p50 90 µs
- `stub.fetch()` dispatch (cold instance): ~2 ms first call, ~25 µs steady-state
- Memory: ~2–8 MB per hot instance depending on stored data; evicted instances free everything

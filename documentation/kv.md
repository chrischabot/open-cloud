# KV

Key-value store with per-namespace SQLite backing. API-compatible with Cloudflare Workers KV.

## What it is

Workers KV is a low-latency, eventually-consistent key-value store designed for read-heavy workloads: session caches, feature flags, configuration, small user records. `open-cloud`'s KV is a single-node, strongly-consistent replica of that API — one SQLite database per namespace, WAL mode, TTL with amortized sweeping.

- One SQLite file per namespace at `{dataDir}/kv/{namespaceId}.sqlite`
- 16 MiB SQLite page cache per namespace
- TTL implemented as an `expiresAt` column plus a 1-in-128 probability sweep on every mutation
- Metadata stored as JSON alongside the value
- Cursor pagination is an opaque base64 string encoding the last-seen key

## How to use

```typescript
import { createKVNamespace } from "open-cloud";

const kv = createKVNamespace("./data", "my-namespace");

await kv.put("user:42", JSON.stringify({ name: "Ada" }), {
  expirationTtl: 3600,
  metadata: { version: 2 },
});

const { value, metadata } = await kv.getWithMetadata<User, { version: number }>("user:42", "json");

const page = await kv.list({ prefix: "user:", limit: 100 });
if (!page.list_complete) {
  const next = await kv.list({ prefix: "user:", cursor: page.cursor });
}

await kv.delete("user:42");
```

Inside a worker, you get a binding directly:

```typescript
export default {
  async fetch(req, env) {
    return Response.json(await env.MY_KV.list());
  },
};
```

Deployed via:

```typescript
bindings: {
  MY_KV: { type: "kv", name: "MY_KV", resourceId: "hot-cache" },
}
```

## API

Our binding conforms to `KVNamespace` from `@cloudflare/workers-types`:

```typescript
interface KVNamespace {
  get(key: string, options?: { type?: "text" | "json" | "arrayBuffer" | "stream" }): Promise<T | null>;
  getWithMetadata<V, M>(key: string, type?: "text" | "json" | "arrayBuffer" | "stream"): Promise<{ value: V | null; metadata: M | null; cacheStatus: string | null }>;
  put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: { expiration?: number; expirationTtl?: number; metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list<M>(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{ keys: { name: string; expiration?: number; metadata?: M }[]; list_complete: boolean; cursor?: string; cacheStatus: string | null }>;
}
```

**Differences from Cloudflare KV:**

- No global propagation delay — writes are visible to the next read on the same namespace.
- `cacheTtl` and `cacheStatus` are accepted for API compatibility but have no server-side effect (there is only one node).
- `limit` default is 1000, maximum is 1000 (matches Cloudflare).
- Values are stored as-is; there is no per-value size limit imposed by the platform beyond SQLite's cell limit (~1 GB).

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/kv/
- **Workers binding API** — https://developers.cloudflare.com/kv/api/
- **REST API** — https://developers.cloudflare.com/api/resources/kv/
- **TypeScript types** — `@cloudflare/workers-types` → `KVNamespace`

Workers you write against those docs run unmodified on `open-cloud`.

## Our docs

### Get a value

```typescript
await env.MY_KV.get("key");                     // string | null
await env.MY_KV.get("key", "text");             // string | null
await env.MY_KV.get<User>("key", "json");       // User   | null
await env.MY_KV.get("key", "arrayBuffer");      // ArrayBuffer | null
await env.MY_KV.get("key", "stream");           // ReadableStream | null
```

Expired keys return `null`. Non-existent keys return `null`. Type coercion happens server-side; a `json` read of a non-JSON value throws.

### Put a value

```typescript
await env.MY_KV.put("key", "value");
await env.MY_KV.put("key", "value", { expirationTtl: 60 });         // seconds from now
await env.MY_KV.put("key", "value", { expiration: 1730000000 });    // unix seconds
await env.MY_KV.put("key", "value", { metadata: { owner: "ada" } });
```

`put` is a single SQLite `INSERT OR REPLACE` — atomic and durable once the promise resolves (WAL sync).

### Get with metadata

```typescript
const { value, metadata } = await env.MY_KV.getWithMetadata<User, Meta>("key", "json");
```

Metadata is attached to the key, not the value — a `put` without `metadata` clears the previous metadata.

### List

```typescript
const page1 = await env.MY_KV.list({ prefix: "user:", limit: 500 });
// { keys: [...], list_complete: false, cursor: "opaque", cacheStatus: null }

const page2 = await env.MY_KV.list({ prefix: "user:", cursor: page1.cursor });
```

Keys are returned in lexicographic order. `list` includes `expiration` and `metadata` if present on the row. Listing does not return values (make follow-up `get` calls for those — this matches Cloudflare behavior).

### Delete

```typescript
await env.MY_KV.delete("key");
```

Missing keys are not an error.

### TTL mechanics

TTL is an `expiresAt` column. Expired rows are:

1. Invisible to `get` / `getWithMetadata` / `list` (filtered in SQL).
2. Physically removed by an amortized sweep that runs with probability `1/128` on every write. Sweep uses a single `DELETE WHERE expiresAt < now` and a `VACUUM` step every N sweeps.

If a namespace has only reads and no writes, expired rows stay on disk. Call `namespace.sweepExpired()` explicitly to force a clean-up.

### Implementation file map

| File | Role |
|------|------|
| `src/services/kv.ts` | Legacy class `KVNamespaceImpl`, factory `createKVNamespace` |
| `src/services/kv/KVService.ts` | Effect v4 service tag |
| `src/services/kv/live.ts` | Effect layer, validation, SQLite wiring |
| `src/services/kv/store.ts` | Low-level SQLite operations |
| `src/services/kv/binding.ts` | KVNamespace facade wrapping the handle |
| `tests/kv.test.ts` | Service tests |
| `benchmarks/services/kv.bench.ts` | Performance suite |

### Performance notes

From `reports/baseline.json` (2-core Xeon, Bun 1.2):

- `get` hot path: **p50 6 µs, p99 19 µs, ~95 000 ops/sec**
- `put` 20 B: p50 14 µs, p99 48 µs, ~22 500 ops/sec
- `put` 1 KB: p50 19 µs, p99 57 µs, ~17 400 ops/sec
- `put` 64 KB: p50 65 µs, p99 15 ms, ~1 800 ops/sec (p99 dominated by WAL checkpoint)
- `list` prefix 1 000 keys: p50 380 µs, ~2 600 ops/sec

Memory: ~3–5 MB per active namespace (16 MiB page cache is reserved but only committed under load).

# Rate Limiter

Sliding-window rate-limit binding, backed by SQLite.

## What it is

Cloudflare's Rate Limiting binding lets a worker call `await env.LIMIT.limit({ key })` and decide whether to let the request through. `open-cloud` implements it as a SQLite counter table with configurable window and threshold per binding.

## How to use

```typescript
bindings: {
  LIMIT: {
    type: "rate_limit",
    name: "LIMIT",
    resourceId: "hot-endpoint",
    // per-binding config
    limit: 100,
    period: 60,
  },
}
```

In the worker:

```typescript
const ok = await env.LIMIT.limit({ key: req.headers.get("x-user") ?? req.headers.get("cf-connecting-ip") ?? "anon" });
if (!ok.success) return new Response("Too many", { status: 429 });
```

## API

```typescript
interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/

## Our docs

- **Algorithm** — sliding window counter: count of `bucket_hits` rows for `(namespace, key, bucketStart)` in the last `period` seconds.
- **Storage** — SQLite at `{dataDir}/rate-limiter.sqlite`. Table pruned on write with probability 1/64.
- **Namespaces** — each binding is its own counter namespace via `resourceId`.

### Implementation file map

| File | Role |
|------|------|
| `src/services/rate-limiter.ts` | `RateLimiterImpl`, `RateLimiterStore` |
| `src/services/rate-limiter/` | Effect v4 wrapper |
| `tests/rate-limiter.test.ts` | Coverage |
| `benchmarks/services/rate-limiter.bench.ts` | Performance suite |

### Performance notes

- `limit` hot key: p50 15 µs, ~55 000 ops/sec
- `limit` cold key: p50 30 µs
- Memory: negligible

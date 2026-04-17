# Cache API

Request/Response cache with the standard Cloudflare `caches.default` surface.

## What it is

Cloudflare workers expose a `caches` global for Request-keyed Response storage. `open-cloud` provides the same API backed by SQLite with an in-memory LRU on top.

- SQLite at `{dataDir}/cache.sqlite` for durability
- In-memory LRU for hot entries
- `Cache-Control` parsed from the stored response; expired entries miss

## How to use

```typescript
export default {
  async fetch(req, env, ctx) {
    const cache = caches.default;
    const cached = await cache.match(req);
    if (cached) return cached;

    const res = await fetch("https://upstream/…");
    const copy = new Response(res.body, res);
    copy.headers.set("Cache-Control", "public, max-age=60");
    ctx.waitUntil(cache.put(req, copy.clone()));
    return copy;
  },
};
```

Named caches:

```typescript
const myCache = await caches.open("my-cache");
```

## API

```typescript
interface Cache {
  match(request: Request | string, options?: { ignoreMethod?: boolean }): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
  delete(request: Request | string, options?: { ignoreMethod?: boolean }): Promise<boolean>;
}

interface CacheStorage {
  readonly default: Cache;
  open(name: string): Promise<Cache>;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/workers/runtime-apis/cache/

## Our docs

- **Cache key** is `request.method + '\u0000' + request.url` unless `ignoreMethod` is true, in which case URL-only.
- **TTL** comes from `Cache-Control: max-age=…` or `Expires` header on the stored response. Responses without either are stored with no expiry; prune them manually or use a named cache you clear.
- **Only GET/HEAD** requests are cacheable by default. `put` of other methods throws unless `ignoreMethod` is true.

### Implementation file map

| File | Role |
|------|------|
| `src/services/cache.ts` | `CacheImpl`, `CacheStorageImpl`, LRU |
| `src/services/cache/` | Effect v4 wrapper |
| `tests/cache.test.ts` | Coverage |
| `benchmarks/services/cache.bench.ts` | Performance suite |

### Performance notes

- `match` hit (LRU): p50 12 µs, ~70 000 ops/sec
- `match` hit (SQLite fallback): p50 40 µs
- `put` small response: p50 50 µs

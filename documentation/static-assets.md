# Static Assets

Filesystem-based static file server with ETag, gzip, immutable-hash detection, and symlink hardening.

## What it is

Like Cloudflare Pages / Workers Assets, serves files from a directory with cache-friendly headers. Useful for SPAs, docs sites, or asset bundles next to your worker.

- Files read from disk per request (no in-memory cache; the OS page cache is enough)
- `ETag` is the first 8 bytes of the file's BLAKE3 hash
- `Cache-Control` defaults: `immutable` headers for hashed filenames (`app.abc123.js`), standard for others
- `realpathSync` containment — symlinks that escape the assets root are rejected

## How to use

Enable as a service:

```typescript
new PlatformServer({
  services: {
    staticAssets: {
      assetsDir: "./public",
      routePrefix: "/",
      enableGzip: true,
      immutableCacheControl: "public, max-age=31536000, immutable",
      mutableCacheControl: "public, max-age=60",
    },
  },
});
```

Any request not claimed by a worker route hits the static handler.

## API

This is not a binding — it's an HTTP handler configured via `PlatformConfig.services.staticAssets`.

## Official Cloudflare SDKs and docs

- **Cloudflare Pages docs** — https://developers.cloudflare.com/pages/
- **Workers Assets** — https://developers.cloudflare.com/workers/static-assets/

## Our docs

- **Route prefix stripping** — with `routePrefix: "/app"`, `/app/index.html` maps to `{assetsDir}/index.html`.
- **Directory index** — `/foo/` tries `foo/index.html`, then 404.
- **Conditional requests** — `If-None-Match` matches ETag → 304; `If-Modified-Since` matches mtime → 304.
- **Gzip** — `.gz` twin file served when `Accept-Encoding: gzip` is present and the twin exists. We never compress on-the-fly; you precompress in your build.
- **Symlink hardening** — every resolved path is checked via `realpathSync`; resolved paths outside `assetsDir` return 404 (no leak of "forbidden" vs "not found").

### Implementation file map

| File | Role |
|------|------|
| `src/services/static-assets.ts` | `StaticAssetServer`, ETag, range requests |
| `src/services/static-assets/` | Effect v4 wrapper |
| `tests/static-assets.test.ts` | Coverage |
| `benchmarks/services/static-assets.bench.ts` | Performance suite |

### Performance notes

- Hot file 4 KB: p50 40 µs, ~22 000 req/sec
- 304 If-None-Match: p50 20 µs, ~48 000 req/sec
- Gzipped twin 40 KB: p50 55 µs

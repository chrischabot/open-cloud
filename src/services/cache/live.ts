import { Effect, Layer } from "effect";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { createCacheStorage, type CacheImpl, type CacheQueryOptions } from "../cache.ts";
import { CacheError } from "./errors.ts";
import { type CacheHandle, CacheService } from "./CacheService.ts";

const wrapCacheImpl = (cache: CacheImpl, cacheName: string): CacheHandle => ({
  match: (request: RequestInfo, options?: CacheQueryOptions) =>
    Effect.tryPromise({
      try: () => cache.match(request, options),
      catch: (cause) => new CacheError({ message: `Cache match failed for "${cacheName}"`, cause, cacheName, operation: "match" }),
    }),
  put: (request: RequestInfo, response: Response) =>
    Effect.tryPromise({
      try: () => cache.put(request, response),
      catch: (cause) => new CacheError({ message: `Cache put failed for "${cacheName}"`, cause, cacheName, operation: "put" }),
    }),
  delete: (request: RequestInfo, options?: CacheQueryOptions) =>
    Effect.tryPromise({
      try: () => cache.delete(request, options),
      catch: (cause) => new CacheError({ message: `Cache delete failed for "${cacheName}"`, cause, cacheName, operation: "delete" }),
    }),
});

export const CacheServiceLive = Layer.effect(
  CacheService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;
    yield* paths.ensureDirs;

    const storage = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createCacheStorage(paths.dataDir),
        catch: (cause) => new CacheError({ message: "Failed to initialize cache storage", cause, operation: "initialize" }),
      }),
      (s) =>
        Effect.try({ try: () => s.close(), catch: () => new CacheError({ message: "Failed to close cache storage", operation: "close" }) })
          .pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    return {
      defaultCache: Effect.succeed(wrapCacheImpl(storage.default, "default")),
      open: (name: string) =>
        Effect.gen(function* () {
          const cache = yield* Effect.tryPromise({
            try: () => storage.open(name),
            catch: (cause) => new CacheError({ message: `Failed to open cache "${name}"`, cause, cacheName: name, operation: "open" }),
          });
          return wrapCacheImpl(cache, name);
        }),
    };
  }),
);
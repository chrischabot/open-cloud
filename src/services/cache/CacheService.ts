import { Context, Effect } from "effect";
import type { CacheQueryOptions } from "../cache.ts";
import type { CacheServiceError } from "./errors.ts";

export interface CacheHandle {
  match(request: RequestInfo, options?: CacheQueryOptions): Effect.Effect<Response | undefined, CacheServiceError>;
  put(request: RequestInfo, response: Response): Effect.Effect<void, CacheServiceError>;
  delete(request: RequestInfo, options?: CacheQueryOptions): Effect.Effect<boolean, CacheServiceError>;
}

export class CacheService extends Context.Service<
  CacheService,
  {
    readonly defaultCache: Effect.Effect<CacheHandle, CacheServiceError>;
    readonly open: (name: string) => Effect.Effect<CacheHandle, CacheServiceError>;
  }
>()("@platform/services/Cache") {}
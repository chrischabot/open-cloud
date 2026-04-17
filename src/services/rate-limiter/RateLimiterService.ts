import { Context, Effect } from "effect";
import type {
  RateLimitConfig,
  RateLimitOptions,
  RateLimitResult,
} from "../rate-limiter.ts";
import type { RateLimiterServiceError } from "./errors.ts";

export interface RateLimiterHandle {
  readonly limiterId: string;
  readonly config: RateLimitConfig;
  limit(options: RateLimitOptions): Effect.Effect<RateLimitResult, RateLimiterServiceError>;
}

export class RateLimiterService extends Context.Service<
  RateLimiterService,
  {
    readonly create: (
      id: string,
      config: RateLimitConfig,
    ) => Effect.Effect<RateLimiterHandle, RateLimiterServiceError>;
  }
>()("@platform/services/RateLimiter") {}
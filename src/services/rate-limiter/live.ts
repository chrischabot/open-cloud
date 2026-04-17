import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import type { RateLimitConfig } from "../rate-limiter.ts";
import { createRateLimiterStore } from "../rate-limiter.ts";
import {
  RateLimiterError,
  RateLimiterValidationError,
  type RateLimiterServiceError,
} from "./errors.ts";
import { type RateLimiterHandle, RateLimiterService } from "./RateLimiterService.ts";

const validateLimiterId = (limiterId: string) =>
  Effect.try({
    try: () => decodeResourceIdSync(limiterId),
    catch: (cause) =>
      new RateLimiterValidationError({
        message: `Invalid rate limiter ID "${limiterId}"`,
        cause,
        limiterId,
        operation: "validateLimiterId",
      }),
  });

const validateConfig = (
  limiterId: string,
  config: RateLimitConfig,
): Effect.Effect<RateLimitConfig, RateLimiterServiceError> =>
  Effect.gen(function* () {
    if (!Number.isInteger(config.limit) || config.limit < 1) {
      return yield* Effect.fail(
        new RateLimiterValidationError({
          message: `Invalid rate limiter limit for "${limiterId}"`,
          cause: new Error("Limit must be a positive integer"),
          limiterId,
          operation: "validateConfig",
        }),
      );
    }

    if (!Number.isInteger(config.period) || config.period < 1) {
      return yield* Effect.fail(
        new RateLimiterValidationError({
          message: `Invalid rate limiter period for "${limiterId}"`,
          cause: new Error("Period must be a positive integer"),
          limiterId,
          operation: "validateConfig",
        }),
      );
    }

    return config;
  });

const validateLimitKey = (limiterId: string, key: string) =>
  Effect.try({
    try: () => {
      if (key.trim().length === 0) {
        throw new Error("Rate limit key must not be empty");
      }
      return key;
    },
    catch: (cause) =>
      new RateLimiterValidationError({
        message: `Invalid rate limit key for "${limiterId}"`,
        cause,
        limiterId,
        operation: "limit",
      }),
  });

const sameConfig = (left: RateLimitConfig, right: RateLimitConfig) =>
  left.limit === right.limit && left.period === right.period;

export const RateLimiterServiceLive = Layer.effect(
  RateLimiterService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;

    yield* paths.ensureDirs;

    const store = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createRateLimiterStore(paths.dataDir),
        catch: (cause) =>
          new RateLimiterError({
            message: "Failed to initialize rate limiter store",
            cause,
            operation: "initialize",
          }),
      }),
      (store) =>
        Effect.try({
          try: () => store.close(),
          catch: (cause) =>
            new RateLimiterError({
              message: "Failed to close rate limiter store",
              cause,
              operation: "close",
            }),
        }).pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    const limiters = new Map<string, { config: RateLimitConfig; handle: RateLimiterHandle }>();

    const create = (
      id: string,
      config: RateLimitConfig,
    ): Effect.Effect<RateLimiterHandle, RateLimiterServiceError> =>
      Effect.gen(function* () {
        const safeLimiterId = yield* validateLimiterId(id);
        const safeConfig = yield* validateConfig(safeLimiterId, config);

        const existing = limiters.get(safeLimiterId);
        if (existing) {
          if (!sameConfig(existing.config, safeConfig)) {
            return yield* Effect.fail(
              new RateLimiterError({
                message: `Rate limiter "${safeLimiterId}" already exists with a different configuration`,
                cause: new Error("Limiter configuration mismatch"),
                limiterId: safeLimiterId,
                operation: "create",
              }),
            );
          }

          return existing.handle;
        }

        const limiter = yield* Effect.try({
          try: () => store.createLimiter(safeLimiterId, safeConfig),
          catch: (cause) =>
            new RateLimiterError({
              message: `Failed to create rate limiter "${safeLimiterId}"`,
              cause,
              limiterId: safeLimiterId,
              operation: "create",
            }),
        });

        const handle: RateLimiterHandle = {
          limiterId: safeLimiterId,
          config: safeConfig,

          limit: (options) =>
            Effect.gen(function* () {
              yield* validateLimitKey(safeLimiterId, options.key);

              return yield* Effect.tryPromise({
                try: () => limiter.limit(options),
                catch: (cause) =>
                  new RateLimiterError({
                    message: `Failed to apply rate limit for "${safeLimiterId}"`,
                    cause,
                    limiterId: safeLimiterId,
                    operation: "limit",
                  }),
              });
            }),
        };

        limiters.set(safeLimiterId, {
          config: safeConfig,
          handle,
        });

        return handle;
      });

    return { create };
  }),
);
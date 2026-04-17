import * as path from "node:path";
import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { R2BucketImpl } from "../r2.ts";
import { R2Service } from "./R2Service.ts";
import { R2StorageError, R2ValidationError, type R2Error } from "./errors.ts";
import type { R2Handle } from "./handle.ts";
import { createR2Store } from "./store.ts";

const validateBucketName = (bucketName: string) =>
  Effect.try({
    try: () => decodeResourceIdSync(bucketName),
    catch: (cause) =>
      new R2ValidationError({
        message: `Invalid R2 bucket name "${bucketName}"`,
        cause,
        bucketName,
        operation: "validateBucketName",
      }),
  });

export const R2ServiceLive = Layer.effect(
  R2Service,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;

    yield* paths.ensureDirs;

    const buckets = yield* Effect.acquireRelease(
      Effect.succeed(new Map<string, R2Handle>()),
      (openBuckets) =>
        Effect.forEach(
          Array.from(openBuckets.values()),
          (handle) =>
            handle.close().pipe(
              Effect.catchAll(() => Effect.succeed(undefined)),
            ),
        ).pipe(Effect.map(() => undefined)),
    );

    const open = (bucketName: string): Effect.Effect<R2Handle, R2Error> =>
      Effect.gen(function* () {
        const safeBucketName = yield* validateBucketName(bucketName);
        const existing = buckets.get(safeBucketName);

        if (existing) {
          return existing;
        }

        const bucketDir = path.join(paths.serviceDir("r2"), safeBucketName);
        const bucket = yield* Effect.try({
          try: () => new R2BucketImpl(bucketDir),
          catch: (cause) =>
            new R2StorageError({
              message: `Failed to open R2 bucket "${safeBucketName}"`,
              cause,
              bucketName: safeBucketName,
              operation: "open",
            }),
        });

        const handle = createR2Store(bucket, {
          bucketName: safeBucketName,
          onClose: () => {
            buckets.delete(safeBucketName);
          },
        });

        buckets.set(safeBucketName, handle);
        return handle;
      });

    return { open };
  }),
);
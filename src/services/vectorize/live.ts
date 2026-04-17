import * as path from "node:path";
import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import type { VectorizeIndexConfig, VectorizeVector } from "../../types.ts";
import { VectorizeIndexImpl } from "../vectorize.ts";
import {
  VectorizeDimensionError,
  VectorizeError,
  type VectorizeServiceError,
} from "./errors.ts";
import { type VectorizeHandle, VectorizeService } from "./VectorizeService.ts";

const validateIndexName = (indexName: string) =>
  Effect.try({
    try: () => decodeResourceIdSync(indexName),
    catch: (cause) =>
      new VectorizeError({
        message: `Invalid vector index name "${indexName}"`,
        cause,
        indexName,
        operation: "validateIndexName",
      }),
  });

const validateConfig = (
  indexName: string,
  config: VectorizeIndexConfig,
): Effect.Effect<VectorizeIndexConfig, VectorizeServiceError> =>
  Effect.gen(function* () {
    if (!Number.isInteger(config.dimensions) || config.dimensions < 1) {
      return yield* Effect.fail(
        new VectorizeDimensionError({
          message: `Invalid vector dimensions for index "${indexName}"`,
          cause: new Error("Dimensions must be a positive integer"),
          indexName,
          dimensions: config.dimensions,
          operation: "validateConfig",
        }),
      );
    }

    if (!["cosine", "euclidean", "dot-product"].includes(config.metric)) {
      return yield* Effect.fail(
        new VectorizeError({
          message: `Invalid vector metric for index "${indexName}"`,
          cause: new Error(`Unsupported metric "${String(config.metric)}"`),
          indexName,
          dimensions: config.dimensions,
          operation: "validateConfig",
        }),
      );
    }

    return config;
  });

const validateVectorLength = (
  indexName: string,
  expected: number,
  actual: number,
  operation: string,
  vectorId?: string,
): Effect.Effect<void, VectorizeServiceError> =>
  actual === expected
    ? Effect.succeed(undefined)
    : Effect.fail(
        new VectorizeDimensionError({
          message: `Vector dimension mismatch for index "${indexName}"`,
          cause: new Error(
            vectorId
              ? `Expected ${expected}, got ${actual} for vector "${vectorId}"`
              : `Expected ${expected}, got ${actual}`,
          ),
          indexName,
          dimensions: expected,
          operation,
        }),
      );

const validateVectors = (
  indexName: string,
  expected: number,
  vectors: VectorizeVector[],
  operation: string,
): Effect.Effect<void, VectorizeServiceError> =>
  Effect.forEach(
    vectors,
    (vector) =>
      validateVectorLength(
        indexName,
        expected,
        vector.values.length,
        operation,
        vector.id,
      ),
  ).pipe(Effect.map(() => undefined));

const toVectorizeError = (
  indexName: string,
  operation: string,
  cause: unknown,
  dimensions?: number,
): VectorizeServiceError => {
  if (cause instanceof VectorizeError || cause instanceof VectorizeDimensionError) {
    return cause;
  }

  const message = cause instanceof Error ? cause.message : String(cause);

  if (message.toLowerCase().includes("dimension")) {
    return new VectorizeDimensionError({
      message,
      cause,
      indexName,
      dimensions,
      operation,
    });
  }

  return new VectorizeError({
    message: message || `Vectorize operation "${operation}" failed`,
    cause,
    indexName,
    dimensions,
    operation,
  });
};

const sameConfig = (left: VectorizeIndexConfig, right: VectorizeIndexConfig) =>
  left.dimensions === right.dimensions && left.metric === right.metric;

const createHandle = (
  index: VectorizeIndexImpl,
  indexName: string,
  config: VectorizeIndexConfig,
  onClose?: () => void,
): VectorizeHandle => {
  let closed = false;

  return {
    indexName,
    config,

    describe: () =>
      Effect.tryPromise({
        try: () => index.describe(),
        catch: (cause) => toVectorizeError(indexName, "describe", cause, config.dimensions),
      }),

    query: (vector, options) =>
      Effect.gen(function* () {
        yield* validateVectorLength(
          indexName,
          config.dimensions,
          vector.length,
          "query",
        );

        return yield* Effect.tryPromise({
          try: () => index.query(vector, options),
          catch: (cause) => toVectorizeError(indexName, "query", cause, config.dimensions),
        });
      }),

    insert: (vectors) =>
      Effect.gen(function* () {
        yield* validateVectors(indexName, config.dimensions, vectors, "insert");

        return yield* Effect.tryPromise({
          try: () => index.insert(vectors),
          catch: (cause) => toVectorizeError(indexName, "insert", cause, config.dimensions),
        });
      }),

    upsert: (vectors) =>
      Effect.gen(function* () {
        yield* validateVectors(indexName, config.dimensions, vectors, "upsert");

        return yield* Effect.tryPromise({
          try: () => index.upsert(vectors),
          catch: (cause) => toVectorizeError(indexName, "upsert", cause, config.dimensions),
        });
      }),

    deleteByIds: (ids) =>
      Effect.tryPromise({
        try: () => index.deleteByIds(ids),
        catch: (cause) => toVectorizeError(indexName, "deleteByIds", cause, config.dimensions),
      }),

    getByIds: (ids) =>
      Effect.tryPromise({
        try: () => index.getByIds(ids),
        catch: (cause) => toVectorizeError(indexName, "getByIds", cause, config.dimensions),
      }),

    close: () =>
      Effect.gen(function* () {
        if (closed) {
          return;
        }

        // Mark as closed immediately to prevent double-close attempts,
        // even if subsequent cleanup steps throw.
        closed = true;

        yield* Effect.try({
          try: () => {
            index.close();
          },
          catch: (cause) => toVectorizeError(indexName, "close", cause, config.dimensions),
        });

        // Best-effort cache eviction — failures here do not affect
        // the closed state since the underlying resource is already released.
        try {
          onClose?.();
        } catch {
          // Swallow cleanup callback errors.
        }
      }),
  };
};

export const VectorizeServiceLive = Layer.effect(
  VectorizeService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;

    yield* paths.ensureDirs;

    const indexes = yield* Effect.acquireRelease(
      Effect.succeed(new Map<string, { handle: VectorizeHandle; config: VectorizeIndexConfig }>()),
      (openIndexes) =>
        Effect.forEach(
          Array.from(openIndexes.values()),
          (entry) =>
            entry.handle.close().pipe(
              Effect.catchAll(() => Effect.succeed(undefined)),
            ),
        ).pipe(Effect.map(() => undefined)),
    );

    const open = (
      indexName: string,
      config: VectorizeIndexConfig,
    ): Effect.Effect<VectorizeHandle, VectorizeServiceError> =>
      Effect.gen(function* () {
        const safeIndexName = yield* validateIndexName(indexName);
        const safeConfig = yield* validateConfig(safeIndexName, config);

        const existing = indexes.get(safeIndexName);
        if (existing) {
          if (!sameConfig(existing.config, safeConfig)) {
            return yield* Effect.fail(
              new VectorizeError({
                message: `Vector index "${safeIndexName}" is already open with a different configuration`,
                cause: new Error("Index configuration mismatch"),
                indexName: safeIndexName,
                dimensions: safeConfig.dimensions,
                operation: "open",
              }),
            );
          }

          return existing.handle;
        }

        const dbPath = path.join(paths.serviceDir("vectorize"), `${safeIndexName}.sqlite`);
        const index = yield* Effect.try({
          try: () => new VectorizeIndexImpl(dbPath, safeIndexName, safeConfig),
          catch: (cause) =>
            new VectorizeError({
              message: `Failed to open vector index "${safeIndexName}"`,
              cause,
              indexName: safeIndexName,
              dimensions: safeConfig.dimensions,
              operation: "open",
            }),
        });

        const handle = createHandle(index, safeIndexName, safeConfig, () => {
          indexes.delete(safeIndexName);
        });

        indexes.set(safeIndexName, {
          handle,
          config: safeConfig,
        });

        return handle;
      });

    return { open };
  }),
);
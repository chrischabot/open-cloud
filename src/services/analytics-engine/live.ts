import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { createAnalyticsEngineStore } from "../analytics-engine.ts";
import {
  AnalyticsError,
  AnalyticsValidationError,
  type AnalyticsEngineServiceError,
} from "./errors.ts";
import {
  type AnalyticsDatasetHandle,
  AnalyticsEngineService,
} from "./AnalyticsEngineService.ts";

const validateDatasetName = (datasetName: string) =>
  Effect.try({
    try: () => decodeResourceIdSync(datasetName),
    catch: (cause) =>
      new AnalyticsValidationError({
        message: `Invalid analytics dataset name "${datasetName}"`,
        cause,
        datasetName,
        operation: "validateDatasetName",
      }),
  });

export const AnalyticsEngineServiceLive = Layer.effect(
  AnalyticsEngineService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;

    yield* paths.ensureDirs;

    const store = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createAnalyticsEngineStore(paths.dataDir),
        catch: (cause) =>
          new AnalyticsError({
            message: "Failed to initialize analytics engine store",
            cause,
            operation: "initialize",
          }),
      }),
      (store) =>
        Effect.try({
          try: () => store.close(),
          catch: (cause) =>
            new AnalyticsError({
              message: "Failed to close analytics engine store",
              cause,
              operation: "close",
            }),
        }).pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    const datasets = new Map<string, AnalyticsDatasetHandle>();

    const dataset = (
      name: string,
    ): Effect.Effect<AnalyticsDatasetHandle, AnalyticsEngineServiceError> =>
      Effect.gen(function* () {
        const safeDatasetName = yield* validateDatasetName(name);
        const existing = datasets.get(safeDatasetName);

        if (existing) {
          return existing;
        }

        const rawDataset = yield* Effect.try({
          try: () => store.createDataset(safeDatasetName),
          catch: (cause) =>
            new AnalyticsError({
              message: `Failed to open analytics dataset "${safeDatasetName}"`,
              cause,
              datasetName: safeDatasetName,
              operation: "dataset",
            }),
        });

        const handle: AnalyticsDatasetHandle = {
          datasetName: safeDatasetName,
          writeDataPoint: (event) =>
            Effect.try({
              try: () => {
                rawDataset.writeDataPoint(event);
              },
              catch: (cause) =>
                new AnalyticsError({
                  message: `Failed to write analytics event for dataset "${safeDatasetName}"`,
                  cause,
                  datasetName: safeDatasetName,
                  operation: "writeDataPoint",
                }),
            }),
        };

        datasets.set(safeDatasetName, handle);
        return handle;
      });

    return { dataset };
  }),
);
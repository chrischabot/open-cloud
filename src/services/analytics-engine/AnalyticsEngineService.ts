import { Context, Effect } from "effect";
import type { AnalyticsEngineDataPoint } from "../../types.ts";
import type { AnalyticsEngineServiceError } from "./errors.ts";

export interface AnalyticsDatasetHandle {
  readonly datasetName: string;
  writeDataPoint(event?: AnalyticsEngineDataPoint): Effect.Effect<void, AnalyticsEngineServiceError>;
}

export class AnalyticsEngineService extends Context.Service<
  AnalyticsEngineService,
  {
    readonly dataset: (
      name: string,
    ) => Effect.Effect<AnalyticsDatasetHandle, AnalyticsEngineServiceError>;
  }
>()("@platform/services/AnalyticsEngine") {}
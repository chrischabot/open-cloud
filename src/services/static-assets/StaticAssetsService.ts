import { Context, Effect } from "effect";
import type { StaticAssetsServiceError } from "./errors.ts";

export class StaticAssetsService extends Context.Service<
  StaticAssetsService,
  {
    readonly serve: (request: Request) => Effect.Effect<Response | null, StaticAssetsServiceError>;
    readonly deploy: (sourceDir: string, options?: { preCompress?: boolean }) => Effect.Effect<{ fileCount: number }, StaticAssetsServiceError>;
  }
>()("@platform/services/StaticAssets") {}
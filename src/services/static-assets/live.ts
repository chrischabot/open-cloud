import { Effect, Layer } from "effect";
import { PlatformConfigService } from "../../core/config/PlatformConfigService.ts";
import { createStaticAssetServer } from "../static-assets.ts";
import { StaticAssetsError } from "./errors.ts";
import { StaticAssetsService } from "./StaticAssetsService.ts";

export const StaticAssetsServiceLive = Layer.effect(
  StaticAssetsService,
  Effect.gen(function* () {
    const configService = yield* PlatformConfigService;
    const config = yield* configService.get;

    const assetsConfig = config.services?.staticAssets;
    if (!assetsConfig) {
      return {
        serve: () => Effect.succeed(null),
        deploy: () => Effect.succeed({ fileCount: 0 }),
      };
    }

    const server = yield* Effect.try({
      try: () => createStaticAssetServer(assetsConfig),
      catch: (cause) =>
        new StaticAssetsError({ message: "Failed to initialize static asset server", cause, operation: "initialize" }),
    });

    return {
      serve: (request: Request) =>
        Effect.tryPromise({
          try: () => server.serve(request),
          catch: (cause) => new StaticAssetsError({ message: "Failed to serve static asset", cause, operation: "serve" }),
        }),
      deploy: (sourceDir: string, options?: { preCompress?: boolean }) =>
        Effect.tryPromise({
          try: () => server.deploy(sourceDir, options),
          catch: (cause) => new StaticAssetsError({ message: "Failed to deploy static assets", cause, operation: "deploy" }),
        }),
    };
  }),
);
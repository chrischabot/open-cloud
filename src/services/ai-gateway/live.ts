import { Effect, Layer } from "effect";
import { PlatformConfigService } from "../../core/config/PlatformConfigService.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { createAIGateway } from "../ai-gateway.ts";
import { AIGatewayError } from "./errors.ts";
import { AIGatewayService } from "./AIGatewayService.ts";

export const AIGatewayServiceLive = Layer.effect(
  AIGatewayService,
  Effect.gen(function* () {
    const configService = yield* PlatformConfigService;
    const config = yield* configService.get;
    const paths = yield* PlatformPaths;
    yield* paths.ensureDirs;

    const aiGatewayConfig = config.services?.aiGateway;
    const providers = aiGatewayConfig?.providers ?? config.ai.providers;

    const gateway = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          createAIGateway(paths.dataDir, {
            providers,
            caching: {
              enabled: aiGatewayConfig?.caching?.enabled ?? true,
              ttlSeconds: aiGatewayConfig?.caching?.ttlSeconds ?? 60,
              maxCacheSize: aiGatewayConfig?.caching?.maxCacheSize ?? 1000,
            },
            rateLimit: { requestsPerMinute: aiGatewayConfig?.rateLimit?.requestsPerMinute ?? 60 },
            logging: { enabled: aiGatewayConfig?.logging?.enabled ?? true },
            fallback: {
              enabled: aiGatewayConfig?.fallback?.enabled ?? true,
              providerOrder: aiGatewayConfig?.fallback?.providerOrder ?? Object.keys(providers),
            },
          }),
        catch: (cause) =>
          new AIGatewayError({ message: "Failed to initialize AI Gateway", cause, operation: "initialize" }),
      }),
      (gw) =>
        Effect.try({ try: () => gw.close(), catch: () => new AIGatewayError({ message: "Failed to close AI Gateway", operation: "close" }) })
          .pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    return {
      proxy: (request: Request) =>
        Effect.tryPromise({
          try: () => gateway.proxy(request),
          catch: (cause) => new AIGatewayError({ message: "AI Gateway proxy request failed", cause, operation: "proxy" }),
        }),
      stats: Effect.try({ try: () => gateway.getStats(), catch: () => ({}) }),
      clearCache: Effect.sync(() => gateway.clearCache()),
    };
  }),
);
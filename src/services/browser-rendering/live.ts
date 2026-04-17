import { Effect, Layer } from "effect";
import { PlatformConfigService } from "../../core/config/PlatformConfigService.ts";
import { createBrowserRenderingServer } from "../browser-rendering.ts";
import { BrowserRenderingError } from "./errors.ts";
import { BrowserRenderingService } from "./BrowserRenderingService.ts";

export const BrowserRenderingServiceLive = Layer.effect(
  BrowserRenderingService,
  Effect.gen(function* () {
    const configService = yield* PlatformConfigService;
    const config = yield* configService.get;

    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createBrowserRenderingServer(config.browser),
        catch: (cause) =>
          new BrowserRenderingError({ message: "Failed to initialize browser rendering", cause, operation: "initialize" }),
      }),
      (srv) =>
        Effect.tryPromise({
          try: () => srv.shutdown(),
          catch: () => new BrowserRenderingError({ message: "Failed to shutdown browser rendering", operation: "shutdown" }),
        }).pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    return {
      handleRequest: (request: Request) =>
        Effect.tryPromise({
          try: () => server.handleRequest(request),
          catch: (cause) => new BrowserRenderingError({ message: "Browser rendering request failed", cause, operation: "handleRequest" }),
        }),
    };
  }),
);
import { Context, Effect } from "effect";
import type { BrowserRenderingServiceError } from "./errors.ts";

export class BrowserRenderingService extends Context.Service<
  BrowserRenderingService,
  {
    readonly handleRequest: (request: Request) => Effect.Effect<Response, BrowserRenderingServiceError>;
  }
>()("@platform/services/BrowserRendering") {}
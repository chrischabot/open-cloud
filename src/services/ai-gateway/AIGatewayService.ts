import { Context, Effect } from "effect";
import type { AIGatewayServiceError } from "./errors.ts";

export class AIGatewayService extends Context.Service<
  AIGatewayService,
  {
    readonly proxy: (request: Request) => Effect.Effect<Response, AIGatewayServiceError>;
    readonly stats: Effect.Effect<Record<string, unknown>, never>;
    readonly clearCache: Effect.Effect<void, never>;
  }
>()("@platform/services/AIGateway") {}
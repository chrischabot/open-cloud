import { Context, Effect } from "effect";
import type { AiOptions } from "../../types.ts";
import type { WorkersAIError } from "./errors.ts";

export class WorkersAIService extends Context.Service<
  WorkersAIService,
  {
    readonly run: (
      model: string,
      inputs: Record<string, unknown>,
      options?: AiOptions,
    ) => Effect.Effect<unknown, WorkersAIError>;
  }
>()("@platform/services/WorkersAI") {}
import { Effect, Layer } from "effect";
import { PlatformConfigService } from "../../core/config/PlatformConfigService.ts";
import type { AiOptions } from "../../types.ts";
import { WorkersAiImpl } from "../ai.ts";
import { AIProviderError, AIRequestError, type WorkersAIError } from "./errors.ts";
import { WorkersAIService } from "./WorkersAIService.ts";

const toWorkersAIError = (
  model: string,
  operation: string,
  cause: unknown,
): WorkersAIError => {
  if (cause instanceof AIProviderError || cause instanceof AIRequestError) {
    return cause;
  }

  const message = cause instanceof Error ? cause.message : String(cause);

  if (
    message.includes("No provider found") ||
    message.includes("provider error") ||
    message.includes("embedding error")
  ) {
    return new AIProviderError({
      message,
      cause,
      model,
      operation,
    });
  }

  return new AIRequestError({
    message: message || `Workers AI request failed for model "${model}"`,
    cause,
    model,
    operation,
  });
};

export const WorkersAIServiceLive = Layer.effect(
  WorkersAIService,
  Effect.gen(function* () {
    const configService = yield* PlatformConfigService;
    const config = yield* configService.get;

    const ai = yield* Effect.try({
      try: () => new WorkersAiImpl(config.ai.defaultProvider, config.ai.providers),
      catch: (cause) =>
        new AIProviderError({
          message: "Failed to initialize Workers AI providers",
          cause,
          operation: "initialize",
        }),
    });

    const run = (
      model: string,
      inputs: Record<string, unknown>,
      options?: AiOptions,
    ): Effect.Effect<unknown, WorkersAIError> =>
      Effect.gen(function* () {
        if (model.trim().length === 0) {
          return yield* Effect.fail(
            new AIRequestError({
              message: "Model name must not be empty",
              cause: new Error("Model name must not be empty"),
              model,
              operation: "run",
            }),
          );
        }

        return yield* Effect.tryPromise({
          try: () => ai.run(model, inputs, options),
          catch: (cause) => toWorkersAIError(model, "run", cause),
        });
      });

    return { run };
  }),
);
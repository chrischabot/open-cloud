import { Schema } from "effect";

const AIErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  model: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class AIProviderError extends Schema.TaggedErrorClass("AIProviderError")(
  AIErrorFields,
) {}

export class AIRequestError extends Schema.TaggedErrorClass("AIRequestError")(
  AIErrorFields,
) {}

export type WorkersAIError =
  | AIProviderError
  | AIRequestError;
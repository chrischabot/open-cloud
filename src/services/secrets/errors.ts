import { Schema } from "effect";

const SecretsErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  workerId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class SecretsError extends Schema.TaggedErrorClass("SecretsError")(
  SecretsErrorFields,
) {}

export class SecretsValidationError extends Schema.TaggedErrorClass("SecretsValidationError")(
  SecretsErrorFields,
) {}

export type SecretsServiceError =
  | SecretsError
  | SecretsValidationError;
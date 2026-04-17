import { Schema } from "effect";

const StaticAssetsErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  path: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class StaticAssetsError extends Schema.TaggedErrorClass("StaticAssetsError")(
  StaticAssetsErrorFields,
) {}

export type StaticAssetsServiceError = StaticAssetsError;
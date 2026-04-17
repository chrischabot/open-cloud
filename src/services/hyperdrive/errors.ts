import { Schema } from "effect";

const HyperdriveErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  connectionString: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class HyperdriveError extends Schema.TaggedErrorClass("HyperdriveError")(
  HyperdriveErrorFields,
) {}

export class HyperdriveValidationError extends Schema.TaggedErrorClass("HyperdriveValidationError")(
  HyperdriveErrorFields,
) {}

export type HyperdriveServiceError =
  | HyperdriveError
  | HyperdriveValidationError;
import { Schema } from "effect";

const DOErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  className: Schema.optional(Schema.String),
  objectId: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class DurableObjectError extends Schema.TaggedErrorClass("DurableObjectError")(
  DOErrorFields,
) {}

export class DurableObjectValidationError extends Schema.TaggedErrorClass("DurableObjectValidationError")(
  DOErrorFields,
) {}

export type DurableObjectsServiceError =
  | DurableObjectError
  | DurableObjectValidationError;
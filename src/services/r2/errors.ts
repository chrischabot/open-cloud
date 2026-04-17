import { Schema } from "effect";

const R2ErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  bucketName: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  uploadId: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class R2StorageError extends Schema.TaggedErrorClass("R2StorageError")(
  R2ErrorFields,
) {}

export class R2ValidationError extends Schema.TaggedErrorClass("R2ValidationError")(
  R2ErrorFields,
) {}

export type R2Error =
  | R2StorageError
  | R2ValidationError;
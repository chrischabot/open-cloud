import { Schema } from "effect";

const KVErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  namespaceId: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class KVStorageError extends Schema.TaggedErrorClass("KVStorageError")(
  KVErrorFields,
) {}

export class KVSerializationError extends Schema.TaggedErrorClass("KVSerializationError")(
  KVErrorFields,
) {}

export class KVValidationError extends Schema.TaggedErrorClass("KVValidationError")(
  KVErrorFields,
) {}

export type KVError =
  | KVStorageError
  | KVSerializationError
  | KVValidationError;
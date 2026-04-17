import { Schema } from "effect";

const CacheErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  cacheName: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class CacheError extends Schema.TaggedErrorClass("CacheError")(
  CacheErrorFields,
) {}

export type CacheServiceError = CacheError;
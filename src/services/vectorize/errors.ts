import { Schema } from "effect";

const VectorizeErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  indexName: Schema.optional(Schema.String),
  dimensions: Schema.optional(Schema.Number),
  operation: Schema.optional(Schema.String),
} as const;

export class VectorizeError extends Schema.TaggedErrorClass("VectorizeError")(
  VectorizeErrorFields,
) {}

export class VectorizeDimensionError extends Schema.TaggedErrorClass("VectorizeDimensionError")(
  VectorizeErrorFields,
) {}

export type VectorizeServiceError =
  | VectorizeError
  | VectorizeDimensionError;
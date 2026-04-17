import { Schema } from "effect";

const BrowserErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  url: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class BrowserRenderingError extends Schema.TaggedErrorClass("BrowserRenderingError")(
  BrowserErrorFields,
) {}

export type BrowserRenderingServiceError = BrowserRenderingError;
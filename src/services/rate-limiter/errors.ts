import { Schema } from "effect";

const RateLimiterErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  limiterId: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class RateLimiterError extends Schema.TaggedErrorClass("RateLimiterError")(
  RateLimiterErrorFields,
) {}

export class RateLimiterValidationError extends Schema.TaggedErrorClass("RateLimiterValidationError")(
  RateLimiterErrorFields,
) {}

export type RateLimiterServiceError =
  | RateLimiterError
  | RateLimiterValidationError;
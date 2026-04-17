import { Schema } from "effect";

const OAuthErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  clientId: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class OAuthError extends Schema.TaggedErrorClass("OAuthError")(
  OAuthErrorFields,
) {}

export type OAuthServiceError = OAuthError;
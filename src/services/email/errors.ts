import { Schema } from "effect";

const EmailErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  from: Schema.optional(Schema.String),
  to: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class EmailError extends Schema.TaggedErrorClass("EmailError")(
  EmailErrorFields,
) {}

export type EmailServiceError = EmailError;
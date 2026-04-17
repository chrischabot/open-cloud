import { Schema } from "effect";

const D1ErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  databaseId: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class D1OpenError extends Schema.TaggedErrorClass("D1OpenError")(
  D1ErrorFields,
) {}

export class D1SqlError extends Schema.TaggedErrorClass("D1SqlError")(
  D1ErrorFields,
) {}

export class D1BindError extends Schema.TaggedErrorClass("D1BindError")(
  D1ErrorFields,
) {}

export class D1DumpError extends Schema.TaggedErrorClass("D1DumpError")(
  D1ErrorFields,
) {}

export type D1Error =
  | D1OpenError
  | D1SqlError
  | D1BindError
  | D1DumpError;
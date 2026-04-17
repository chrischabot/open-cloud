import { Schema } from "effect";

const McpErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  toolName: Schema.optional(Schema.String),
  resourceUri: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class McpError extends Schema.TaggedErrorClass("McpError")(
  McpErrorFields,
) {}

export type McpServiceError = McpError;
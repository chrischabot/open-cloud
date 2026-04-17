import { Schema } from "effect";

const GatewayErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class AIGatewayError extends Schema.TaggedErrorClass("AIGatewayError")(
  GatewayErrorFields,
) {}

export class AIGatewayValidationError extends Schema.TaggedErrorClass("AIGatewayValidationError")(
  GatewayErrorFields,
) {}

export type AIGatewayServiceError = AIGatewayError | AIGatewayValidationError;
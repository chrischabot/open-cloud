import { Schema } from "effect";

const AnalyticsErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  datasetName: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class AnalyticsError extends Schema.TaggedErrorClass("AnalyticsError")(
  AnalyticsErrorFields,
) {}

export class AnalyticsValidationError extends Schema.TaggedErrorClass("AnalyticsValidationError")(
  AnalyticsErrorFields,
) {}

export type AnalyticsEngineServiceError =
  | AnalyticsError
  | AnalyticsValidationError;
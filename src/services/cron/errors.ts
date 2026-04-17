import { Schema } from "effect";

const CronErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  workerId: Schema.optional(Schema.String),
  cron: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class CronError extends Schema.TaggedErrorClass("CronError")(
  CronErrorFields,
) {}

export type CronServiceError = CronError;
import { Schema } from "effect";

const QueueErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  queueName: Schema.optional(Schema.String),
  messageId: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class QueueError extends Schema.TaggedErrorClass("QueueError")(
  QueueErrorFields,
) {}

export class QueueDeliveryError extends Schema.TaggedErrorClass("QueueDeliveryError")(
  QueueErrorFields,
) {}

export type QueuesError =
  | QueueError
  | QueueDeliveryError;
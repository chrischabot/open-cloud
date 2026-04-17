import { Schema } from "effect";

const WorkflowErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  workflowName: Schema.optional(Schema.String),
  instanceId: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String),
} as const;

export class WorkflowError extends Schema.TaggedErrorClass("WorkflowError")(
  WorkflowErrorFields,
) {}

export type WorkflowServiceError = WorkflowError;
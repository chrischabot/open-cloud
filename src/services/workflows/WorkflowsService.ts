import { Context, Effect } from "effect";
import type { WorkflowEvent, WorkflowStep, WorkflowInstanceInfo } from "../workflows.ts";
import type { WorkflowServiceError } from "./errors.ts";

export class WorkflowsService extends Context.Service<
  WorkflowsService,
  {
    readonly registerWorkflow: (
      name: string,
      handler: (event: WorkflowEvent, step: WorkflowStep) => Promise<unknown>,
    ) => Effect.Effect<void, WorkflowServiceError>;
    readonly create: (workflowName: string, input?: unknown) => Effect.Effect<string, WorkflowServiceError>;
    readonly getInstance: (id: string) => Effect.Effect<WorkflowInstanceInfo | null, WorkflowServiceError>;
    readonly terminate: (id: string) => Effect.Effect<void, WorkflowServiceError>;
    readonly listInstances: (workflowName?: string, status?: string) => Effect.Effect<WorkflowInstanceInfo[], WorkflowServiceError>;
  }
>()("@platform/services/Workflows") {}
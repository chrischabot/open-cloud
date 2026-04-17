import { Effect, Layer } from "effect";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { createWorkflowEngine, type WorkflowEvent, type WorkflowStep, type WorkflowStatus } from "../workflows.ts";
import { WorkflowError } from "./errors.ts";
import { WorkflowsService } from "./WorkflowsService.ts";

export const WorkflowsServiceLive = Layer.effect(
  WorkflowsService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;
    yield* paths.ensureDirs;

    const engine = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createWorkflowEngine(paths.dataDir),
        catch: (cause) => new WorkflowError({ message: "Failed to initialize workflow engine", cause, operation: "initialize" }),
      }),
      (eng) =>
        Effect.try({ try: () => eng.close(), catch: () => new WorkflowError({ message: "Failed to close workflow engine", operation: "close" }) })
          .pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    return {
      registerWorkflow: (name: string, handler: (event: WorkflowEvent, step: WorkflowStep) => Promise<unknown>) =>
        Effect.try({
          try: () => engine.registerWorkflow(name, handler),
          catch: (cause) => new WorkflowError({ message: `Failed to register workflow "${name}"`, cause, workflowName: name, operation: "registerWorkflow" }),
        }),
      create: (workflowName: string, input?: unknown) =>
        Effect.tryPromise({
          try: () => engine.create(workflowName, input),
          catch: (cause) => new WorkflowError({ message: `Failed to create workflow "${workflowName}"`, cause, workflowName, operation: "create" }),
        }),
      getInstance: (id: string) =>
        Effect.try({
          try: () => engine.getInstance(id),
          catch: (cause) => new WorkflowError({ message: `Failed to get workflow instance "${id}"`, cause, instanceId: id, operation: "getInstance" }),
        }),
      terminate: (id: string) =>
        Effect.tryPromise({
          try: () => engine.terminate(id),
          catch: (cause) => new WorkflowError({ message: `Failed to terminate workflow "${id}"`, cause, instanceId: id, operation: "terminate" }),
        }),
      listInstances: (workflowName?: string, status?: string) =>
        Effect.try({
          try: () => engine.listInstances(workflowName, status as WorkflowStatus | undefined),
          catch: (cause) => new WorkflowError({ message: "Failed to list workflow instances", cause, workflowName, operation: "listInstances" }),
        }),
    };
  }),
);
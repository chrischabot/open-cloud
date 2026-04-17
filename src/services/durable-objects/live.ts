import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { DurableObjectCoordinator } from "../durable-objects.ts";
import { DurableObjectError, DurableObjectValidationError } from "./errors.ts";
import { DurableObjectsService } from "./DurableObjectsService.ts";

const validateClassName = (className: string) =>
  Effect.try({
    try: () => decodeResourceIdSync(className),
    catch: (cause) =>
      new DurableObjectValidationError({
        message: `Invalid Durable Object class name "${className}"`,
        cause,
        className,
        operation: "validateClassName",
      }),
  });

export const DurableObjectsServiceLive = Layer.effect(
  DurableObjectsService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;
    yield* paths.ensureDirs;

    const coordinator = yield* Effect.acquireRelease(
      Effect.try({
        try: () => new DurableObjectCoordinator(paths.serviceDir("durable-objects")),
        catch: (cause) =>
          new DurableObjectError({
            message: "Failed to initialize Durable Object coordinator",
            cause,
            operation: "initialize",
          }),
      }),
      (coord) =>
        Effect.try({
          try: () => coord.shutdown(),
          catch: () => new DurableObjectError({ message: "Failed to shutdown DO coordinator", operation: "shutdown" }),
        }).pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    const registerClass = (className: string, ctor: new (...args: any[]) => any) =>
      Effect.gen(function* () {
        const safeName = yield* validateClassName(className);
        yield* Effect.try({
          try: () => coordinator.registerClass(safeName, ctor),
          catch: (cause) =>
            new DurableObjectError({ message: `Failed to register DO class "${safeName}"`, cause, className: safeName, operation: "registerClass" }),
        });
      });

    const createNamespace = (className: string, env: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        const safeName = yield* validateClassName(className);
        return yield* Effect.try({
          try: () => coordinator.createNamespace(safeName, env),
          catch: (cause) =>
            new DurableObjectError({ message: `Failed to create DO namespace "${safeName}"`, cause, className: safeName, operation: "createNamespace" }),
        });
      });

    const stats = Effect.try({
      try: () => coordinator.getStats(),
      catch: () => ({ instances: 0, busyInstances: 0, restoredAlarms: 0, closing: false }),
    });

    return { registerClass, createNamespace, stats };
  }),
);
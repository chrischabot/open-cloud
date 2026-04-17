import { Effect, Layer } from "effect";
import { PlatformConfigService } from "../../core/config/PlatformConfigService.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { createCronScheduler } from "../cron-scheduler.ts";
import { CronError } from "./errors.ts";
import { type CronDispatchFn, CronService } from "./CronService.ts";

export const CronServiceLive = Layer.effect(
  CronService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;
    const configService = yield* PlatformConfigService;
    const config = yield* configService.get;
    yield* paths.ensureDirs;

    const pollIntervalMs = config.cron?.pollIntervalMs ?? 1000;

    const scheduler = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createCronScheduler(paths.dataDir, pollIntervalMs),
        catch: (cause) => new CronError({ message: "Failed to initialize cron scheduler", cause, operation: "initialize" }),
      }),
      (sched) =>
        Effect.try({ try: () => sched.close(), catch: () => new CronError({ message: "Failed to close cron scheduler", operation: "close" }) })
          .pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    return {
      register: (workerId: string, cronExpression: string) =>
        Effect.try({
          try: () => scheduler.register(workerId, cronExpression),
          catch: (cause) => new CronError({ message: `Failed to register cron "${cronExpression}" for worker "${workerId}"`, cause, workerId, cron: cronExpression, operation: "register" }),
        }),
      unregister: (workerId: string, cronExpression: string) =>
        Effect.try({
          try: () => scheduler.unregister(workerId, cronExpression),
          catch: (cause) => new CronError({ message: `Failed to unregister cron "${cronExpression}"`, cause, workerId, cron: cronExpression, operation: "unregister" }),
        }),
      unregisterAll: (workerId: string) =>
        Effect.try({
          try: () => scheduler.unregisterAll(workerId),
          catch: (cause) => new CronError({ message: `Failed to unregister all crons for "${workerId}"`, cause, workerId, operation: "unregisterAll" }),
        }),
      startPolling: (dispatch: CronDispatchFn) =>
        Effect.try({
          try: () => scheduler.startPolling(dispatch),
          catch: (cause) => new CronError({ message: "Failed to start cron polling", cause, operation: "startPolling" }),
        }),
      stopPolling: Effect.sync(() => scheduler.stopPolling()),
    };
  }),
);
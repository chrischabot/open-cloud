import { Context, Effect } from "effect";
import type { CronServiceError } from "./errors.ts";

export type CronDispatchFn = (workerId: string, cron: string) => Promise<void>;

export class CronService extends Context.Service<
  CronService,
  {
    readonly register: (workerId: string, cronExpression: string) => Effect.Effect<void, CronServiceError>;
    readonly unregister: (workerId: string, cronExpression: string) => Effect.Effect<void, CronServiceError>;
    readonly unregisterAll: (workerId: string) => Effect.Effect<void, CronServiceError>;
    readonly startPolling: (dispatch: CronDispatchFn) => Effect.Effect<void, CronServiceError>;
    readonly stopPolling: Effect.Effect<void, never>;
  }
>()("@platform/services/Cron") {}
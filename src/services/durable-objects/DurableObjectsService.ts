import { Context, Effect } from "effect";
import type { DurableObjectNamespace } from "../../types.ts";
import type { DurableObjectsServiceError } from "./errors.ts";

export interface DurableObjectStats {
  instances: number;
  busyInstances: number;
  restoredAlarms: number;
  closing: boolean;
}

export class DurableObjectsService extends Context.Service<
  DurableObjectsService,
  {
    readonly registerClass: (
      className: string,
      ctor: new (...args: any[]) => any,
    ) => Effect.Effect<void, DurableObjectsServiceError>;
    readonly createNamespace: (
      className: string,
      env?: Record<string, unknown>,
    ) => Effect.Effect<DurableObjectNamespace, DurableObjectsServiceError>;
    readonly stats: Effect.Effect<DurableObjectStats, never>;
  }
>()("@platform/services/DurableObjects") {}
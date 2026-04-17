import { Context, Effect } from "effect";
import type { SecretsServiceError } from "./errors.ts";

export class SecretsService extends Context.Service<
  SecretsService,
  {
    readonly get: (
      workerId: string,
      name: string,
    ) => Effect.Effect<string | null, SecretsServiceError>;
    readonly put: (
      workerId: string,
      name: string,
      value: string,
    ) => Effect.Effect<void, SecretsServiceError>;
    readonly delete: (
      workerId: string,
      name: string,
    ) => Effect.Effect<boolean, SecretsServiceError>;
    readonly list: (workerId: string) => Effect.Effect<string[], SecretsServiceError>;
  }
>()("@platform/services/Secrets") {}
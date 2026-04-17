import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { createSecretsManager } from "../secrets.ts";
import {
  SecretsError,
  SecretsValidationError,
  type SecretsServiceError,
} from "./errors.ts";
import { SecretsService } from "./SecretsService.ts";

const validateWorkerId = (workerId: string) =>
  Effect.try({
    try: () => decodeResourceIdSync(workerId),
    catch: (cause) =>
      new SecretsValidationError({
        message: `Invalid worker ID "${workerId}"`,
        cause,
        workerId,
        operation: "validateWorkerId",
      }),
  });

const validateSecretName = (workerId: string, name: string) =>
  Effect.try({
    try: () => decodeResourceIdSync(name),
    catch: (cause) =>
      new SecretsValidationError({
        message: `Invalid secret name "${name}" for worker "${workerId}"`,
        cause,
        workerId,
        name,
        operation: "validateSecretName",
      }),
  });

export const SecretsServiceLive = Layer.effect(
  SecretsService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;

    yield* paths.ensureDirs;

    const manager = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createSecretsManager(paths.dataDir),
        catch: (cause) =>
          new SecretsError({
            message: "Failed to initialize secrets manager",
            cause,
            operation: "initialize",
          }),
      }),
      (manager) =>
        Effect.try({
          try: () => manager.close(),
          catch: (cause) =>
            new SecretsError({
              message: "Failed to close secrets manager",
              cause,
              operation: "close",
            }),
        }).pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    const get = (
      workerId: string,
      name: string,
    ): Effect.Effect<string | null, SecretsServiceError> =>
      Effect.gen(function* () {
        const safeWorkerId = yield* validateWorkerId(workerId);
        const safeName = yield* validateSecretName(safeWorkerId, name);

        return yield* Effect.try({
          try: () => manager.getSecret(safeWorkerId, safeName),
          catch: (cause) =>
            new SecretsError({
              message: `Failed to read secret "${safeName}" for worker "${safeWorkerId}"`,
              cause,
              workerId: safeWorkerId,
              name: safeName,
              operation: "get",
            }),
        });
      });

    const put = (
      workerId: string,
      name: string,
      value: string,
    ): Effect.Effect<void, SecretsServiceError> =>
      Effect.gen(function* () {
        const safeWorkerId = yield* validateWorkerId(workerId);
        const safeName = yield* validateSecretName(safeWorkerId, name);

        return yield* Effect.try({
          try: () => {
            manager.setSecret(safeWorkerId, safeName, value);
          },
          catch: (cause) =>
            new SecretsError({
              message: `Failed to write secret "${safeName}" for worker "${safeWorkerId}"`,
              cause,
              workerId: safeWorkerId,
              name: safeName,
              operation: "put",
            }),
        });
      });

    const remove = (
      workerId: string,
      name: string,
    ): Effect.Effect<boolean, SecretsServiceError> =>
      Effect.gen(function* () {
        const safeWorkerId = yield* validateWorkerId(workerId);
        const safeName = yield* validateSecretName(safeWorkerId, name);

        return yield* Effect.try({
          try: () => manager.deleteSecret(safeWorkerId, safeName),
          catch: (cause) =>
            new SecretsError({
              message: `Failed to delete secret "${safeName}" for worker "${safeWorkerId}"`,
              cause,
              workerId: safeWorkerId,
              name: safeName,
              operation: "delete",
            }),
        });
      });

    const list = (workerId: string): Effect.Effect<string[], SecretsServiceError> =>
      Effect.gen(function* () {
        const safeWorkerId = yield* validateWorkerId(workerId);

        return yield* Effect.try({
          try: () => manager.listSecrets(safeWorkerId),
          catch: (cause) =>
            new SecretsError({
              message: `Failed to list secrets for worker "${safeWorkerId}"`,
              cause,
              workerId: safeWorkerId,
              operation: "list",
            }),
        });
      });

    return {
      get,
      put,
      delete: remove,
      list,
    };
  }),
);
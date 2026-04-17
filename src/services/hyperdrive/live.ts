import { Effect, Layer } from "effect";
import type { Hyperdrive } from "../../types.ts";
import { HyperdriveImpl } from "../hyperdrive.ts";
import {
  HyperdriveError,
  HyperdriveValidationError,
  type HyperdriveServiceError,
} from "./errors.ts";
import { HyperdriveService } from "./HyperdriveService.ts";

const validateConnectionString = (
  connectionString: string,
): Effect.Effect<string, HyperdriveServiceError> =>
  Effect.try({
    try: () => {
      if (connectionString.trim().length === 0) {
        throw new Error("Connection string must not be empty");
      }

      const url = new URL(connectionString);
      if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
        throw new Error(`Unsupported connection protocol "${url.protocol}"`);
      }

      return connectionString;
    },
    catch: (cause) =>
      new HyperdriveValidationError({
        message: "Invalid Hyperdrive connection string",
        cause,
        connectionString,
        operation: "validateConnectionString",
      }),
  });

export const HyperdriveServiceLive = Layer.succeed(HyperdriveService, {
  create: (connectionString: string): Effect.Effect<Hyperdrive, HyperdriveServiceError> =>
    Effect.gen(function* () {
      const safeConnectionString = yield* validateConnectionString(connectionString);

      return yield* Effect.try({
        try: () => new HyperdriveImpl(safeConnectionString),
        catch: (cause) =>
          new HyperdriveError({
            message: "Failed to create Hyperdrive connection",
            cause,
            connectionString: safeConnectionString,
            operation: "create",
          }),
      });
    }),
});
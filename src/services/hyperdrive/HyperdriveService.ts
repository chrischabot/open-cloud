import { Context, Effect } from "effect";
import type { Hyperdrive } from "../../types.ts";
import type { HyperdriveServiceError } from "./errors.ts";

export class HyperdriveService extends Context.Service<
  HyperdriveService,
  {
    readonly create: (
      connectionString: string,
    ) => Effect.Effect<Hyperdrive, HyperdriveServiceError>;
  }
>()("@platform/services/Hyperdrive") {}
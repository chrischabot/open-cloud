import { Context, Effect } from "effect";
import type { D1Error } from "./errors.ts";
import type { D1Handle } from "./handle.ts";

export class D1Service extends Context.Service<
  D1Service,
  {
    readonly open: (databaseId: string) => Effect.Effect<D1Handle, D1Error>;
  }
>()("@platform/services/D1") {}
import { Context, Effect } from "effect";
import type { R2Error } from "./errors.ts";
import type { R2Handle } from "./handle.ts";

export class R2Service extends Context.Service<
  R2Service,
  {
    readonly open: (bucketName: string) => Effect.Effect<R2Handle, R2Error>;
  }
>()("@platform/services/R2") {}
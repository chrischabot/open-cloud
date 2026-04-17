import { Context, Effect } from "effect";
import type { KVError } from "./errors.ts";
import type { KVHandle } from "./handle.ts";

export class KVService extends Context.Service<
  KVService,
  {
    readonly open: (namespaceId: string) => Effect.Effect<KVHandle, KVError>;
  }
>()("@platform/services/KV") {}
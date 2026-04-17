import { Context, Effect } from "effect";
import type {
  VectorizeIndexConfig,
  VectorizeIndexDetails,
  VectorizeMatches,
  VectorizeQueryOptions,
  VectorizeVector,
  VectorizeVectorMutation,
} from "../../types.ts";
import type { VectorizeServiceError } from "./errors.ts";

export interface VectorizeHandle {
  readonly indexName: string;
  readonly config: VectorizeIndexConfig;
  describe(): Effect.Effect<VectorizeIndexDetails, VectorizeServiceError>;
  query(
    vector: number[] | Float32Array,
    options?: VectorizeQueryOptions,
  ): Effect.Effect<VectorizeMatches, VectorizeServiceError>;
  insert(vectors: VectorizeVector[]): Effect.Effect<VectorizeVectorMutation, VectorizeServiceError>;
  upsert(vectors: VectorizeVector[]): Effect.Effect<VectorizeVectorMutation, VectorizeServiceError>;
  deleteByIds(ids: string[]): Effect.Effect<VectorizeVectorMutation, VectorizeServiceError>;
  getByIds(ids: string[]): Effect.Effect<VectorizeVector[], VectorizeServiceError>;
  close(): Effect.Effect<void, VectorizeServiceError>;
}

export class VectorizeService extends Context.Service<
  VectorizeService,
  {
    readonly open: (
      indexName: string,
      config: VectorizeIndexConfig,
    ) => Effect.Effect<VectorizeHandle, VectorizeServiceError>;
  }
>()("@platform/services/Vectorize") {}
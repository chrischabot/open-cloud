import { Effect } from "effect";
import type {
  KVNamespace,
  KVNamespaceGetWithMetadataResult,
  KVNamespaceListOptions,
  KVNamespaceListResult,
  KVNamespacePutOptions,
} from "../../types.ts";
import type { KVError } from "./errors.ts";

export type KVValueType = "text" | "json" | "arrayBuffer" | "stream";
export type KVValueInput =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | ReadableStream;

export interface KVHandleOperations {
  readonly getText: (key: string) => Effect.Effect<string | null, KVError>;
  readonly getJson: <ExpectedValue = unknown>(
    key: string,
  ) => Effect.Effect<ExpectedValue | null, KVError>;
  readonly getArrayBuffer: (
    key: string,
  ) => Effect.Effect<ArrayBuffer | null, KVError>;
  readonly getStream: (
    key: string,
  ) => Effect.Effect<ReadableStream | null, KVError>;
  readonly getWithMetadata: <Value = string, Metadata = unknown>(
    key: string,
    type?: KVValueType,
  ) => Effect.Effect<KVNamespaceGetWithMetadataResult<Value, Metadata>, KVError>;
  readonly put: (
    key: string,
    value: KVValueInput,
    options?: KVNamespacePutOptions,
  ) => Effect.Effect<void, KVError>;
  readonly delete: (key: string) => Effect.Effect<void, KVError>;
  readonly list: <Metadata = unknown>(
    options?: KVNamespaceListOptions,
  ) => Effect.Effect<KVNamespaceListResult<Metadata>, KVError>;
  readonly close: () => Effect.Effect<void, KVError>;
}

export interface KVHandle extends KVHandleOperations {
  readonly asBinding: KVNamespace;
}
import { Effect } from "effect";
import type {
  KVNamespace,
  KVNamespaceGetOptions,
  KVNamespaceGetWithMetadataResult,
  KVNamespaceListOptions,
  KVNamespaceListResult,
  KVNamespacePutOptions,
} from "../../types.ts";
import type { KVHandleOperations } from "./handle.ts";

const resolveRequestedType = (
  typeOrOptions?: string | Partial<KVNamespaceGetOptions<string>>,
): string =>
  typeof typeOrOptions === "string"
    ? typeOrOptions
    : typeOrOptions?.type ?? "text";

export class KVNamespaceBinding implements KVNamespace {
  constructor(private readonly handle: KVHandleOperations) {}

  get(
    key: string,
    options?: Partial<KVNamespaceGetOptions<undefined>>,
  ): Promise<string | null>;
  get(key: string, type: "text"): Promise<string | null>;
  get<ExpectedValue = unknown>(
    key: string,
    type: "json",
  ): Promise<ExpectedValue | null>;
  get(key: string, type: "arrayBuffer"): Promise<ArrayBuffer | null>;
  get(key: string, type: "stream"): Promise<ReadableStream | null>;
  get(
    key: string,
    typeOrOptions?: string | Partial<KVNamespaceGetOptions<string>>,
  ): Promise<string | ArrayBuffer | ReadableStream | null | unknown> {
    const type = resolveRequestedType(typeOrOptions);

    switch (type) {
      case "json":
        return Effect.runPromise(this.handle.getJson(key));
      case "arrayBuffer":
        return Effect.runPromise(this.handle.getArrayBuffer(key));
      case "stream":
        return Effect.runPromise(this.handle.getStream(key));
      case "text":
      default:
        return Effect.runPromise(this.handle.getText(key));
    }
  }

  list<Metadata = unknown>(
    options?: KVNamespaceListOptions,
  ): Promise<KVNamespaceListResult<Metadata>> {
    return Effect.runPromise(this.handle.list<Metadata>(options));
  }

  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: KVNamespacePutOptions,
  ): Promise<void> {
    return Effect.runPromise(this.handle.put(key, value, options));
  }

  getWithMetadata<Metadata = unknown>(
    key: string,
    options?: Partial<KVNamespaceGetOptions<undefined>>,
  ): Promise<KVNamespaceGetWithMetadataResult<string, Metadata>>;
  getWithMetadata<Metadata = unknown>(
    key: string,
    type: "text",
  ): Promise<KVNamespaceGetWithMetadataResult<string, Metadata>>;
  getWithMetadata<ExpectedValue = unknown, Metadata = unknown>(
    key: string,
    type: "json",
  ): Promise<KVNamespaceGetWithMetadataResult<ExpectedValue, Metadata>>;
  getWithMetadata<Metadata = unknown>(
    key: string,
    type: "arrayBuffer",
  ): Promise<KVNamespaceGetWithMetadataResult<ArrayBuffer, Metadata>>;
  getWithMetadata<Metadata = unknown>(
    key: string,
    type: "stream",
  ): Promise<KVNamespaceGetWithMetadataResult<ReadableStream, Metadata>>;
  getWithMetadata(
    key: string,
    typeOrOptions?: string | Partial<KVNamespaceGetOptions<string>>,
  ): Promise<KVNamespaceGetWithMetadataResult<unknown, unknown>> {
    const type = resolveRequestedType(typeOrOptions);

    switch (type) {
      case "json":
        return Effect.runPromise(this.handle.getWithMetadata(key, "json"));
      case "arrayBuffer":
        return Effect.runPromise(
          this.handle.getWithMetadata(key, "arrayBuffer"),
        );
      case "stream":
        return Effect.runPromise(this.handle.getWithMetadata(key, "stream"));
      case "text":
      default:
        return Effect.runPromise(this.handle.getWithMetadata(key, "text"));
    }
  }

  delete(key: string): Promise<void> {
    return Effect.runPromise(this.handle.delete(key));
  }
}

export function createKVNamespaceBinding(
  handle: KVHandleOperations,
): KVNamespace {
  return new KVNamespaceBinding(handle);
}
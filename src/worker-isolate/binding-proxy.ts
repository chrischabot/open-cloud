import type {
  BindingConfig,
  DurableObjectId,
  DurableObjectNamespace,
  DurableObjectStub,
  R2Checksums,
  R2HTTPMetadata,
  R2Object,
  R2ObjectBody,
  R2Objects,
} from "../types.ts";
import {
  serializeRpcValue,
  toArrayBuffer,
  type SerializedD1Statement,
  type SerializedDurableObjectId,
  type SerializedR2Object,
  type SerializedR2ObjectBody,
} from "./rpc.ts";

export type SendRpc = (binding: string, method: string, args: unknown[]) => Promise<unknown>;

async function serializeArgs(args: unknown[]): Promise<unknown[]> {
  return Promise.all(args.map((arg) => serializeRpcValue(arg)));
}

function cloneArrayBuffer(buffer: ArrayBuffer): ArrayBuffer {
  return buffer.slice(0);
}

function createR2Checksums(descriptor: SerializedR2Object): R2Checksums {
  const md5 = descriptor.checksums.md5 ? cloneArrayBuffer(descriptor.checksums.md5) : undefined;
  const sha1 = descriptor.checksums.sha1 ? cloneArrayBuffer(descriptor.checksums.sha1) : undefined;
  const sha256 = descriptor.checksums.sha256 ? cloneArrayBuffer(descriptor.checksums.sha256) : undefined;

  return {
    md5,
    sha1,
    sha256,
    toJSON() {
      return { ...descriptor.checksums.json };
    },
  };
}

function applyR2HttpMetadata(headers: Headers, metadata?: R2HTTPMetadata): void {
  if (!metadata) {
    return;
  }

  if (metadata.contentType) {
    headers.set("content-type", metadata.contentType);
  }

  if (metadata.contentLanguage) {
    headers.set("content-language", metadata.contentLanguage);
  }

  if (metadata.contentDisposition) {
    headers.set("content-disposition", metadata.contentDisposition);
  }

  if (metadata.contentEncoding) {
    headers.set("content-encoding", metadata.contentEncoding);
  }

  if (metadata.cacheControl) {
    headers.set("cache-control", metadata.cacheControl);
  }

  if (metadata.cacheExpiry) {
    const cacheExpiry = metadata.cacheExpiry instanceof Date
      ? metadata.cacheExpiry
      : new Date(metadata.cacheExpiry);

    if (!Number.isNaN(cacheExpiry.valueOf())) {
      headers.set("expires", cacheExpiry.toUTCString());
    }
  }
}

function createR2Object(descriptor: SerializedR2Object): R2Object {
  const httpMetadata = descriptor.httpMetadata ? { ...descriptor.httpMetadata } : undefined;
  const customMetadata = descriptor.customMetadata ? { ...descriptor.customMetadata } : undefined;

  return {
    key: descriptor.key,
    version: descriptor.version,
    size: descriptor.size,
    etag: descriptor.etag,
    httpEtag: descriptor.httpEtag,
    checksums: createR2Checksums(descriptor),
    uploaded: descriptor.uploaded instanceof Date ? descriptor.uploaded : new Date(descriptor.uploaded),
    httpMetadata,
    customMetadata,
    range: descriptor.range ? structuredClone(descriptor.range) : undefined,
    storageClass: descriptor.storageClass,
    writeHttpMetadata(headers: Headers): void {
      applyR2HttpMetadata(headers, httpMetadata);
    },
  };
}

function createR2ObjectBody(descriptor: SerializedR2ObjectBody): R2ObjectBody {
  const base = createR2Object(descriptor);
  const bytes = descriptor.body ? new Uint8Array(descriptor.body) : new Uint8Array();
  const textDecoder = new TextDecoder();
  let bodyConsumed = false;

  const consume = (): Uint8Array => {
    if (bodyConsumed) {
      throw new TypeError("Body has already been used");
    }

    bodyConsumed = true;
    return new Uint8Array(bytes);
  };

  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (bodyConsumed) {
        controller.close();
        return;
      }

      bodyConsumed = true;

      if (bytes.byteLength > 0) {
        controller.enqueue(new Uint8Array(bytes));
      }

      controller.close();
    },
  });

  return {
    ...base,
    body,
    get bodyUsed() {
      return bodyConsumed;
    },
    async arrayBuffer(): Promise<ArrayBuffer> {
      return toArrayBuffer(consume());
    },
    async text(): Promise<string> {
      return textDecoder.decode(consume());
    },
    async json<T>(): Promise<T> {
      return JSON.parse(textDecoder.decode(consume())) as T;
    },
    async blob(): Promise<Blob> {
      return new Blob([consume()]);
    },
  };
}

class RpcBoundProxy {
  constructor(
    protected readonly binding: string,
    protected readonly sendRpc: SendRpc,
  ) {}

  protected async call(method: string, args: unknown[]): Promise<unknown> {
    return this.sendRpc(this.binding, method, await serializeArgs(args));
  }
}

class KVNamespaceProxy extends RpcBoundProxy {
  async get(key: string, optionsOrType?: unknown): Promise<unknown> {
    return this.call("get", [key, optionsOrType]);
  }

  async list(options?: unknown): Promise<unknown> {
    return this.call("list", [options]);
  }

  async put(key: string, value: unknown, options?: unknown): Promise<void> {
    await this.call("put", [key, value, options]);
  }

  async getWithMetadata(key: string, optionsOrType?: unknown): Promise<unknown> {
    return this.call("getWithMetadata", [key, optionsOrType]);
  }

  async delete(key: string): Promise<void> {
    await this.call("delete", [key]);
  }
}

class D1PreparedStatementProxy {
  constructor(
    private readonly binding: string,
    private readonly sendRpc: SendRpc,
    private readonly query: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatementProxy {
    return new D1PreparedStatementProxy(this.binding, this.sendRpc, this.query, values);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    return await this.invoke("first", colName) as T | null;
  }

  async run<T = Record<string, unknown>>(): Promise<T> {
    return await this.invoke("run") as T;
  }

  async all<T = Record<string, unknown>>(): Promise<T> {
    return await this.invoke("all") as T;
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T> {
    return await this.invoke("raw", options) as T;
  }

  async toDescriptor(): Promise<SerializedD1Statement> {
    return {
      sql: this.query,
      params: await Promise.all(this.params.map((value) => serializeRpcValue(value))),
    };
  }

  private async invoke(method: string, ...args: unknown[]): Promise<unknown> {
    return this.sendRpc(
      this.binding,
      `statement.${method}`,
      [await this.toDescriptor(), ...await serializeArgs(args)],
    );
  }
}

class D1DatabaseProxy extends RpcBoundProxy {
  prepare(query: string): D1PreparedStatementProxy {
    return new D1PreparedStatementProxy(this.binding, this.sendRpc, query);
  }

  async batch(statements: Iterable<unknown>): Promise<unknown> {
    const descriptors: SerializedD1Statement[] = [];

    for (const statement of statements) {
      if (!(statement instanceof D1PreparedStatementProxy)) {
        throw new TypeError("D1 batch expects prepared statements created by the same D1 proxy");
      }

      descriptors.push(await statement.toDescriptor());
    }

    return this.call("batch", [descriptors]);
  }

  async exec(query: string): Promise<unknown> {
    return this.call("exec", [query]);
  }

  async dump(): Promise<ArrayBuffer> {
    return await this.call("dump", []) as ArrayBuffer;
  }
}

class R2BucketProxy extends RpcBoundProxy {
  async head(key: string): Promise<R2Object | null> {
    const descriptor = await this.call("head", [key]) as SerializedR2Object | null;
    return descriptor ? createR2Object(descriptor) : null;
  }

  async get(key: string, options?: unknown): Promise<R2ObjectBody | null> {
    const descriptor = await this.call("get", [key, options]) as SerializedR2ObjectBody | null;
    return descriptor ? createR2ObjectBody(descriptor) : null;
  }

  async put(key: string, value: unknown, options?: unknown): Promise<R2Object> {
    const descriptor = await this.call("put", [key, value, options]) as SerializedR2Object;
    return createR2Object(descriptor);
  }

  async delete(keys: string | string[]): Promise<void> {
    await this.call("delete", [keys]);
  }

  async list(options?: unknown): Promise<R2Objects> {
    const result = await this.call("list", [options]) as {
      objects: SerializedR2Object[];
      delimitedPrefixes: string[];
      truncated: boolean;
      cursor?: string;
    };

    return {
      ...result,
      objects: result.objects.map((object) => createR2Object(object)),
    } as R2Objects;
  }

  async createMultipartUpload(): Promise<never> {
    throw new Error("R2 multipart uploads are not supported in isolate mode");
  }

  resumeMultipartUpload(): never {
    throw new Error("R2 multipart uploads are not supported in isolate mode");
  }
}

class QueueProxy extends RpcBoundProxy {
  async send(message: unknown, options?: unknown): Promise<void> {
    await this.call("send", [message, options]);
  }

  async sendBatch(messages: Iterable<unknown>, options?: unknown): Promise<void> {
    await this.call("sendBatch", [Array.from(messages), options]);
  }
}

class AIProxy extends RpcBoundProxy {
  async run(model: string, inputs: Record<string, unknown>, options?: unknown): Promise<unknown> {
    return this.call("run", [model, inputs, options]);
  }
}

class VectorizeProxy extends RpcBoundProxy {
  async describe(): Promise<unknown> {
    return this.call("describe", []);
  }

  async query(vector: number[] | Float32Array, options?: unknown): Promise<unknown> {
    return this.call("query", [vector, options]);
  }

  async insert(vectors: unknown[]): Promise<unknown> {
    return this.call("insert", [vectors]);
  }

  async upsert(vectors: unknown[]): Promise<unknown> {
    return this.call("upsert", [vectors]);
  }

  async deleteByIds(ids: string[]): Promise<unknown> {
    return this.call("deleteByIds", [ids]);
  }

  async getByIds(ids: string[]): Promise<unknown> {
    return this.call("getByIds", [ids]);
  }
}

function hashDurableObjectName(name: string): string {
  const bytes = new TextEncoder().encode(name);
  let hash = 0xcbf29ce484222325n;

  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }

  return `name-${hash.toString(16).padStart(16, "0")}`;
}

function createDurableObjectId(raw: SerializedDurableObjectId): DurableObjectId {
  return {
    toString(): string {
      return raw.id;
    },
    equals(other: DurableObjectId): boolean {
      return Boolean(other) && other.toString() === raw.id;
    },
    get name(): string | undefined {
      return raw.name;
    },
  };
}

function durableObjectIdToRaw(id: DurableObjectId): SerializedDurableObjectId {
  return {
    id: id.toString(),
    name: id.name,
  };
}

function createDurableObjectNamespaceProxy(
  binding: string,
  sendRpc: SendRpc,
): DurableObjectNamespace {
  return {
    newUniqueId(): DurableObjectId {
      return createDurableObjectId({ id: crypto.randomUUID() });
    },

    idFromName(name: string): DurableObjectId {
      return createDurableObjectId({
        id: hashDurableObjectName(name),
        name,
      });
    },

    idFromString(id: string): DurableObjectId {
      return createDurableObjectId({ id });
    },

    get(id: DurableObjectId): DurableObjectStub {
      const raw = durableObjectIdToRaw(id);
      const durableObjectId = createDurableObjectId(raw);

      return {
        id: durableObjectId,
        get name(): string | undefined {
          return raw.name;
        },
        async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const request = new Request(input, init);
          return await sendRpc(binding, "stubFetch", await serializeArgs([raw, request])) as Response;
        },
      };
    },
  };
}

function createGenericBindingProxy(binding: string, sendRpc: SendRpc): unknown {
  return new Proxy({}, {
    get(_target, property) {
      if (property === "then") {
        return undefined;
      }

      if (typeof property !== "string") {
        return undefined;
      }

      return async (...args: unknown[]) => {
        return sendRpc(binding, property, await serializeArgs(args));
      };
    },
  });
}

export function createBindingProxies(
  configs: Record<string, BindingConfig>,
  sendRpc: SendRpc,
): Record<string, unknown> {
  const env: Record<string, unknown> = {};

  for (const [name, config] of Object.entries(configs)) {
    switch (config.type) {
      case "kv":
        env[name] = new KVNamespaceProxy(name, sendRpc);
        break;

      case "d1":
        env[name] = new D1DatabaseProxy(name, sendRpc);
        break;

      case "r2":
        env[name] = new R2BucketProxy(name, sendRpc);
        break;

      case "queue":
        env[name] = new QueueProxy(name, sendRpc);
        break;

      case "ai":
        env[name] = new AIProxy(name, sendRpc);
        break;

      case "vectorize":
        env[name] = new VectorizeProxy(name, sendRpc);
        break;

      case "durable_object":
        env[name] = createDurableObjectNamespaceProxy(name, sendRpc);
        break;

      case "browser":
      case "service":
        env[name] = createGenericBindingProxy(name, sendRpc);
        break;

      default:
        env[name] = createGenericBindingProxy(name, sendRpc);
        break;
    }
  }

  return env;
}
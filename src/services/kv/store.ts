import { Database } from "bun:sqlite";
import { Effect } from "effect";
import type {
  KVNamespaceGetWithMetadataResult,
  KVNamespaceListKey,
  KVNamespaceListOptions,
  KVNamespaceListResult,
  KVNamespacePutOptions,
} from "../../types.ts";
import { createKVNamespaceBinding } from "./binding.ts";
import { KVSerializationError, KVStorageError } from "./errors.ts";
import type {
  KVHandle,
  KVHandleOperations,
  KVValueInput,
  KVValueType,
} from "./handle.ts";

export const INIT_SQL = `
CREATE TABLE IF NOT EXISTS kv_entries (
  key       TEXT PRIMARY KEY,
  value     BLOB NOT NULL,
  metadata  TEXT,
  expires_at INTEGER,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_kv_expires ON kv_entries(expires_at) WHERE expires_at IS NOT NULL;
`;

export interface KVStoreContext {
  readonly namespaceId?: string;
  readonly dbPath?: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const storageError = (
  context: KVStoreContext,
  message: string,
  cause: unknown,
  operation: string,
  key?: string,
) =>
  new KVStorageError({
    message,
    cause,
    namespaceId: context.namespaceId,
    key,
    operation,
  });

const serializationError = (
  context: KVStoreContext,
  message: string,
  cause: unknown,
  operation: string,
  key?: string,
) =>
  new KVSerializationError({
    message,
    cause,
    namespaceId: context.namespaceId,
    key,
    operation,
  });

const serializeValue = Effect.fn("KVStore.serializeValue")(function* (
  value: KVValueInput,
  context: KVStoreContext,
  key: string,
) {
  if (typeof value === "string") {
    return textEncoder.encode(value);
  }

  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }

  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }

  if (value instanceof ReadableStream) {
    const arrayBuffer = yield* Effect.tryPromise({
      try: () => Bun.readableStreamToArrayBuffer(value),
      catch: (cause) =>
        serializationError(
          context,
          `Failed to serialize ReadableStream value for key "${key}"`,
          cause,
          "put",
          key,
        ),
    });

    return new Uint8Array(arrayBuffer);
  }

  return textEncoder.encode(String(value));
});

const decodeText = Effect.fn("KVStore.decodeText")(function* (
  buf: Uint8Array,
  context: KVStoreContext,
  operation: string,
  key: string,
) {
  return yield* Effect.try({
    try: () => textDecoder.decode(buf),
    catch: (cause) =>
      serializationError(
        context,
        `Failed to decode text value for key "${key}"`,
        cause,
        operation,
        key,
      ),
  });
});

const deserializeValue = Effect.fn("KVStore.deserializeValue")(function* <
  Value = unknown,
>(
  buf: Uint8Array,
  type: KVValueType,
  context: KVStoreContext,
  operation: string,
  key: string,
) {
  switch (type) {
    case "json": {
      const text = yield* decodeText(buf, context, operation, key);

      return yield* Effect.try({
        try: () => JSON.parse(text) as Value,
        catch: (cause) =>
          serializationError(
            context,
            `Failed to parse JSON value for key "${key}"`,
            cause,
            operation,
            key,
          ),
      });
    }

    case "arrayBuffer":
      return yield* Effect.try({
        try: () =>
          buf.buffer.slice(
            buf.byteOffset,
            buf.byteOffset + buf.byteLength,
          ) as Value,
        catch: (cause) =>
          serializationError(
            context,
            `Failed to deserialize ArrayBuffer value for key "${key}"`,
            cause,
            operation,
            key,
          ),
      });

    case "stream":
      return yield* Effect.try({
        try: () => {
          const bytes = new Uint8Array(buf);

          return new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }) as Value;
        },
        catch: (cause) =>
          serializationError(
            context,
            `Failed to deserialize stream value for key "${key}"`,
            cause,
            operation,
            key,
          ),
      });

    case "text":
    default:
      return (yield* decodeText(buf, context, operation, key)) as Value;
  }
});

const parseMetadata = Effect.fn("KVStore.parseMetadata")(function* <
  Metadata = unknown,
>(
  metadata: string | null,
  context: KVStoreContext,
  operation: string,
  key?: string,
) {
  if (!metadata) {
    return null;
  }

  return yield* Effect.try({
    try: () => JSON.parse(metadata) as Metadata,
    catch: (cause) =>
      serializationError(
        context,
        key
          ? `Failed to parse metadata for key "${key}"`
          : "Failed to parse KV metadata",
        cause,
        operation,
        key,
      ),
  });
});

const stringifyMetadata = Effect.fn("KVStore.stringifyMetadata")(function* (
  metadata: unknown,
  context: KVStoreContext,
  key: string,
) {
  if (metadata === undefined || metadata === null) {
    return null;
  }

  return yield* Effect.try({
    try: () => JSON.stringify(metadata),
    catch: (cause) =>
      serializationError(
        context,
        `Failed to serialize metadata for key "${key}"`,
        cause,
        "put",
        key,
      ),
  });
});

export function createKVStore(
  db: Database,
  context: KVStoreContext = {},
): KVHandle {
  const sweepExpired = Effect.fn("KVStore.sweepExpired")(function* () {
    return yield* Effect.try({
      try: () => {
        db.run(
          "DELETE FROM kv_entries WHERE expires_at IS NOT NULL AND expires_at <= unixepoch()",
        );
      },
      catch: (cause) =>
        storageError(
          context,
          "Failed to sweep expired KV entries",
          cause,
          "sweepExpired",
        ),
    });
  });

  const selectValueRow = Effect.fn("KVStore.selectValueRow")(function* (
    key: string,
  ) {
    return yield* Effect.try({
      try: () =>
        db
          .query(
            "SELECT value FROM kv_entries WHERE key = ? AND (expires_at IS NULL OR expires_at > unixepoch())",
          )
          .get(key) as { value: Uint8Array } | null,
      catch: (cause) =>
        storageError(
          context,
          `Failed to read KV value for key "${key}"`,
          cause,
          "read",
          key,
        ),
    });
  });

  const selectValueWithMetadataRow = Effect.fn(
    "KVStore.selectValueWithMetadataRow",
  )(function* (key: string) {
    return yield* Effect.try({
      try: () =>
        db
          .query(
            "SELECT value, metadata FROM kv_entries WHERE key = ? AND (expires_at IS NULL OR expires_at > unixepoch())",
          )
          .get(key) as { value: Uint8Array; metadata: string | null } | null,
      catch: (cause) =>
        storageError(
          context,
          `Failed to read KV value and metadata for key "${key}"`,
          cause,
          "read",
          key,
        ),
    });
  });

  const getText: KVHandleOperations["getText"] = Effect.fn("KVStore.getText")(
    function* (key: string) {
      yield* sweepExpired();

      const row = yield* selectValueRow(key);
      if (!row) {
        return null;
      }

      return yield* deserializeValue<string>(
        row.value,
        "text",
        context,
        "getText",
        key,
      );
    },
  );

  const getJson: KVHandleOperations["getJson"] = Effect.fn("KVStore.getJson")(
    function* <ExpectedValue = unknown>(key: string) {
      yield* sweepExpired();

      const row = yield* selectValueRow(key);
      if (!row) {
        return null;
      }

      return yield* deserializeValue<ExpectedValue>(
        row.value,
        "json",
        context,
        "getJson",
        key,
      );
    },
  );

  const getArrayBuffer: KVHandleOperations["getArrayBuffer"] = Effect.fn(
    "KVStore.getArrayBuffer",
  )(function* (key: string) {
    yield* sweepExpired();

    const row = yield* selectValueRow(key);
    if (!row) {
      return null;
    }

    return yield* deserializeValue<ArrayBuffer>(
      row.value,
      "arrayBuffer",
      context,
      "getArrayBuffer",
      key,
    );
  });

  const getStream: KVHandleOperations["getStream"] = Effect.fn(
    "KVStore.getStream",
  )(function* (key: string) {
    yield* sweepExpired();

    const row = yield* selectValueRow(key);
    if (!row) {
      return null;
    }

    return yield* deserializeValue<ReadableStream>(
      row.value,
      "stream",
      context,
      "getStream",
      key,
    );
  });

  const getWithMetadata: KVHandleOperations["getWithMetadata"] = Effect.fn(
    "KVStore.getWithMetadata",
  )(function* <Value = string, Metadata = unknown>(
    key: string,
    type: KVValueType = "text",
  ) {
    yield* sweepExpired();

    const row = yield* selectValueWithMetadataRow(key);
    if (!row) {
      return {
        value: null,
        metadata: null,
        cacheStatus: null,
      } as KVNamespaceGetWithMetadataResult<Value, Metadata>;
    }

    const value = yield* deserializeValue<Value>(
      row.value,
      type,
      context,
      "getWithMetadata",
      key,
    );
    const metadata = yield* parseMetadata<Metadata>(
      row.metadata,
      context,
      "getWithMetadata",
      key,
    );

    return {
      value,
      metadata,
      cacheStatus: null,
    } as KVNamespaceGetWithMetadataResult<Value, Metadata>;
  });

  const put: KVHandleOperations["put"] = Effect.fn("KVStore.put")(function* (
    key: string,
    value: KVValueInput,
    options?: KVNamespacePutOptions,
  ) {
    const data = yield* serializeValue(value, context, key);

    let expiresAt: number | null = null;
    if (options?.expiration) {
      expiresAt = options.expiration;
    } else if (options?.expirationTtl) {
      expiresAt = Math.floor(Date.now() / 1000) + options.expirationTtl;
    }

    const metadata = yield* stringifyMetadata(options?.metadata, context, key);

    return yield* Effect.try({
      try: () => {
        db.run(
          `INSERT OR REPLACE INTO kv_entries (key, value, metadata, expires_at, updated_at)
       VALUES (?, ?, ?, ?, unixepoch())`,
          [key, data, metadata, expiresAt],
        );
      },
      catch: (cause) =>
        storageError(
          context,
          `Failed to write KV value for key "${key}"`,
          cause,
          "put",
          key,
        ),
    });
  });

  const deleteKey: KVHandleOperations["delete"] = Effect.fn("KVStore.delete")(
    function* (key: string) {
      return yield* Effect.try({
        try: () => {
          db.run("DELETE FROM kv_entries WHERE key = ?", [key]);
        },
        catch: (cause) =>
          storageError(
            context,
            `Failed to delete KV value for key "${key}"`,
            cause,
            "delete",
            key,
          ),
      });
    },
  );

  const list: KVHandleOperations["list"] = Effect.fn("KVStore.list")(
    function* <Metadata = unknown>(options?: KVNamespaceListOptions) {
      yield* sweepExpired();

      const limit = options?.limit ?? 1000;
      const prefix = options?.prefix ?? null;
      const cursor = options?.cursor ?? null;

      let sql =
        "SELECT key, expires_at, metadata FROM kv_entries WHERE (expires_at IS NULL OR expires_at > unixepoch())";
      const params: unknown[] = [];

      if (prefix) {
        sql += " AND key LIKE ?";
        params.push(prefix + "%");
      }

      if (cursor) {
        const decodedCursor = Buffer.from(cursor, "base64").toString("utf-8");
        sql += " AND key > ?";
        params.push(decodedCursor);
      }

      sql += " ORDER BY key ASC LIMIT ?";
      params.push(limit + 1);

      const rows = yield* Effect.try({
        try: () =>
          db.query(sql).all(...params) as Array<{
            key: string;
            expires_at: number | null;
            metadata: string | null;
          }>,
        catch: (cause) =>
          storageError(context, "Failed to list KV entries", cause, "list"),
      });

      const truncated = rows.length > limit;
      const resultRows = truncated ? rows.slice(0, limit) : rows;

      const keys: KVNamespaceListKey<Metadata>[] = [];
      for (const row of resultRows) {
        const entry: KVNamespaceListKey<Metadata> = { name: row.key };
        if (row.expires_at) {
          entry.expiration = row.expires_at;
        }
        if (row.metadata) {
          entry.metadata = (yield* parseMetadata<Metadata>(
            row.metadata,
            context,
            "list",
            row.key,
          )) as Metadata;
        }
        keys.push(entry);
      }

      const result: KVNamespaceListResult<Metadata> = {
        keys,
        list_complete: !truncated,
        cacheStatus: null,
      };

      if (truncated && resultRows.length > 0) {
        const lastKey = resultRows[resultRows.length - 1]!.key;
        result.cursor = Buffer.from(lastKey, "utf-8").toString("base64");
      }

      return result;
    },
  );

  const close: KVHandleOperations["close"] = Effect.fn("KVStore.close")(
    function* () {
      return yield* Effect.try({
        try: () => {
          db.close();
        },
        catch: (cause) =>
          storageError(
            context,
            context.dbPath
              ? `Failed to close KV database at "${context.dbPath}"`
              : "Failed to close KV database",
            cause,
            "close",
          ),
      });
    },
  );

  const operations: KVHandleOperations = {
    getText,
    getJson,
    getArrayBuffer,
    getStream,
    getWithMetadata,
    put,
    delete: deleteKey,
    list,
    close,
  };

  return {
    ...operations,
    asBinding: createKVNamespaceBinding(operations),
  };
}
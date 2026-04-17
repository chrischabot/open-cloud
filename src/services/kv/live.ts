import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { KVService } from "./KVService.ts";
import { KVStorageError, KVValidationError } from "./errors.ts";
import { createKVStore, INIT_SQL } from "./store.ts";

const validateNamespaceId = Effect.fn("KVService.validateNamespaceId")(function* (
  namespaceId: string,
) {
  return yield* Effect.try({
    try: () => decodeResourceIdSync(namespaceId),
    catch: (cause) =>
      new KVValidationError({
        message: `Invalid KV namespace ID "${namespaceId}"`,
        cause,
        namespaceId,
        operation: "validateNamespace",
      }),
  });
});

const openKVDatabase = Effect.fn("KVService.openDatabase")(function* (
  dbPath: string,
  namespaceId: string,
) {
  return yield* Effect.try({
    try: () => {
      const db = new Database(dbPath);

      try {
        db.run("PRAGMA journal_mode=WAL");
        db.run("PRAGMA synchronous=NORMAL");
        db.exec(INIT_SQL);
        return db;
      } catch (cause) {
        try {
          db.close();
        } catch {
          // Best-effort cleanup for partial initialization failures.
        }
        throw cause;
      }
    },
    catch: (cause) =>
      new KVStorageError({
        message: `Failed to open KV database for namespace "${namespaceId}"`,
        cause,
        namespaceId,
        operation: "open",
      }),
  });
});

export const KVServiceLive = Layer.effect(
  KVService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;

    yield* paths.ensureDirs;

    const open = Effect.fn("KVService.open")(function* (namespaceId: string) {
      const safeNamespaceId = yield* validateNamespaceId(namespaceId);
      const dbPath = path.join(paths.serviceDir("kv"), `${safeNamespaceId}.sqlite`);

      yield* Effect.try({
        try: () => {
          fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        },
        catch: (cause) =>
          new KVStorageError({
            message: `Failed to ensure KV directory for namespace "${safeNamespaceId}"`,
            cause,
            namespaceId: safeNamespaceId,
            operation: "mkdir",
          }),
      });

      const db = yield* openKVDatabase(dbPath, safeNamespaceId);

      return createKVStore(db, {
        namespaceId: safeNamespaceId,
        dbPath,
      });
    });

    return { open };
  }),
);
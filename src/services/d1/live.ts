import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { D1Service } from "./D1Service.ts";
import { D1OpenError } from "./errors.ts";
import { createD1Store } from "./store.ts";

const validateDatabaseId = Effect.fn("D1Service.validateDatabaseId")(function* (
  databaseId: string,
) {
  return yield* Effect.try({
    try: () => decodeResourceIdSync(databaseId),
    catch: (cause) =>
      new D1OpenError({
        message: `Invalid D1 database ID "${databaseId}"`,
        cause,
        databaseId,
        operation: "validateDatabase",
      }),
  });
});

const openD1Database = Effect.fn("D1Service.openDatabase")(function* (
  dbPath: string,
  databaseId: string,
) {
  return yield* Effect.try({
    try: () => {
      const db = new Database(dbPath);

      try {
        db.run("PRAGMA journal_mode=WAL");
        db.run("PRAGMA synchronous=NORMAL");
        db.run("PRAGMA foreign_keys=ON");
        db.run("PRAGMA busy_timeout=5000");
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
      new D1OpenError({
        message: `Failed to open D1 database "${databaseId}"`,
        cause,
        databaseId,
        operation: "open",
      }),
  });
});

export const D1ServiceLive = Layer.effect(
  D1Service,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;

    yield* paths.ensureDirs;

    const open = Effect.fn("D1Service.open")(function* (databaseId: string) {
      const safeDatabaseId = yield* validateDatabaseId(databaseId);
      const dbPath = path.join(
        paths.serviceDir("d1"),
        `${safeDatabaseId}.sqlite`,
      );

      yield* Effect.try({
        try: () => {
          fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        },
        catch: (cause) =>
          new D1OpenError({
            message: `Failed to ensure D1 directory for database "${safeDatabaseId}"`,
            cause,
            databaseId: safeDatabaseId,
            operation: "mkdir",
          }),
      });

      const db = yield* openD1Database(dbPath, safeDatabaseId);

      return createD1Store(db, {
        databaseId: safeDatabaseId,
        dbPath,
      });
    });

    return { open };
  }),
);
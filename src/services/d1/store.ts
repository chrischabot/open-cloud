import { Database } from "bun:sqlite";
import { Effect } from "effect";
import type { D1ExecResult, D1Result } from "../../types.ts";
import { createD1DatabaseBinding } from "./binding.ts";
import {
  D1BindError,
  D1DumpError,
  D1OpenError,
  D1SqlError,
} from "./errors.ts";
import type {
  D1Handle,
  D1HandleOperations,
  EffectD1PreparedStatement,
} from "./handle.ts";

export const INTERNAL_MARKER = Symbol("D1PreparedStatementImpl");
export const isWrite = /^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE)/i;

const BATCH_VALIDATION_MESSAGE =
  "D1 batch() only accepts statements created by this D1Database.prepare()";

export interface D1StoreContext {
  readonly databaseId?: string;
  readonly dbPath?: string;
}

const sqlError = (
  context: D1StoreContext,
  message: string,
  cause: unknown,
  operation: string,
) =>
  new D1SqlError({
    message,
    cause,
    databaseId: context.databaseId,
    operation,
  });

const bindError = (
  context: D1StoreContext,
  message: string,
  cause: unknown,
  operation: string,
) =>
  new D1BindError({
    message,
    cause,
    databaseId: context.databaseId,
    operation,
  });

const dumpError = (
  context: D1StoreContext,
  message: string,
  cause: unknown,
  operation: string,
) =>
  new D1DumpError({
    message,
    cause,
    databaseId: context.databaseId,
    operation,
  });

const openError = (
  context: D1StoreContext,
  message: string,
  cause: unknown,
  operation: string,
) =>
  new D1OpenError({
    message,
    cause,
    databaseId: context.databaseId,
    operation,
  });

const hasTag = (cause: unknown, tag: string): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  (cause as { readonly _tag?: unknown })._tag === tag;

const isStatementError = (
  cause: unknown,
): cause is D1SqlError | D1BindError =>
  hasTag(cause, "D1SqlError") || hasTag(cause, "D1BindError");

const isDumpFailure = (cause: unknown): cause is D1DumpError =>
  hasTag(cause, "D1DumpError");

const isOpenFailure = (cause: unknown): cause is D1OpenError =>
  hasTag(cause, "D1OpenError");

const isBindingFailure = (cause: unknown): boolean => {
  if (!(cause instanceof Error)) {
    return false;
  }

  const message = cause.message.toLowerCase();

  return (
    message.includes("bind") ||
    message.includes("binding") ||
    message.includes("parameter") ||
    message.includes("unsupported type") ||
    message.includes("unsupported value") ||
    message.includes("wrong number of parameter")
  );
};

const mapStatementError = (
  context: D1StoreContext,
  message: string,
  cause: unknown,
  operation: string,
): D1SqlError | D1BindError => {
  if (isStatementError(cause)) {
    return cause;
  }

  return isBindingFailure(cause)
    ? bindError(context, message, cause, operation)
    : sqlError(context, message, cause, operation);
};

const mapDumpError = (
  context: D1StoreContext,
  message: string,
  cause: unknown,
  operation: string,
): D1DumpError =>
  isDumpFailure(cause)
    ? cause
    : dumpError(context, message, cause, operation);

const mapOpenError = (
  context: D1StoreContext,
  message: string,
  cause: unknown,
  operation: string,
): D1OpenError =>
  isOpenFailure(cause)
    ? cause
    : openError(context, message, cause, operation);

function statementExecutionMessage(operation: string): string {
  switch (operation) {
    case "run":
      return "Failed to execute D1 run() statement";
    case "all":
      return "Failed to execute D1 all() query";
    case "batch":
      return "Failed to execute D1 batch";
    default:
      return "Failed to execute D1 statement";
  }
}

export function isInternalStatement(
  statement: EffectD1PreparedStatement,
): statement is EffectD1PreparedStatementImpl {
  return (statement as EffectD1PreparedStatementImpl)[INTERNAL_MARKER] === true;
}

function executePreparedStatementSync<T>(
  statement: EffectD1PreparedStatementImpl,
): D1Result<T> {
  const start = performance.now();

  if (isWrite.test(statement.sql)) {
    const stmt = statement.db.prepare(statement.sql);
    const result = stmt.run(...statement.params);
    const duration = performance.now() - start;

    return {
      results: [] as T[],
      success: true,
      meta: {
        duration,
        changes: result.changes,
        last_row_id: Number(result.lastInsertRowid),
        rows_read: 0,
        rows_written: result.changes,
        changed_db: result.changes > 0,
        size_after: 0,
      },
    };
  }

  const stmt = statement.db.prepare(statement.sql);
  const rows = stmt.all(...statement.params) as T[];
  const duration = performance.now() - start;

  return {
    results: rows,
    success: true,
    meta: {
      duration,
      rows_read: rows.length,
      rows_written: 0,
      changes: 0,
      last_row_id: 0,
      changed_db: false,
      size_after: 0,
    },
  };
}

export class EffectD1PreparedStatementImpl
  implements EffectD1PreparedStatement
{
  readonly [INTERNAL_MARKER] = true as const;

  constructor(
    readonly db: Database,
    readonly sql: string,
    readonly context: D1StoreContext = {},
    readonly params: readonly unknown[] = [],
  ) {}

  bind(...values: unknown[]): EffectD1PreparedStatement {
    return Effect.runSync(bindPreparedStatement(this, values));
  }

  first<T = unknown>(
    colName: string,
  ): Effect.Effect<T | null, D1SqlError | D1BindError>;
  first<T = Record<string, unknown>>(): Effect.Effect<
    T | null,
    D1SqlError | D1BindError
  >;
  first<T = Record<string, unknown>>(
    colName?: string,
  ): Effect.Effect<T | null, D1SqlError | D1BindError> {
    return firstPreparedStatement<T>(this, colName);
  }

  run<T = Record<string, unknown>>(): Effect.Effect<
    D1Result<T>,
    D1SqlError | D1BindError
  > {
    return runPreparedStatement<T>(this);
  }

  all<T = Record<string, unknown>>(): Effect.Effect<
    D1Result<T>,
    D1SqlError | D1BindError
  > {
    return allPreparedStatement<T>(this);
  }

  raw<T = unknown[]>(options: {
    columnNames: true;
  }): Effect.Effect<[string[], ...T[]], D1SqlError | D1BindError>;
  raw<T = unknown[]>(options?: {
    columnNames?: false;
  }): Effect.Effect<T[], D1SqlError | D1BindError>;
  raw<T = unknown[]>(
    options?: { columnNames?: boolean },
  ): Effect.Effect<T[] | [string[], ...T[]], D1SqlError | D1BindError> {
    return rawPreparedStatement<T>(this, options);
  }

  executeInternal<T>(
    operation: string,
  ): Effect.Effect<D1Result<T>, D1SqlError | D1BindError> {
    return executePreparedStatement<T>(this, operation);
  }

  /** Internal synchronous execution method used by batch() and run()/all(). */
  executeInternalSync<T>(): D1Result<T> {
    return executePreparedStatementSync<T>(this);
  }
}

const prepareStatement = Effect.fn("D1Store.prepare")(function* (
  db: Database,
  context: D1StoreContext,
  sql: string,
) {
  return yield* Effect.try({
    try: () => new EffectD1PreparedStatementImpl(db, sql, context),
    catch: (cause) =>
      sqlError(context, "Failed to prepare D1 statement", cause, "prepare"),
  });
});

const bindPreparedStatement = Effect.fn("D1Store.PreparedStatement.bind")(
  function* (
    statement: EffectD1PreparedStatementImpl,
    values: readonly unknown[],
  ) {
    return yield* Effect.try({
      try: () =>
        new EffectD1PreparedStatementImpl(
          statement.db,
          statement.sql,
          statement.context,
          Array.from(values),
        ),
      catch: (cause) =>
        bindError(
          statement.context,
          "Failed to bind D1 statement parameters",
          cause,
          "bind",
        ),
    });
  },
);

const executePreparedStatement = Effect.fn(
  "D1Store.PreparedStatement.executeInternal",
)(function* <T>(
  statement: EffectD1PreparedStatementImpl,
  operation: string,
) {
  return yield* Effect.try({
    try: () => executePreparedStatementSync<T>(statement),
    catch: (cause) =>
      mapStatementError(
        statement.context,
        statementExecutionMessage(operation),
        cause,
        operation,
      ),
  });
});

const firstPreparedStatement = Effect.fn(
  "D1Store.PreparedStatement.first",
)(function* <T = Record<string, unknown>>(
  statement: EffectD1PreparedStatementImpl,
  colName?: string,
) {
  return yield* Effect.try({
    try: () => {
      const stmt = statement.db.prepare(statement.sql);
      const row = stmt.get(
        ...statement.params,
      ) as Record<string, unknown> | null;

      if (row === null) {
        return null;
      }

      if (colName !== undefined) {
        if (colName in row) {
          return row[colName] as T;
        }

        return null;
      }

      return row as T;
    },
    catch: (cause) =>
      mapStatementError(
        statement.context,
        "Failed to execute D1 first() query",
        cause,
        "first",
      ),
  });
});

const runPreparedStatement = Effect.fn("D1Store.PreparedStatement.run")(
  function* <T = Record<string, unknown>>(
    statement: EffectD1PreparedStatementImpl,
  ) {
    return yield* statement.executeInternal<T>("run");
  },
);

const allPreparedStatement = Effect.fn("D1Store.PreparedStatement.all")(
  function* <T = Record<string, unknown>>(
    statement: EffectD1PreparedStatementImpl,
  ) {
    return yield* statement.executeInternal<T>("all");
  },
);

const rawPreparedStatement = Effect.fn("D1Store.PreparedStatement.raw")(
  function* <T = unknown[]>(
    statement: EffectD1PreparedStatementImpl,
    options?: { columnNames?: boolean },
  ) {
    return yield* Effect.try({
      try: () => {
        const stmt = statement.db.prepare(statement.sql);

        if (options?.columnNames) {
          const colNames: string[] = stmt.columnNames;
          const rows = stmt.values(...statement.params) as T[];
          return [colNames, ...rows] as [string[], ...T[]];
        }

        const rows = stmt.values(...statement.params);
        return rows as T[];
      },
      catch: (cause) =>
        mapStatementError(
          statement.context,
          "Failed to execute D1 raw() query",
          cause,
          "raw",
        ),
    });
  },
);

const batchStatements = Effect.fn("D1Store.batch")(function* <T = unknown>(
  db: Database,
  context: D1StoreContext,
  statements: EffectD1PreparedStatement[],
) {
  const internalStatements: EffectD1PreparedStatementImpl[] = [];

  for (const statement of statements) {
    if (!isInternalStatement(statement)) {
      yield* Effect.fail(
        new D1SqlError({
          message: BATCH_VALIDATION_MESSAGE,
          databaseId: context.databaseId,
          operation: "batch",
        }),
      );
    }

    internalStatements.push(statement);
  }

  return yield* Effect.try({
    try: () => {
      const results: D1Result<T>[] = [];
      const tx = db.transaction(() => {
        for (const statement of internalStatements) {
          results.push(statement.executeInternalSync<T>());
        }
      });

      tx();

      return results;
    },
    catch: (cause) =>
      mapStatementError(
        context,
        "Failed to execute D1 batch",
        cause,
        "batch",
      ),
  });
});

const execDatabase = Effect.fn("D1Store.exec")(function* (
  db: Database,
  context: D1StoreContext,
  sql: string,
) {
  return yield* Effect.try({
    try: () => {
      const start = performance.now();
      db.exec(sql);

      return {
        count: 1,
        duration: performance.now() - start,
      } as D1ExecResult;
    },
    catch: (cause) =>
      sqlError(context, "Failed to execute raw D1 SQL", cause, "exec"),
  });
});

const dumpDatabase = Effect.fn("D1Store.dump")(function* (
  context: D1StoreContext,
) {
  const dbPath = context.dbPath;

  if (!dbPath) {
    return yield* Effect.fail(
      new D1DumpError({
        message:
          "Failed to dump D1 database because no database path was provided",
        databaseId: context.databaseId,
        operation: "dump",
      }),
    );
  }

  return yield* Effect.tryPromise({
    try: () => Bun.file(dbPath).arrayBuffer(),
    catch: (cause) =>
      mapDumpError(
        context,
        `Failed to dump D1 database at "${dbPath}"`,
        cause,
        "dump",
      ),
  });
});

const closeDatabase = Effect.fn("D1Store.close")(function* (
  db: Database,
  context: D1StoreContext,
) {
  return yield* Effect.try({
    try: () => {
      db.close();
    },
    catch: (cause) =>
      mapOpenError(
        context,
        context.dbPath
          ? `Failed to close D1 database at "${context.dbPath}"`
          : "Failed to close D1 database",
        cause,
        "close",
      ),
  });
});

export function createD1Store(
  db: Database,
  context: D1StoreContext = {},
): D1Handle {
  const prepare: D1HandleOperations["prepare"] = (sql: string) =>
    Effect.runSync(prepareStatement(db, context, sql));

  const batch: D1HandleOperations["batch"] = <T = unknown>(
    statements: EffectD1PreparedStatement[],
  ) => batchStatements<T>(db, context, statements);

  const exec: D1HandleOperations["exec"] = (sql: string) =>
    execDatabase(db, context, sql);

  const dump: D1HandleOperations["dump"] = () => dumpDatabase(context);

  const close: D1HandleOperations["close"] = () => closeDatabase(db, context);

  const operations: D1HandleOperations = {
    prepare,
    batch,
    exec,
    dump,
    close,
  };

  return {
    ...operations,
    asBinding: createD1DatabaseBinding(operations),
  };
}
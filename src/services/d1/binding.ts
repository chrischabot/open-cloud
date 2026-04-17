import { Effect } from "effect";
import type {
  D1Database,
  D1ExecResult,
  D1PreparedStatement,
  D1Result,
} from "../../types.ts";
import { D1SqlError } from "./errors.ts";
import type { D1HandleOperations, EffectD1PreparedStatement } from "./handle.ts";

const BINDING_MARKER = Symbol("D1PreparedStatementBinding");

const BATCH_VALIDATION_MESSAGE =
  "D1 batch() only accepts statements created by this D1Database.prepare()";

class D1PreparedStatementBinding implements D1PreparedStatement {
  readonly [BINDING_MARKER] = true as const;

  constructor(readonly internalStatement: EffectD1PreparedStatement) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new D1PreparedStatementBinding(
      this.internalStatement.bind(...values),
    );
  }

  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    if (colName === undefined) {
      return Effect.runPromise(this.internalStatement.first<T>());
    }

    return Effect.runPromise(this.internalStatement.first<T>(colName));
  }

  run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return Effect.runPromise(this.internalStatement.run<T>());
  }

  all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return Effect.runPromise(this.internalStatement.all<T>());
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  raw<T = unknown[]>(
    options?: { columnNames?: boolean },
  ): Promise<T[] | [string[], ...T[]]> {
    if (options?.columnNames === true) {
      return Effect.runPromise(
        this.internalStatement.raw<T>({ columnNames: true }),
      );
    }

    return Effect.runPromise(
      this.internalStatement.raw<T>(
        options as { columnNames?: false } | undefined,
      ),
    );
  }
}

const isBindingStatement = (
  statement: D1PreparedStatement,
): statement is D1PreparedStatementBinding =>
  (statement as D1PreparedStatementBinding)[BINDING_MARKER] === true;

const unwrapBatchStatements = Effect.fn("D1Binding.unwrapBatchStatements")(
  function* (statements: D1PreparedStatement[]) {
    const effectStatements: EffectD1PreparedStatement[] = [];

    for (const statement of statements) {
      if (!isBindingStatement(statement)) {
        yield* Effect.fail(
          new D1SqlError({
            message: BATCH_VALIDATION_MESSAGE,
            operation: "batch",
          }),
        );
      }

      effectStatements.push(statement.internalStatement);
    }

    return effectStatements;
  },
);

export class D1DatabaseBinding implements D1Database {
  constructor(private readonly handle: D1HandleOperations) {}

  prepare(query: string): D1PreparedStatement {
    return new D1PreparedStatementBinding(this.handle.prepare(query));
  }

  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const handle = this.handle;

    return Effect.runPromise(
      Effect.gen(function* () {
        const effectStatements = yield* unwrapBatchStatements(statements);
        return yield* handle.batch<T>(effectStatements);
      }),
    );
  }

  exec(query: string): Promise<D1ExecResult> {
    return Effect.runPromise(this.handle.exec(query));
  }

  dump(): Promise<ArrayBuffer> {
    return Effect.runPromise(this.handle.dump());
  }
}

export function createD1DatabaseBinding(
  handle: D1HandleOperations,
): D1Database {
  return new D1DatabaseBinding(handle);
}
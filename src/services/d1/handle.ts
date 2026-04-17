import { Effect } from "effect";
import type { D1Database, D1ExecResult, D1Result } from "../../types.ts";
import type {
  D1BindError,
  D1DumpError,
  D1OpenError,
  D1SqlError,
} from "./errors.ts";

export type D1PreparedStatementError = D1SqlError | D1BindError;

export interface EffectD1PreparedStatement {
  bind(...values: unknown[]): EffectD1PreparedStatement;
  first<T = unknown>(
    colName: string,
  ): Effect.Effect<T | null, D1PreparedStatementError>;
  first<T = Record<string, unknown>>(): Effect.Effect<
    T | null,
    D1PreparedStatementError
  >;
  run<T = Record<string, unknown>>(): Effect.Effect<
    D1Result<T>,
    D1PreparedStatementError
  >;
  all<T = Record<string, unknown>>(): Effect.Effect<
    D1Result<T>,
    D1PreparedStatementError
  >;
  raw<T = unknown[]>(options: {
    columnNames: true;
  }): Effect.Effect<[string[], ...T[]], D1PreparedStatementError>;
  raw<T = unknown[]>(options?: {
    columnNames?: false;
  }): Effect.Effect<T[], D1PreparedStatementError>;
}

export interface D1HandleOperations {
  readonly prepare: (sql: string) => EffectD1PreparedStatement;
  readonly batch: <T = unknown>(
    statements: EffectD1PreparedStatement[],
  ) => Effect.Effect<D1Result<T>[], D1PreparedStatementError>;
  readonly exec: (sql: string) => Effect.Effect<D1ExecResult, D1SqlError>;
  readonly dump: () => Effect.Effect<ArrayBuffer, D1DumpError>;
  readonly close: () => Effect.Effect<void, D1OpenError>;
}

export interface D1Handle extends D1HandleOperations {
  readonly asBinding: D1Database;
}
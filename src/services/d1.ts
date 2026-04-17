import { assertSafeResourceId } from "../validation.ts";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
  D1ExecResult,
} from "../types.ts";

/** Symbol used to identify our internal prepared statement instances */
const INTERNAL_MARKER = Symbol("D1PreparedStatementImpl");

export class D1DatabaseImpl implements D1Database {
  private db: Database;
  private dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.run("PRAGMA foreign_keys=ON");
    this.db.run("PRAGMA busy_timeout=5000");
  }

  prepare(query: string): D1PreparedStatement {
    return new D1PreparedStatementImpl(this.db, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    for (const stmt of statements) {
      if (!isInternalStatement(stmt)) {
        throw new Error("D1 batch() only accepts statements created by this D1Database.prepare()");
      }
    }

    const results: D1Result<T>[] = [];
    const tx = this.db.transaction(() => {
      for (const stmt of statements) {
        results.push((stmt as D1PreparedStatementImpl).executeInternal<T>());
      }
    });
    tx();
    return results;
  }

  async exec(query: string): Promise<D1ExecResult> {
    const start = performance.now();
    this.db.exec(query);
    return {
      count: 1,
      duration: performance.now() - start,
    };
  }

  async dump(): Promise<ArrayBuffer> {
    return Bun.file(this.dbPath).arrayBuffer();
  }

  close(): void {
    this.db.close();
  }

  getDatabase(): Database {
    return this.db;
  }
}

function isInternalStatement(stmt: D1PreparedStatement): stmt is D1PreparedStatementImpl {
  return (stmt as D1PreparedStatementImpl)[INTERNAL_MARKER] === true;
}

class D1PreparedStatementImpl implements D1PreparedStatement {
  readonly [INTERNAL_MARKER] = true;

  private db: Database;
  private sql: string;
  private params: unknown[] = [];

  constructor(db: Database, sql: string) {
    this.db = db;
    this.sql = sql;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    const bound = new D1PreparedStatementImpl(this.db, this.sql);
    bound.params = values;
    return bound;
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.params) as Record<string, unknown> | null;
    if (row === null) return null;
    if (colName !== undefined) {
      // Use the `in` operator to check property existence, preserving falsy values
      // like 0, false, and "". Only return null if the property doesn't exist.
      if (colName in row) {
        return row[colName] as T;
      }
      return null;
    }
    return row as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeInternal<T>();
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeInternal<T>();
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const stmt = this.db.prepare(this.sql);

    if (options?.columnNames) {
      // Bun's stmt.columnNames is always available, even before execution,
      // and returns the correct column list regardless of result count.
      const colNames: string[] = stmt.columnNames;
      const rows = stmt.values(...this.params) as T[];
      return [colNames, ...rows] as [string[], ...T[]];
    }

    const rows = stmt.values(...this.params);
    return rows as T[];
  }

  /** Internal execution method used by batch() and run()/all() */
  executeInternal<T>(): D1Result<T> {
    const start = performance.now();
    const isWrite = /^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE)/i.test(this.sql);

    if (isWrite) {
      const stmt = this.db.prepare(this.sql);
      const result = stmt.run(...this.params);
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
    } else {
      const stmt = this.db.prepare(this.sql);
      const rows = stmt.all(...this.params) as T[];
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
  }
}

export function createD1Database(dataDir: string, databaseId: string): D1DatabaseImpl {
  const safeDatabaseId = assertSafeResourceId(databaseId, "D1 database ID");
  const dbPath = path.join(dataDir, "d1", `${safeDatabaseId}.sqlite`);
  return new D1DatabaseImpl(dbPath);
}
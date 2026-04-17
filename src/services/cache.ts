import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";

const CACHE_INIT_SQL = `
CREATE TABLE IF NOT EXISTS cache_entries (
  cache_name TEXT NOT NULL,
  url TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET',
  status INTEGER NOT NULL,
  headers TEXT NOT NULL,
  body BLOB,
  expires_at INTEGER,
  created_at INTEGER DEFAULT (unixepoch()),
  last_accessed INTEGER DEFAULT (unixepoch()),
  PRIMARY KEY (cache_name, url, method)
);
`;

function parseCacheControlMaxAge(headers: Headers): number | null {
  const cc = headers.get("cache-control");
  if (!cc) return null;
  const match = cc.match(/max-age=(\d+)/);
  if (!match) return null;
  return parseInt(match[1]!, 10);
}

export interface CacheQueryOptions {
  ignoreMethod?: boolean;
}

export class CacheImpl {
  private db: Database;
  private cacheName: string;
  private maxEntries: number;

  constructor(db: Database, cacheName: string, maxEntries: number = 10000) {
    this.db = db;
    this.cacheName = cacheName;
    this.maxEntries = maxEntries;
  }

  async match(request: RequestInfo, options?: CacheQueryOptions): Promise<Response | undefined> {
    const req = request instanceof Request ? request : new Request(request);
    const url = req.url;

    this.sweepExpired();

    let row: { status: number; headers: string; body: Uint8Array | null } | null;

    if (options?.ignoreMethod) {
      // When ignoreMethod is true, match ANY method for this URL
      row = this.db.query(
        "SELECT status, headers, body FROM cache_entries WHERE cache_name = ? AND url = ? AND (expires_at IS NULL OR expires_at > unixepoch()) ORDER BY last_accessed DESC LIMIT 1",
      ).get(this.cacheName, url) as typeof row;

      if (row) {
        this.db.run(
          "UPDATE cache_entries SET last_accessed = unixepoch() WHERE cache_name = ? AND url = ?",
          [this.cacheName, url],
        );
      }
    } else {
      const method = req.method;
      row = this.db.query(
        "SELECT status, headers, body FROM cache_entries WHERE cache_name = ? AND url = ? AND method = ? AND (expires_at IS NULL OR expires_at > unixepoch())",
      ).get(this.cacheName, url, method) as typeof row;

      if (row) {
        this.db.run(
          "UPDATE cache_entries SET last_accessed = unixepoch() WHERE cache_name = ? AND url = ? AND method = ?",
          [this.cacheName, url, method],
        );
      }
    }

    if (!row) return undefined;

    const headers = new Headers(JSON.parse(row.headers));
    return new Response(row.body ?? null, { status: row.status, headers });
  }

  async put(request: RequestInfo, response: Response): Promise<void> {
    const req = request instanceof Request ? request : new Request(request);
    const url = req.url;
    const method = req.method;

    const clonedResponse = response.clone();
    const body = clonedResponse.body ? new Uint8Array(await clonedResponse.arrayBuffer()) : null;
    const headers = JSON.stringify(Array.from(clonedResponse.headers.entries()));

    const maxAge = parseCacheControlMaxAge(clonedResponse.headers);
    const expiresAt = maxAge !== null ? Math.floor(Date.now() / 1000) + maxAge : null;

    this.db.run(
      `INSERT OR REPLACE INTO cache_entries (cache_name, url, method, status, headers, body, expires_at, last_accessed)
       VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())`,
      [this.cacheName, url, method, clonedResponse.status, headers, body, expiresAt],
    );

    this.evictIfNeeded();
  }

  async delete(request: RequestInfo, options?: CacheQueryOptions): Promise<boolean> {
    const req = request instanceof Request ? request : new Request(request);
    const url = req.url;

    let result: { changes: number };

    if (options?.ignoreMethod) {
      // Delete ALL method variants for this URL
      result = this.db.run(
        "DELETE FROM cache_entries WHERE cache_name = ? AND url = ?",
        [this.cacheName, url],
      );
    } else {
      const method = req.method;
      result = this.db.run(
        "DELETE FROM cache_entries WHERE cache_name = ? AND url = ? AND method = ?",
        [this.cacheName, url, method],
      );
    }

    return result.changes > 0;
  }

  private sweepExpired(): void {
    this.db.run(
      "DELETE FROM cache_entries WHERE cache_name = ? AND expires_at IS NOT NULL AND expires_at <= unixepoch()",
      [this.cacheName],
    );
  }

  private evictIfNeeded(): void {
    const count = this.db.query(
      "SELECT COUNT(*) as c FROM cache_entries WHERE cache_name = ?",
    ).get(this.cacheName) as { c: number };

    if (count.c > this.maxEntries) {
      const excess = count.c - this.maxEntries;
      this.db.run(
        `DELETE FROM cache_entries WHERE rowid IN (
          SELECT rowid FROM cache_entries WHERE cache_name = ?
          ORDER BY last_accessed ASC LIMIT ?
        )`,
        [this.cacheName, excess],
      );
    }
  }
}

export class CacheStorageImpl {
  private db: Database;
  private maxEntries: number;
  readonly default: CacheImpl;

  constructor(dbPath: string, maxEntries: number = 10000) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(CACHE_INIT_SQL);
    this.maxEntries = maxEntries;
    this.default = new CacheImpl(this.db, "default", maxEntries);
  }

  async open(name: string): Promise<CacheImpl> {
    return new CacheImpl(this.db, name, this.maxEntries);
  }

  close(): void {
    this.db.close();
  }
}

export function createCacheStorage(dataDir: string, maxEntries?: number): CacheStorageImpl {
  const dbPath = path.join(dataDir, "cache.sqlite");
  return new CacheStorageImpl(dbPath, maxEntries);
}
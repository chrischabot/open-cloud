import { assertSafeResourceId } from "../validation.ts";
import { Database, type Statement } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import type {
  KVNamespace,
  KVNamespaceGetOptions,
  KVNamespacePutOptions,
  KVNamespaceListOptions,
  KVNamespaceListResult,
  KVNamespaceGetWithMetadataResult,
  KVNamespaceListKey,
} from "../types.ts";

const INIT_SQL = `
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

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

/** Probability that a mutation triggers an expiry sweep. 1/128 keeps work amortized. */
const SWEEP_PROBABILITY_MASK = 0x7f;

export class KVNamespaceImpl implements KVNamespace {
  private db: Database;

  // Prepared statement cache - SQLite parses SQL each prepare() call,
  // so reusing Statement objects gives a large throughput win.
  private readonly stmtGet: Statement<{ value: Uint8Array }, [string]>;
  private readonly stmtGetWithMeta: Statement<{ value: Uint8Array; metadata: string | null }, [string]>;
  private readonly stmtPut: Statement<unknown, [string, Uint8Array, string | null, number | null]>;
  private readonly stmtDelete: Statement<unknown, [string]>;
  private readonly stmtSweep: Statement<unknown, []>;

  private writeCounter = 0;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);

    // Performance-oriented PRAGMAs:
    // - WAL mode: concurrent readers + single writer
    // - synchronous=NORMAL: safe on WAL, much faster than FULL
    // - cache_size negative = KB (here 16 MiB in-memory page cache)
    // - temp_store=MEMORY: temp tables and indices in RAM
    // - mmap_size: let SQLite memory-map the DB file for zero-copy reads
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.run("PRAGMA cache_size=-16384");
    this.db.run("PRAGMA temp_store=MEMORY");
    this.db.run("PRAGMA mmap_size=268435456");
    this.db.exec(INIT_SQL);

    // Cache all frequently-used prepared statements
    this.stmtGet = this.db.prepare(
      "SELECT value FROM kv_entries WHERE key = ? AND (expires_at IS NULL OR expires_at > unixepoch())",
    );
    this.stmtGetWithMeta = this.db.prepare(
      "SELECT value, metadata FROM kv_entries WHERE key = ? AND (expires_at IS NULL OR expires_at > unixepoch())",
    );
    this.stmtPut = this.db.prepare(
      "INSERT OR REPLACE INTO kv_entries (key, value, metadata, expires_at, updated_at) VALUES (?, ?, ?, ?, unixepoch())",
    );
    this.stmtDelete = this.db.prepare("DELETE FROM kv_entries WHERE key = ?");
    this.stmtSweep = this.db.prepare(
      "DELETE FROM kv_entries WHERE expires_at IS NOT NULL AND expires_at <= unixepoch()",
    );
  }

  async get(key: string, typeOrOptions?: string | Partial<KVNamespaceGetOptions<string>>): Promise<string | ArrayBuffer | ReadableStream | null | unknown> {
    const row = this.stmtGet.get(key);
    if (!row) return null;

    // Inline type resolution - avoid extra function call for the hot path
    const type = typeof typeOrOptions === "string"
      ? typeOrOptions
      : (typeOrOptions as KVNamespaceGetOptions<string>)?.type ?? "text";

    return this.deserializeValue(row.value, type);
  }

  async getWithMetadata<Metadata = unknown>(
    key: string,
    typeOrOptions?: string | Partial<KVNamespaceGetOptions<string>>,
  ): Promise<KVNamespaceGetWithMetadataResult<unknown, Metadata>> {
    const row = this.stmtGetWithMeta.get(key);

    if (!row) {
      return { value: null, metadata: null, cacheStatus: null };
    }

    const type = typeof typeOrOptions === "string"
      ? typeOrOptions
      : (typeOrOptions as KVNamespaceGetOptions<string>)?.type ?? "text";

    const value = this.deserializeValue(row.value, type);
    const metadata = row.metadata ? JSON.parse(row.metadata) as Metadata : null;

    return { value, metadata, cacheStatus: null };
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: KVNamespacePutOptions,
  ): Promise<void> {
    const data = await this.serializeValue(value);

    let expiresAt: number | null = null;
    if (options?.expiration) {
      expiresAt = options.expiration;
    } else if (options?.expirationTtl) {
      expiresAt = Math.floor(Date.now() / 1000) + options.expirationTtl;
    }

    const metadata = options?.metadata !== undefined && options?.metadata !== null
      ? JSON.stringify(options.metadata)
      : null;

    this.stmtPut.run(key, data, metadata, expiresAt);

    // Probabilistic sweep - amortizes cleanup work across many writes
    // instead of running on every read (which was expensive for reads).
    if ((++this.writeCounter & SWEEP_PROBABILITY_MASK) === 0) {
      this.stmtSweep.run();
    }
  }

  async delete(key: string): Promise<void> {
    this.stmtDelete.run(key);
  }

  async list<Metadata = unknown>(options?: KVNamespaceListOptions): Promise<KVNamespaceListResult<Metadata>> {
    // Sweep expired keys here since list-over-deleted is visible behavior.
    // This is still vastly cheaper than sweeping on every get.
    this.stmtSweep.run();

    const limit = options?.limit ?? 1000;
    const prefix = options?.prefix ?? null;
    const cursor = options?.cursor ?? null;

    // LIST has variable WHERE clauses so we build SQL dynamically, but we
    // can still avoid repeating allocations for the common no-filter case.
    let sql: string;
    let rows: Array<{ key: string; expires_at: number | null; metadata: string | null }>;

    if (!prefix && !cursor) {
      sql = "SELECT key, expires_at, metadata FROM kv_entries WHERE (expires_at IS NULL OR expires_at > unixepoch()) ORDER BY key ASC LIMIT ?";
      rows = this.db.query(sql).all(limit + 1) as typeof rows;
    } else {
      const parts: string[] = ["SELECT key, expires_at, metadata FROM kv_entries WHERE (expires_at IS NULL OR expires_at > unixepoch())"];
      const params: unknown[] = [];

      if (prefix) {
        parts.push("AND key LIKE ?");
        params.push(prefix + "%");
      }
      if (cursor) {
        parts.push("AND key > ?");
        params.push(Buffer.from(cursor, "base64").toString("utf-8"));
      }

      parts.push("ORDER BY key ASC LIMIT ?");
      params.push(limit + 1);

      sql = parts.join(" ");
      rows = this.db.query(sql).all(...params) as typeof rows;
    }

    const truncated = rows.length > limit;
    const resultRows = truncated ? rows.slice(0, limit) : rows;

    const keys: KVNamespaceListKey<Metadata>[] = new Array(resultRows.length);
    for (let i = 0; i < resultRows.length; i++) {
      const row = resultRows[i]!;
      const entry: KVNamespaceListKey<Metadata> = { name: row.key };
      if (row.expires_at) entry.expiration = row.expires_at;
      if (row.metadata) entry.metadata = JSON.parse(row.metadata) as Metadata;
      keys[i] = entry;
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
  }

  /** Force an immediate expiry sweep. Mostly used by tests. */
  sweepExpired(): void {
    this.stmtSweep.run();
  }

  close(): void {
    this.db.close();
  }

  private deserializeValue(buf: Uint8Array, type: string): unknown {
    switch (type) {
      case "text":
        return TEXT_DECODER.decode(buf);
      case "json":
        return JSON.parse(TEXT_DECODER.decode(buf));
      case "arrayBuffer":
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      case "stream": {
        // Make a copy so the stream consumer can't mutate the buffer we might retain.
        const bytes = new Uint8Array(buf);
        return new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
      }
      default:
        return TEXT_DECODER.decode(buf);
    }
  }

  private async serializeValue(value: string | ArrayBuffer | ArrayBufferView | ReadableStream): Promise<Uint8Array> {
    if (typeof value === "string") {
      return TEXT_ENCODER.encode(value);
    }
    if (value instanceof ArrayBuffer) {
      return new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (value instanceof ReadableStream) {
      const arrayBuf = await Bun.readableStreamToArrayBuffer(value);
      return new Uint8Array(arrayBuf);
    }
    return TEXT_ENCODER.encode(String(value));
  }
}

export function createKVNamespace(dataDir: string, namespaceId: string): KVNamespaceImpl {
  const safeNamespaceId = assertSafeResourceId(namespaceId, "KV namespace ID");
  const dbPath = path.join(dataDir, "kv", `${safeNamespaceId}.sqlite`);
  return new KVNamespaceImpl(dbPath);
}
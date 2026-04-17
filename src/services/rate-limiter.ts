import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";

const RATE_LIMIT_INIT_SQL = `
CREATE TABLE IF NOT EXISTS rate_limit_entries (
  limiter_id TEXT NOT NULL,
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (limiter_id, key, window_start)
);
`;

export interface RateLimitConfig {
  /** Maximum number of requests allowed per period */
  limit: number;
  /** Period length in seconds */
  period: number;
}

export interface RateLimitOptions {
  key: string;
}

export interface RateLimitResult {
  success: boolean;
}

export class RateLimiterImpl {
  private db: Database;
  private limiterId: string;
  private config: RateLimitConfig;

  constructor(db: Database, limiterId: string, config: RateLimitConfig) {
    this.db = db;
    this.limiterId = limiterId;
    this.config = config;
  }

  async limit(options: RateLimitOptions): Promise<RateLimitResult> {
    const now = Math.floor(Date.now() / 1000);
    const windowStart = Math.floor(now / this.config.period) * this.config.period;

    // Upsert: increment count for current window
    this.db.run(
      `INSERT INTO rate_limit_entries (limiter_id, key, window_start, count)
       VALUES (?, ?, ?, 1)
       ON CONFLICT (limiter_id, key, window_start) DO UPDATE SET count = count + 1`,
      [this.limiterId, options.key, windowStart],
    );

    // Read current count
    const row = this.db.query(
      "SELECT count FROM rate_limit_entries WHERE limiter_id = ? AND key = ? AND window_start = ?",
    ).get(this.limiterId, options.key, windowStart) as { count: number } | null;

    const count = row?.count ?? 0;
    return { success: count <= this.config.limit };
  }
}

export class RateLimiterStore {
  private db: Database;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(RATE_LIMIT_INIT_SQL);
  }

  createLimiter(limiterId: string, config: RateLimitConfig): RateLimiterImpl {
    return new RateLimiterImpl(this.db, limiterId, config);
  }

  /** Remove old window entries to prevent unbounded growth */
  cleanup(maxAgeSeconds: number = 3600): void {
    const cutoff = Math.floor(Date.now() / 1000) - maxAgeSeconds;
    this.db.run("DELETE FROM rate_limit_entries WHERE window_start < ?", [cutoff]);
  }

  close(): void {
    this.db.close();
  }
}

export function createRateLimiterStore(dataDir: string): RateLimiterStore {
  const dbPath = path.join(dataDir, "rate-limiter.sqlite");
  return new RateLimiterStore(dbPath);
}
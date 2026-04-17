import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";

const ANALYTICS_INIT_SQL = `
CREATE TABLE IF NOT EXISTS analytics_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset TEXT NOT NULL,
  index1 TEXT,
  doubles TEXT,
  blobs TEXT,
  timestamp INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_analytics_dataset_ts ON analytics_events(dataset, timestamp);
CREATE INDEX IF NOT EXISTS idx_analytics_index ON analytics_events(dataset, index1, timestamp);
`;

export interface AnalyticsEngineDataPoint {
  indexes?: (string | null)[];
  doubles?: number[];
  blobs?: (string | null)[];
}

export class AnalyticsEngineDatasetImpl {
  private db: Database;
  private datasetName: string;

  constructor(db: Database, datasetName: string) {
    this.db = db;
    this.datasetName = datasetName;
  }

  writeDataPoint(event?: AnalyticsEngineDataPoint): void {
    const index1 = event?.indexes?.[0] ?? null;
    const doubles = event?.doubles ? JSON.stringify(event.doubles) : null;
    const blobs = event?.blobs ? JSON.stringify(event.blobs) : null;

    this.db.run(
      "INSERT INTO analytics_events (dataset, index1, doubles, blobs) VALUES (?, ?, ?, ?)",
      [this.datasetName, index1, doubles, blobs],
    );
  }
}

export interface AnalyticsQueryOptions {
  index?: string;
  since?: number; // Unix timestamp
  until?: number; // Unix timestamp
  limit?: number;
}

export interface AnalyticsEvent {
  id: number;
  dataset: string;
  index1: string | null;
  doubles: number[] | null;
  blobs: (string | null)[] | null;
  timestamp: number;
}

export class AnalyticsEngineStore {
  private db: Database;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(ANALYTICS_INIT_SQL);
  }

  createDataset(name: string): AnalyticsEngineDatasetImpl {
    return new AnalyticsEngineDatasetImpl(this.db, name);
  }

  query(dataset: string, options?: AnalyticsQueryOptions): AnalyticsEvent[] {
    let sql = "SELECT id, dataset, index1, doubles, blobs, timestamp FROM analytics_events WHERE dataset = ?";
    const params: unknown[] = [dataset];

    if (options?.index !== undefined) {
      sql += " AND index1 = ?";
      params.push(options.index);
    }
    if (options?.since !== undefined) {
      sql += " AND timestamp >= ?";
      params.push(options.since);
    }
    if (options?.until !== undefined) {
      sql += " AND timestamp <= ?";
      params.push(options.until);
    }

    sql += " ORDER BY timestamp DESC";

    if (options?.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(options.limit);
    }

    const rows = this.db.query(sql).all(...params) as Array<{
      id: number; dataset: string; index1: string | null;
      doubles: string | null; blobs: string | null; timestamp: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      dataset: row.dataset,
      index1: row.index1,
      doubles: row.doubles ? JSON.parse(row.doubles) : null,
      blobs: row.blobs ? JSON.parse(row.blobs) : null,
      timestamp: row.timestamp,
    }));
  }

  /** Remove events older than maxAgeDays */
  cleanup(maxAgeDays: number = 90): number {
    const cutoff = Math.floor(Date.now() / 1000) - (maxAgeDays * 24 * 60 * 60);
    const result = this.db.run("DELETE FROM analytics_events WHERE timestamp <= ?", [cutoff]);
    return result.changes;
  }

  close(): void {
    this.db.close();
  }
}

export function createAnalyticsEngineStore(dataDir: string): AnalyticsEngineStore {
  const dbPath = path.join(dataDir, "analytics-engine.sqlite");
  return new AnalyticsEngineStore(dbPath);
}
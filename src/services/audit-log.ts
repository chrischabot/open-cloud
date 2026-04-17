import { Database } from "bun:sqlite";
import { createLogger } from "../logging.ts";

const logger = createLogger("audit-log");

const AUDIT_INIT_SQL = `
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
  action TEXT NOT NULL,
  actor TEXT,
  target TEXT,
  details TEXT,
  source_ip TEXT,
  success INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(target);
`;

export interface AuditEvent {
  /** Action name, e.g. "worker.deploy", "worker.remove", "secret.put", "backup.create" */
  action: string;
  /** Identifier of the actor performing the action (e.g. token name, user id) */
  actor?: string;
  /** Target resource identifier (e.g. worker id, secret name) */
  target?: string;
  /** Optional structured details (JSON-serialized) */
  details?: Record<string, unknown>;
  /** Source IP if applicable */
  sourceIp?: string;
  /** Whether the action succeeded; defaults to true */
  success?: boolean;
}

export interface AuditLogEntry extends AuditEvent {
  id: number;
  timestamp: number;
  success: boolean;
}

export interface AuditQueryOptions {
  /** Filter by action name (exact match) */
  action?: string;
  /** Filter by target resource */
  target?: string;
  /** Filter by actor */
  actor?: string;
  /** Only events at or after this Unix timestamp */
  since?: number;
  /** Only events at or before this Unix timestamp */
  until?: number;
  /** Maximum number of events to return */
  limit?: number;
  /** Skip this many events (for pagination) */
  offset?: number;
}

export class AuditLog {
  constructor(private readonly db: Database) {
    this.db.exec(AUDIT_INIT_SQL);
  }

  /**
   * Record an audit event. This is a fire-and-forget operation that should
   * never throw - audit log failures must not block the underlying operation.
   */
  record(event: AuditEvent): void {
    try {
      this.db.run(
        `INSERT INTO audit_log (action, actor, target, details, source_ip, success)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          event.action,
          event.actor ?? null,
          event.target ?? null,
          event.details ? JSON.stringify(event.details) : null,
          event.sourceIp ?? null,
          (event.success ?? true) ? 1 : 0,
        ],
      );
    } catch (error) {
      // Never let audit logging fail the underlying operation
      logger.error("audit_record_failed", { event, error });
    }
  }

  /** Query audit events, sorted newest-first. */
  query(options: AuditQueryOptions = {}): AuditLogEntry[] {
    let sql = "SELECT id, timestamp, action, actor, target, details, source_ip, success FROM audit_log WHERE 1=1";
    const params: unknown[] = [];

    if (options.action !== undefined) {
      sql += " AND action = ?";
      params.push(options.action);
    }

    if (options.target !== undefined) {
      sql += " AND target = ?";
      params.push(options.target);
    }

    if (options.actor !== undefined) {
      sql += " AND actor = ?";
      params.push(options.actor);
    }

    if (options.since !== undefined) {
      sql += " AND timestamp >= ?";
      params.push(options.since);
    }

    if (options.until !== undefined) {
      sql += " AND timestamp <= ?";
      params.push(options.until);
    }

    sql += " ORDER BY id DESC";

    // SQLite requires LIMIT to appear before OFFSET. When the caller provides
    // offset without limit, we emit `LIMIT -1` which SQLite treats as unlimited.
    // This makes `query({ offset: n })` valid SQL.
    if (options.limit !== undefined && options.offset !== undefined) {
      sql += " LIMIT ? OFFSET ?";
      params.push(options.limit, options.offset);
    } else if (options.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(options.limit);
    } else if (options.offset !== undefined) {
      sql += " LIMIT -1 OFFSET ?";
      params.push(options.offset);
    }

    const rows = this.db.query(sql).all(...params) as Array<{
      id: number;
      timestamp: number;
      action: string;
      actor: string | null;
      target: string | null;
      details: string | null;
      source_ip: string | null;
      success: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      action: row.action,
      actor: row.actor ?? undefined,
      target: row.target ?? undefined,
      details: row.details ? JSON.parse(row.details) : undefined,
      sourceIp: row.source_ip ?? undefined,
      success: row.success === 1,
    }));
  }

  /** Count audit events matching the query options. */
  count(options: AuditQueryOptions = {}): number {
    let sql = "SELECT COUNT(*) as count FROM audit_log WHERE 1=1";
    const params: unknown[] = [];

    if (options.action !== undefined) {
      sql += " AND action = ?";
      params.push(options.action);
    }
    if (options.target !== undefined) {
      sql += " AND target = ?";
      params.push(options.target);
    }
    if (options.actor !== undefined) {
      sql += " AND actor = ?";
      params.push(options.actor);
    }
    if (options.since !== undefined) {
      sql += " AND timestamp >= ?";
      params.push(options.since);
    }
    if (options.until !== undefined) {
      sql += " AND timestamp <= ?";
      params.push(options.until);
    }

    const row = this.db.query(sql).get(...params) as { count: number };
    return row.count;
  }

  /** Delete audit events older than the specified retention period (days). */
  prune(retentionDays: number): number {
    const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 24 * 60 * 60;
    const result = this.db.run("DELETE FROM audit_log WHERE timestamp < ?", [cutoff]);
    return result.changes;
  }
}

export function createAuditLog(db: Database): AuditLog {
  return new AuditLog(db);
}
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import { createLogger } from "../logging.ts";

const logger = createLogger("cron-scheduler");

const CRON_INIT_SQL = `
CREATE TABLE IF NOT EXISTS cron_jobs (
  worker_id TEXT NOT NULL,
  cron TEXT NOT NULL,
  last_run INTEGER,
  PRIMARY KEY (worker_id, cron)
);
`;

function parseCronField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();

  for (const part of field.split(",")) {
    const trimmed = part.trim();

    if (trimmed === "*") {
      for (let i = min; i <= max; i++) values.add(i);
    } else if (trimmed.includes("/")) {
      const [base, stepStr] = trimmed.split("/");
      const step = parseInt(stepStr!, 10);
      if (isNaN(step) || step <= 0) throw new Error(`Invalid step value: ${stepStr}`);

      let start: number;
      if (base === "*") {
        start = min;
      } else {
        start = parseInt(base!, 10);
        if (isNaN(start)) throw new Error(`Invalid base value: ${base}`);
        if (start < min || start > max) throw new Error(`Step base ${start} out of bounds [${min}-${max}]`);
      }

      for (let i = start; i <= max; i += step) {
        if (i >= min) values.add(i);
      }
    } else if (trimmed.includes("-")) {
      const [fromStr, toStr] = trimmed.split("-");
      const from = parseInt(fromStr!, 10);
      const to = parseInt(toStr!, 10);
      if (isNaN(from) || isNaN(to)) throw new Error(`Invalid range: ${trimmed}`);
      if (from < min || to > max) throw new Error(`Range ${trimmed} out of bounds [${min}-${max}]`);
      for (let i = from; i <= to; i++) values.add(i);
    } else {
      const val = parseInt(trimmed, 10);
      if (isNaN(val)) throw new Error(`Invalid value: ${trimmed}`);
      if (val < min || val > max) throw new Error(`Value ${val} out of bounds [${min}-${max}]`);
      values.add(val);
    }
  }

  return values;
}

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domUnrestricted: boolean;
  dowUnrestricted: boolean;
}

export function parseCron(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Invalid cron expression: "${expression}" (expected 5 fields)`);
  }

  const domField = parts[2]!;
  const dowField = parts[4]!;

  return {
    minutes: parseCronField(parts[0]!, 0, 59),
    hours: parseCronField(parts[1]!, 0, 23),
    daysOfMonth: parseCronField(domField, 1, 31),
    months: parseCronField(parts[3]!, 1, 12),
    daysOfWeek: parseCronField(dowField, 0, 6),
    domUnrestricted: domField.trim() === "*",
    dowUnrestricted: dowField.trim() === "*",
  };
}

export function matchesCron(parsed: ParsedCron, date: Date): boolean {
  if (!parsed.minutes.has(date.getMinutes())) return false;
  if (!parsed.hours.has(date.getHours())) return false;
  if (!parsed.months.has(date.getMonth() + 1)) return false;

  const domMatch = parsed.daysOfMonth.has(date.getDate());
  const dowMatch = parsed.daysOfWeek.has(date.getDay());

  if (parsed.domUnrestricted && parsed.dowUnrestricted) {
    return true;
  } else if (!parsed.domUnrestricted && !parsed.dowUnrestricted) {
    return domMatch || dowMatch;
  } else if (parsed.domUnrestricted) {
    return dowMatch;
  } else {
    return domMatch;
  }
}

export function computeNextRun(expression: string, after: Date = new Date()): Date {
  const parsed = parseCron(expression);
  const candidate = new Date(after);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  const maxAttempts = 366 * 24 * 60;
  for (let i = 0; i < maxAttempts; i++) {
    if (matchesCron(parsed, candidate)) return candidate;
    candidate.setMinutes(candidate.getMinutes() + 1);
  }

  throw new Error(`No matching time found for cron "${expression}" within 1 year`);
}

export type CronDispatchFn = (workerId: string, cron: string) => Promise<void>;

interface CronEntry {
  workerId: string;
  cron: string;
  parsed: ParsedCron;
  lastRun: number | null;
}

interface StartPollingOptions {
  loadPersistedEntries?: boolean;
}

export class CronScheduler {
  private db: Database;
  private entries = new Map<string, CronEntry>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private dispatchFn: CronDispatchFn | null = null;
  private pollIntervalMs: number;

  constructor(dbPath: string, pollIntervalMs: number = 1000) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(CRON_INIT_SQL);
    this.pollIntervalMs = pollIntervalMs;
  }

  register(workerId: string, cron: string): void {
    const parsed = parseCron(cron);
    const key = `${workerId}:${cron}`;

    this.db.run("INSERT OR IGNORE INTO cron_jobs (worker_id, cron) VALUES (?, ?)", [workerId, cron]);

    const row = this.db.query(
      "SELECT last_run FROM cron_jobs WHERE worker_id = ? AND cron = ?",
    ).get(workerId, cron) as { last_run: number | null } | null;

    this.entries.set(key, { workerId, cron, parsed, lastRun: row?.last_run ?? null });
    logger.info("cron_registered", { workerId, cron });
  }

  unregister(workerId: string, cron: string): void {
    this.entries.delete(`${workerId}:${cron}`);
    this.db.run("DELETE FROM cron_jobs WHERE worker_id = ? AND cron = ?", [workerId, cron]);
  }

  unregisterAll(workerId: string): void {
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.workerId === workerId) this.entries.delete(key);
    }
    this.db.run("DELETE FROM cron_jobs WHERE worker_id = ?", [workerId]);
  }

  startPolling(dispatchFn: CronDispatchFn, options: StartPollingOptions = {}): void {
    if (this.pollTimer) return;
    this.dispatchFn = dispatchFn;

    if (options.loadPersistedEntries ?? true) {
      const rows = this.db.query("SELECT worker_id, cron, last_run FROM cron_jobs").all() as Array<{
        worker_id: string; cron: string; last_run: number | null;
      }>;
      for (const row of rows) {
        const key = `${row.worker_id}:${row.cron}`;
        if (!this.entries.has(key)) {
          try {
            this.entries.set(key, {
              workerId: row.worker_id,
              cron: row.cron,
              parsed: parseCron(row.cron),
              lastRun: row.last_run,
            });
          } catch {
            logger.warn("cron_invalid_expression", { workerId: row.worker_id, cron: row.cron });
          }
        }
      }
    }

    this.pollTimer = setInterval(() => { void this.tick(); }, this.pollIntervalMs);
    logger.info("cron_scheduler_started", { entries: this.entries.size });
  }

  stopPolling(): void {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
  }

  getEntries(): Array<{ workerId: string; cron: string; lastRun: number | null }> {
    return Array.from(this.entries.values()).map((e) => ({
      workerId: e.workerId, cron: e.cron, lastRun: e.lastRun,
    }));
  }

  private async tick(): Promise<void> {
    if (!this.dispatchFn) return;
    const now = new Date();
    const nowMinute = new Date(now);
    nowMinute.setSeconds(0, 0);
    const nowMs = nowMinute.getTime();

    for (const entry of this.entries.values()) {
      if (entry.lastRun !== null && entry.lastRun >= nowMs) continue;
      if (matchesCron(entry.parsed, nowMinute)) {
        entry.lastRun = nowMs;
        this.db.run("UPDATE cron_jobs SET last_run = ? WHERE worker_id = ? AND cron = ?",
          [nowMs, entry.workerId, entry.cron]);
        try {
          await this.dispatchFn(entry.workerId, entry.cron);
        } catch (error) {
          logger.error("cron_dispatch_failed", { workerId: entry.workerId, cron: entry.cron, error });
        }
      }
    }
  }

  close(): void {
    this.stopPolling();
    this.db.close();
  }
}

export function createCronScheduler(dataDir: string, pollIntervalMs?: number): CronScheduler {
  const dbPath = path.join(dataDir, "cron-scheduler.sqlite");
  return new CronScheduler(dbPath, pollIntervalMs);
}
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import { createLogger } from "../logging.ts";

const logger = createLogger("workflows");

const WORKFLOW_INIT_SQL = `
CREATE TABLE IF NOT EXISTS workflow_instances (
  id TEXT PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  input TEXT,
  output TEXT,
  error TEXT,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS workflow_steps (
  instance_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  error TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  PRIMARY KEY (instance_id, step_name)
);
CREATE INDEX IF NOT EXISTS idx_workflow_status ON workflow_instances(workflow_name, status);
`;

export type WorkflowStatus = "running" | "completed" | "failed" | "paused" | "terminated";

export interface WorkflowEvent<T = unknown> {
  payload: T;
  timestamp: Date;
}

class WorkflowSleepSentinel extends Error {
  constructor(readonly stepName: string, readonly durationMs: number) {
    super(`Workflow sleep: ${stepName}`);
    this.name = "WorkflowSleepSentinel";
  }
}

/** Thrown inside step.do when the workflow has been terminated mid-execution */
class WorkflowTerminatedError extends Error {
  constructor() {
    super("Workflow terminated");
    this.name = "WorkflowTerminatedError";
  }
}

export interface WorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
}

export interface WorkflowInstanceInfo {
  id: string;
  workflowName: string;
  status: WorkflowStatus;
  input: unknown;
  output: unknown;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

function parseDuration(duration: string | number): number {
  if (typeof duration === "number") return duration;
  const match = duration.match(/^(\d+)\s*(ms|s|sec|second|seconds|m|min|minute|minutes|h|hour|hours|d|day|days)$/i);
  if (!match) throw new Error(`Invalid duration: ${duration}`);
  const value = parseInt(match[1]!, 10);
  const unit = match[2]!.toLowerCase();
  switch (unit) {
    case "ms": return value;
    case "s": case "sec": case "second": case "seconds": return value * 1000;
    case "m": case "min": case "minute": case "minutes": return value * 60 * 1000;
    case "h": case "hour": case "hours": return value * 60 * 60 * 1000;
    case "d": case "day": case "days": return value * 24 * 60 * 60 * 1000;
    default: throw new Error(`Unknown time unit: ${unit}`);
  }
}

export class WorkflowEngine {
  private db: Database;
  private workflows = new Map<string, (event: WorkflowEvent, step: WorkflowStep) => Promise<unknown>>();
  private sleepTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Set of instance IDs that have been terminated — checked before state transitions */
  private terminatedInstances = new Set<string>();

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(WORKFLOW_INIT_SQL);
  }

  registerWorkflow(
    name: string,
    handler: (event: WorkflowEvent, step: WorkflowStep) => Promise<unknown>,
  ): void {
    this.workflows.set(name, handler);
  }

  async create(workflowName: string, input?: unknown): Promise<string> {
    const handler = this.workflows.get(workflowName);
    if (!handler) throw new Error(`Unknown workflow: ${workflowName}`);

    const id = crypto.randomUUID();
    this.db.run(
      "INSERT INTO workflow_instances (id, workflow_name, status, input) VALUES (?, ?, 'running', ?)",
      [id, workflowName, input !== undefined ? JSON.stringify(input) : null],
    );

    logger.info("workflow_created", { id, workflowName });
    void this.executeWorkflow(id);
    return id;
  }

  getInstance(id: string): WorkflowInstanceInfo | null {
    const row = this.db.query(
      "SELECT id, workflow_name, status, input, output, error, created_at, updated_at FROM workflow_instances WHERE id = ?",
    ).get(id) as {
      id: string; workflow_name: string; status: string; input: string | null;
      output: string | null; error: string | null; created_at: number; updated_at: number;
    } | null;

    if (!row) return null;

    return {
      id: row.id,
      workflowName: row.workflow_name,
      status: row.status as WorkflowStatus,
      input: row.input ? JSON.parse(row.input) : null,
      output: row.output ? JSON.parse(row.output) : null,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listInstances(workflowName?: string, status?: WorkflowStatus): WorkflowInstanceInfo[] {
    let sql = "SELECT id, workflow_name, status, input, output, error, created_at, updated_at FROM workflow_instances WHERE 1=1";
    const params: unknown[] = [];

    if (workflowName) { sql += " AND workflow_name = ?"; params.push(workflowName); }
    if (status) { sql += " AND status = ?"; params.push(status); }
    sql += " ORDER BY created_at DESC";

    const rows = this.db.query(sql).all(...params) as Array<{
      id: string; workflow_name: string; status: string; input: string | null;
      output: string | null; error: string | null; created_at: number; updated_at: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      workflowName: row.workflow_name,
      status: row.status as WorkflowStatus,
      input: row.input ? JSON.parse(row.input) : null,
      output: row.output ? JSON.parse(row.output) : null,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async terminate(id: string): Promise<void> {
    // Mark as terminated in-memory so any in-flight execution will see it
    this.terminatedInstances.add(id);

    const timer = this.sleepTimers.get(id);
    if (timer) { clearTimeout(timer); this.sleepTimers.delete(id); }

    this.db.run(
      "UPDATE workflow_instances SET status = 'terminated', updated_at = unixepoch() WHERE id = ?",
      [id],
    );
    logger.info("workflow_terminated", { id });
  }

  async resume(id: string): Promise<void> {
    const instance = this.getInstance(id);
    if (!instance) throw new Error(`Workflow instance not found: ${id}`);
    if (instance.status !== "paused") throw new Error(`Cannot resume workflow in status: ${instance.status}`);

    // Clear any termination flag if the instance is being explicitly resumed
    this.terminatedInstances.delete(id);

    this.db.run(
      "UPDATE workflow_instances SET status = 'running', updated_at = unixepoch() WHERE id = ?",
      [id],
    );

    void this.executeWorkflow(id);
  }

  /** Check if an instance has been terminated (in-memory flag or DB status) */
  private isTerminated(id: string): boolean {
    if (this.terminatedInstances.has(id)) return true;

    const row = this.db.query(
      "SELECT status FROM workflow_instances WHERE id = ?",
    ).get(id) as { status: string } | null;

    return row?.status === "terminated";
  }

  /**
   * Safely transition instance status. Returns false if the instance was
   * terminated (either in-memory or in DB), preventing status overwrite.
   */
  private transitionStatus(id: string, newStatus: WorkflowStatus, extra?: { output?: string; error?: string }): boolean {
    if (this.isTerminated(id)) return false;

    const sets = ["status = ?", "updated_at = unixepoch()"];
    const params: unknown[] = [newStatus];

    if (extra?.output !== undefined) { sets.push("output = ?"); params.push(extra.output); }
    if (extra?.error !== undefined) { sets.push("error = ?"); params.push(extra.error); }

    params.push(id);
    this.db.run(
      `UPDATE workflow_instances SET ${sets.join(", ")} WHERE id = ? AND status != 'terminated'`,
      params,
    );

    return true;
  }

  private async executeWorkflow(id: string): Promise<void> {
    if (this.isTerminated(id)) return;

    const instance = this.getInstance(id);
    if (!instance || instance.status !== "running") return;

    const handler = this.workflows.get(instance.workflowName);
    if (!handler) {
      this.transitionStatus(id, "failed", { error: `Unknown workflow: ${instance.workflowName}` });
      return;
    }

    const step = this.createStep(id);
    const event: WorkflowEvent = {
      payload: instance.input,
      timestamp: new Date(instance.createdAt * 1000),
    };

    try {
      const output = await handler(event, step);

      // Guard: don't overwrite if terminated during execution
      if (this.isTerminated(id)) return;

      this.transitionStatus(id, "completed", {
        output: output !== undefined ? JSON.stringify(output) : undefined,
      });
      logger.info("workflow_completed", { id });
    } catch (error) {
      // Guard: don't overwrite if terminated during execution
      if (this.isTerminated(id)) return;

      if (error instanceof WorkflowTerminatedError) {
        // Terminated during step execution — status already set by terminate()
        return;
      }

      if (error instanceof WorkflowSleepSentinel) {
        if (!this.transitionStatus(id, "paused")) return;

        const timer = setTimeout(() => {
          this.sleepTimers.delete(id);

          if (this.isTerminated(id)) return;

          this.db.run(
            "UPDATE workflow_steps SET status = 'completed', completed_at = unixepoch() WHERE instance_id = ? AND step_name = ?",
            [id, error.stepName],
          );

          if (!this.transitionStatus(id, "running")) return;

          void this.executeWorkflow(id);
        }, error.durationMs);

        this.sleepTimers.set(id, timer);
        logger.info("workflow_sleeping", { id, stepName: error.stepName, durationMs: error.durationMs });
      } else {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.transitionStatus(id, "failed", { error: errorMessage });
        logger.error("workflow_failed", { id, error });
      }
    }
  }

  private createStep(instanceId: string): WorkflowStep {
    return {
      do: async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
        // Check termination before starting
        if (this.isTerminated(instanceId)) throw new WorkflowTerminatedError();

        // Check if step already completed (replay)
        const existing = this.db.query(
          "SELECT status, result FROM workflow_steps WHERE instance_id = ? AND step_name = ?",
        ).get(instanceId, name) as { status: string; result: string | null } | null;

        if (existing?.status === "completed") {
          return existing.result ? JSON.parse(existing.result) : undefined;
        }

        this.db.run(
          "INSERT OR REPLACE INTO workflow_steps (instance_id, step_name, status, started_at) VALUES (?, ?, 'running', unixepoch())",
          [instanceId, name],
        );

        try {
          const result = await callback();

          // Check termination after callback completes
          if (this.isTerminated(instanceId)) throw new WorkflowTerminatedError();

          this.db.run(
            "UPDATE workflow_steps SET status = 'completed', result = ?, completed_at = unixepoch() WHERE instance_id = ? AND step_name = ?",
            [result !== undefined ? JSON.stringify(result) : null, instanceId, name],
          );
          return result;
        } catch (error) {
          if (error instanceof WorkflowTerminatedError) throw error;

          const errorMessage = error instanceof Error ? error.message : String(error);
          this.db.run(
            "UPDATE workflow_steps SET status = 'failed', error = ?, completed_at = unixepoch() WHERE instance_id = ? AND step_name = ?",
            [errorMessage, instanceId, name],
          );
          throw error;
        }
      },

      sleep: async (name: string, duration: string | number): Promise<void> => {
        if (this.isTerminated(instanceId)) throw new WorkflowTerminatedError();

        const existing = this.db.query(
          "SELECT status FROM workflow_steps WHERE instance_id = ? AND step_name = ?",
        ).get(instanceId, name) as { status: string } | null;

        if (existing?.status === "completed") return;

        const durationMs = parseDuration(duration);
        this.db.run(
          "INSERT OR REPLACE INTO workflow_steps (instance_id, step_name, status, started_at) VALUES (?, ?, 'sleeping', unixepoch())",
          [instanceId, name],
        );

        throw new WorkflowSleepSentinel(name, durationMs);
      },
    };
  }

  close(): void {
    for (const timer of this.sleepTimers.values()) clearTimeout(timer);
    this.sleepTimers.clear();
    this.terminatedInstances.clear();
    this.db.close();
  }
}

export function createWorkflowEngine(dataDir: string): WorkflowEngine {
  const dbPath = path.join(dataDir, "workflows.sqlite");
  return new WorkflowEngine(dbPath);
}
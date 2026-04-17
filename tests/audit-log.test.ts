import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createAuditLog, AuditLog } from "../src/services/audit-log.ts";

let db: Database;
let log: AuditLog;

beforeEach(() => {
  db = new Database(":memory:");
  log = createAuditLog(db);
});

afterEach(() => {
  db.close();
});

describe("AuditLog Recording", () => {
  test("records a basic event", () => {
    log.record({ action: "worker.deploy", target: "my-worker" });
    const events = log.query();
    expect(events).toHaveLength(1);
    expect(events[0]!.action).toBe("worker.deploy");
    expect(events[0]!.target).toBe("my-worker");
    expect(events[0]!.success).toBe(true);
  });

  test("records an event with all fields", () => {
    log.record({
      action: "secret.put",
      actor: "admin-token",
      target: "API_KEY",
      details: { workerId: "w1", length: 32 },
      sourceIp: "127.0.0.1",
      success: true,
    });

    const events = log.query();
    expect(events).toHaveLength(1);
    expect(events[0]!.actor).toBe("admin-token");
    expect(events[0]!.details).toEqual({ workerId: "w1", length: 32 });
    expect(events[0]!.sourceIp).toBe("127.0.0.1");
  });

  test("records failed events", () => {
    log.record({ action: "worker.deploy", target: "bad-worker", success: false });
    const events = log.query();
    expect(events[0]!.success).toBe(false);
  });

  test("audit recording never throws on db error", () => {
    db.close();
    // Should not throw even though DB is closed
    expect(() => log.record({ action: "test" })).not.toThrow();
    db = new Database(":memory:");
    log = createAuditLog(db);
  });
});

describe("AuditLog Querying", () => {
  beforeEach(() => {
    log.record({ action: "worker.deploy", target: "worker-a", actor: "admin" });
    log.record({ action: "worker.deploy", target: "worker-b", actor: "admin" });
    log.record({ action: "worker.remove", target: "worker-a", actor: "admin" });
    log.record({ action: "secret.put", target: "TOKEN", actor: "user1" });
    log.record({ action: "backup.create", actor: "admin" });
  });

  test("returns all events newest-first", () => {
    const events = log.query();
    expect(events).toHaveLength(5);
    expect(events[0]!.action).toBe("backup.create");
    expect(events[4]!.action).toBe("worker.deploy");
  });

  test("filters by action", () => {
    const deploys = log.query({ action: "worker.deploy" });
    expect(deploys).toHaveLength(2);
    expect(deploys.every((e) => e.action === "worker.deploy")).toBe(true);
  });

  test("filters by target", () => {
    const workerA = log.query({ target: "worker-a" });
    expect(workerA).toHaveLength(2);
    expect(workerA.every((e) => e.target === "worker-a")).toBe(true);
  });

  test("filters by actor", () => {
    const user1 = log.query({ actor: "user1" });
    expect(user1).toHaveLength(1);
    expect(user1[0]!.action).toBe("secret.put");
  });

  test("respects limit", () => {
    const first2 = log.query({ limit: 2 });
    expect(first2).toHaveLength(2);
  });

  test("respects offset (pagination)", () => {
    const page1 = log.query({ limit: 2, offset: 0 });
    const page2 = log.query({ limit: 2, offset: 2 });
    const page3 = log.query({ limit: 2, offset: 4 });

    expect(page1).toHaveLength(2);
    expect(page2).toHaveLength(2);
    expect(page3).toHaveLength(1);

    // No overlap
    const ids = new Set([page1, page2, page3].flat().map((e) => e.id));
    expect(ids.size).toBe(5);
  });

  test("offset-only (no limit) returns events from offset to end", () => {
    const skipFirst = log.query({ offset: 1 });
    expect(skipFirst).toHaveLength(4);

    const all = log.query();
    expect(skipFirst[0]!.id).toBe(all[1]!.id);
  });

  test("filters by time range", () => {
    const now = Math.floor(Date.now() / 1000);
    const recent = log.query({ since: now - 60 });
    expect(recent.length).toBeGreaterThan(0);

    const past = log.query({ until: now - 3600 });
    expect(past).toHaveLength(0);
  });

  test("combines multiple filters", () => {
    const result = log.query({ action: "worker.deploy", actor: "admin" });
    expect(result).toHaveLength(2);
    expect(result.every((e) => e.action === "worker.deploy" && e.actor === "admin")).toBe(true);
  });
});

describe("AuditLog Counting", () => {
  test("counts all events", () => {
    log.record({ action: "test1" });
    log.record({ action: "test2" });
    log.record({ action: "test3" });
    expect(log.count()).toBe(3);
  });

  test("counts with filter", () => {
    log.record({ action: "deploy", target: "a" });
    log.record({ action: "deploy", target: "b" });
    log.record({ action: "remove", target: "a" });

    expect(log.count({ action: "deploy" })).toBe(2);
    expect(log.count({ target: "a" })).toBe(2);
    expect(log.count({ action: "deploy", target: "b" })).toBe(1);
  });
});

describe("AuditLog Pruning", () => {
  test("prune removes old events", () => {
    log.record({ action: "old" });
    log.record({ action: "old" });

    // Backdate them by 10 days
    const tenDaysAgo = Math.floor(Date.now() / 1000) - 10 * 24 * 60 * 60;
    db.run("UPDATE audit_log SET timestamp = ?", [tenDaysAgo]);

    log.record({ action: "recent" });

    expect(log.count()).toBe(3);

    const deleted = log.prune(7);
    expect(deleted).toBe(2);
    expect(log.count()).toBe(1);
    expect(log.query()[0]!.action).toBe("recent");
  });

  test("prune preserves recent events", () => {
    log.record({ action: "test" });
    const deleted = log.prune(7);
    expect(deleted).toBe(0);
    expect(log.count()).toBe(1);
  });
});
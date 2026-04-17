import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { parseCron, matchesCron, computeNextRun, createCronScheduler, CronScheduler } from "../src/services/cron-scheduler.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-cron";

describe("Cron Expression Parser", () => {
  test("parses * (every value)", () => {
    const parsed = parseCron("* * * * *");
    expect(parsed.minutes.size).toBe(60);
    expect(parsed.hours.size).toBe(24);
    expect(parsed.domUnrestricted).toBe(true);
    expect(parsed.dowUnrestricted).toBe(true);
  });

  test("parses exact values", () => {
    const parsed = parseCron("30 14 * * *");
    expect(parsed.minutes.has(30)).toBe(true);
    expect(parsed.minutes.size).toBe(1);
    expect(parsed.hours.has(14)).toBe(true);
  });

  test("parses */N step values", () => {
    const parsed = parseCron("*/15 * * * *");
    expect(Array.from(parsed.minutes).sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
  });

  test("parses ranges N-M", () => {
    const parsed = parseCron("0 9-17 * * *");
    expect(parsed.hours.size).toBe(9);
    expect(parsed.hours.has(9)).toBe(true);
    expect(parsed.hours.has(17)).toBe(true);
  });

  test("parses comma-separated lists", () => {
    const parsed = parseCron("0 0 1,15 * *");
    expect(Array.from(parsed.daysOfMonth).sort((a, b) => a - b)).toEqual([1, 15]);
    expect(parsed.domUnrestricted).toBe(false);
  });

  test("parses day-of-week", () => {
    const parsed = parseCron("0 0 * * 1-5");
    expect(parsed.daysOfWeek.size).toBe(5);
    expect(parsed.dowUnrestricted).toBe(false);
  });

  test("throws on invalid expression", () => {
    expect(() => parseCron("invalid")).toThrow("expected 5 fields");
  });

  test("throws on out-of-range values", () => {
    expect(() => parseCron("60 * * * *")).toThrow("out of bounds");
    expect(() => parseCron("* 25 * * *")).toThrow("out of bounds");
  });

  test("matchesCron with both DOM and DOW unrestricted", () => {
    const parsed = parseCron("30 14 * * *");
    const matching = new Date(2026, 3, 15, 14, 30, 0);
    expect(matchesCron(parsed, matching)).toBe(true);
  });

  test("matchesCron uses OR semantics when both DOM and DOW are restricted", () => {
    // "0 0 15 * 1" = midnight on the 15th OR on Mondays
    const parsed = parseCron("0 0 15 * 1");
    expect(parsed.domUnrestricted).toBe(false);
    expect(parsed.dowUnrestricted).toBe(false);

    // April 15, 2026 is a Wednesday (day 3) — matches DOM but not DOW
    const dom15 = new Date(2026, 3, 15, 0, 0, 0);
    expect(matchesCron(parsed, dom15)).toBe(true); // OR: DOM matches

    // April 13, 2026 is a Monday (day 1) — matches DOW but not DOM
    const monday = new Date(2026, 3, 13, 0, 0, 0);
    expect(matchesCron(parsed, monday)).toBe(true); // OR: DOW matches

    // April 14, 2026 is a Tuesday, not the 15th — matches neither
    const tuesday14 = new Date(2026, 3, 14, 0, 0, 0);
    expect(matchesCron(parsed, tuesday14)).toBe(false);
  });

  test("matchesCron with only DOW restricted uses DOW only", () => {
    const parsed = parseCron("0 0 * * 5"); // Fridays only
    // April 17, 2026 is a Friday
    expect(matchesCron(parsed, new Date(2026, 3, 17, 0, 0, 0))).toBe(true);
    // April 18, 2026 is a Saturday
    expect(matchesCron(parsed, new Date(2026, 3, 18, 0, 0, 0))).toBe(false);
  });

  test("matchesCron with only DOM restricted uses DOM only", () => {
    const parsed = parseCron("0 0 1 * *"); // 1st of every month
    expect(matchesCron(parsed, new Date(2026, 0, 1, 0, 0, 0))).toBe(true);
    expect(matchesCron(parsed, new Date(2026, 0, 2, 0, 0, 0))).toBe(false);
  });

  test("computeNextRun finds next matching time", () => {
    const after = new Date(2026, 0, 1, 0, 0, 0);
    const next = computeNextRun("30 14 * * *", after);
    expect(next.getHours()).toBe(14);
    expect(next.getMinutes()).toBe(30);
  });
});

describe("Cron Scheduler", () => {
  let scheduler: CronScheduler;

  beforeEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    scheduler = createCronScheduler(TEST_DIR, 100);
  });

  afterEach(() => {
    scheduler?.close();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  test("register and list entries", () => {
    scheduler.register("worker-1", "*/5 * * * *");
    scheduler.register("worker-1", "0 0 * * *");

    const entries = scheduler.getEntries();
    expect(entries).toHaveLength(2);
  });

  test("unregister removes specific cron", () => {
    scheduler.register("worker-1", "*/5 * * * *");
    scheduler.register("worker-1", "0 0 * * *");
    scheduler.unregister("worker-1", "*/5 * * * *");

    expect(scheduler.getEntries()).toHaveLength(1);
    expect(scheduler.getEntries()[0]!.cron).toBe("0 0 * * *");
  });

  test("unregisterAll removes all crons for a worker", () => {
    scheduler.register("worker-1", "*/5 * * * *");
    scheduler.register("worker-2", "*/10 * * * *");
    scheduler.unregisterAll("worker-1");

    expect(scheduler.getEntries()).toHaveLength(1);
    expect(scheduler.getEntries()[0]!.workerId).toBe("worker-2");
  });

  test("fires every-minute cron and calls dispatch", async () => {
    const fired: Array<{ workerId: string; cron: string }> = [];
    scheduler.register("worker-1", "* * * * *");

    scheduler.startPolling(async (workerId, cron) => {
      fired.push({ workerId, cron });
    });

    await Bun.sleep(200);
    scheduler.stopPolling();

    expect(fired.length).toBeGreaterThanOrEqual(1);
    expect(fired[0]!.workerId).toBe("worker-1");
  });

  test("persists state across scheduler restart", () => {
    scheduler.register("worker-1", "*/5 * * * *");
    scheduler.close();

    // Reopen with a new scheduler instance
    const scheduler2 = createCronScheduler(TEST_DIR, 100);
    scheduler2.startPolling(async () => {});

    const entries = scheduler2.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.workerId).toBe("worker-1");
    expect(entries[0]!.cron).toBe("*/5 * * * *");

    scheduler2.close();
    // Reassign so afterEach doesn't double-close
    scheduler = createCronScheduler(TEST_DIR, 100);
  });
});
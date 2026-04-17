import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createAnalyticsEngineStore, AnalyticsEngineStore } from "../src/services/analytics-engine.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-analytics";

let store: AnalyticsEngineStore;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  store = createAnalyticsEngineStore(TEST_DIR);
});

afterEach(() => {
  store?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Analytics Engine", () => {
  test("writeDataPoint and query", () => {
    const dataset = store.createDataset("page_views");

    dataset.writeDataPoint({
      indexes: ["homepage"],
      doubles: [1],
      blobs: ["Chrome"],
    });

    const events = store.query("page_views");
    expect(events).toHaveLength(1);
    expect(events[0]!.index1).toBe("homepage");
    expect(events[0]!.doubles).toEqual([1]);
    expect(events[0]!.blobs).toEqual(["Chrome"]);
  });

  test("writeDataPoint with minimal data", () => {
    const dataset = store.createDataset("events");
    dataset.writeDataPoint();
    dataset.writeDataPoint({});

    const events = store.query("events");
    expect(events).toHaveLength(2);
  });

  test("query filters by index", () => {
    const dataset = store.createDataset("clicks");
    dataset.writeDataPoint({ indexes: ["button-a"] });
    dataset.writeDataPoint({ indexes: ["button-b"] });
    dataset.writeDataPoint({ indexes: ["button-a"] });

    const filtered = store.query("clicks", { index: "button-a" });
    expect(filtered).toHaveLength(2);
  });

  test("query filters by time range", () => {
    const dataset = store.createDataset("timed");
    dataset.writeDataPoint({ indexes: ["event-1"] });

    const now = Math.floor(Date.now() / 1000);
    const events = store.query("timed", { since: now - 10, until: now + 10 });
    expect(events).toHaveLength(1);

    const futureEvents = store.query("timed", { since: now + 100 });
    expect(futureEvents).toHaveLength(0);
  });

  test("query respects limit", () => {
    const dataset = store.createDataset("limited");
    for (let i = 0; i < 10; i++) {
      dataset.writeDataPoint({ indexes: [`event-${i}`] });
    }

    const limited = store.query("limited", { limit: 3 });
    expect(limited).toHaveLength(3);
  });

  test("datasets are isolated", () => {
    const ds1 = store.createDataset("ds1");
    const ds2 = store.createDataset("ds2");

    ds1.writeDataPoint({ indexes: ["from-ds1"] });
    ds2.writeDataPoint({ indexes: ["from-ds2"] });

    expect(store.query("ds1")).toHaveLength(1);
    expect(store.query("ds2")).toHaveLength(1);
    expect(store.query("ds1")[0]!.index1).toBe("from-ds1");
  });

  test("cleanup removes old events", () => {
    const dataset = store.createDataset("cleanup");
    dataset.writeDataPoint({ indexes: ["old"] });

    // Cleanup with 0 max age should remove everything
    const removed = store.cleanup(0);
    expect(removed).toBeGreaterThanOrEqual(1);

    expect(store.query("cleanup")).toHaveLength(0);
  });

  test("writeDataPoint with multiple doubles and blobs", () => {
    const dataset = store.createDataset("rich");
    dataset.writeDataPoint({
      indexes: ["page"],
      doubles: [1.5, 2.7, 100],
      blobs: ["Firefox", null, "desktop"],
    });

    const events = store.query("rich");
    expect(events[0]!.doubles).toEqual([1.5, 2.7, 100]);
    expect(events[0]!.blobs).toEqual(["Firefox", null, "desktop"]);
  });
});
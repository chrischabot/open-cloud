import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createAnalyticsEngineStore, type AnalyticsEngineStore, type AnalyticsEngineDatasetImpl } from "../../src/services/analytics-engine.ts";

const GROUP = "AnalyticsEngine";

interface AnalyticsCtx {
  store: AnalyticsEngineStore;
  dataset: AnalyticsEngineDatasetImpl;
  dir: string;
}

async function setupAnalytics(): Promise<AnalyticsCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-analytics-"));
  const store = createAnalyticsEngineStore(dir);
  const dataset = store.createDataset("bench-events");
  return { store, dataset, dir };
}

async function teardownAnalytics(ctx: unknown): Promise<void> {
  const { store, dir } = ctx as AnalyticsCtx;
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runAnalyticsBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  results.push(await bench({
    group: GROUP,
    name: "writeDataPoint",
    tag: "minimal",
    setup: setupAnalytics,
    teardown: teardownAnalytics,
    iterations: 10000,
    fn: (ctx, i) => {
      const c = ctx as AnalyticsCtx;
      c.dataset.writeDataPoint({ indexes: [`event-${i}`], doubles: [i] });
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "writeDataPoint",
    tag: "with blobs",
    setup: setupAnalytics,
    teardown: teardownAnalytics,
    iterations: 5000,
    fn: (ctx, i) => {
      const c = ctx as AnalyticsCtx;
      c.dataset.writeDataPoint({
        indexes: [`event-${i}`],
        doubles: [Date.now(), 1.5, 2.7, 100, 200],
        blobs: ["Chrome", "desktop", "https://example.com/page", "200", "user-agent-string"],
      });
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "query",
    tag: "100 events",
    setup: async () => {
      const ctx = await setupAnalytics();
      for (let i = 0; i < 1000; i++) {
        ctx.dataset.writeDataPoint({ indexes: [`evt-${i % 10}`], doubles: [i] });
      }
      return ctx;
    },
    teardown: teardownAnalytics,
    iterations: 1000,
    fn: (ctx) => {
      const c = ctx as AnalyticsCtx;
      c.store.query("bench-events", { limit: 100 });
    },
  }));

  return results;
}
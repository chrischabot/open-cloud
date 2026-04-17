import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createRateLimiterStore, type RateLimiterStore, type RateLimiterImpl } from "../../src/services/rate-limiter.ts";

const GROUP = "RateLimiter";

interface RateCtx {
  store: RateLimiterStore;
  limiter: RateLimiterImpl;
  dir: string;
}

async function setupRate(): Promise<RateCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-rate-"));
  const store = createRateLimiterStore(dir);
  const limiter = store.createLimiter("bench-limiter", { limit: 1000000, period: 60 });
  return { store, limiter, dir };
}

async function teardownRate(ctx: unknown): Promise<void> {
  const { store, dir } = ctx as RateCtx;
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runRateLimiterBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  results.push(await bench({
    group: GROUP,
    name: "limit",
    tag: "same key (hot)",
    setup: setupRate,
    teardown: teardownRate,
    iterations: 10000,
    fn: async (ctx) => {
      const c = ctx as RateCtx;
      await c.limiter.limit({ key: "user-1" });
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "limit",
    tag: "100 unique keys",
    setup: setupRate,
    teardown: teardownRate,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as RateCtx;
      await c.limiter.limit({ key: `user-${i % 100}` });
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "limit",
    tag: "10000 unique keys",
    setup: setupRate,
    teardown: teardownRate,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as RateCtx;
      await c.limiter.limit({ key: `user-${i}` });
    },
  }));

  return results;
}
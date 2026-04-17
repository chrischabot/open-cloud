import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createCacheStorage, type CacheStorageImpl } from "../../src/services/cache.ts";

const GROUP = "Cache";

interface CacheCtx {
  storage: CacheStorageImpl;
  cache: any;
  dir: string;
  smallBody: string;
  mediumBody: string;
}

const SMALL_BODY = "small response body 32 bytes ok";
const MEDIUM_BODY = JSON.stringify({
  items: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `item-${i}` })),
});

async function setupCache(): Promise<CacheCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-cache-"));
  const storage = createCacheStorage(dir, 100000);
  const cache = storage.default;

  // Pre-populate small bodies for match/delete benchmarks
  for (let i = 0; i < 1000; i++) {
    await cache.put(
      `https://bench.test/small/${i}`,
      new Response(SMALL_BODY, {
        headers: { "cache-control": "max-age=3600", "content-type": "text/plain" },
      }),
    );
  }
  // Pre-populate medium bodies
  for (let i = 0; i < 1000; i++) {
    await cache.put(
      `https://bench.test/medium/${i}`,
      new Response(MEDIUM_BODY, {
        headers: { "cache-control": "max-age=3600", "content-type": "application/json" },
      }),
    );
  }

  return { storage, cache, dir, smallBody: SMALL_BODY, mediumBody: MEDIUM_BODY };
}

async function teardownCache(ctx: unknown): Promise<void> {
  const { storage, dir } = ctx as CacheCtx;
  storage.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runCacheBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  // PUT - small
  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "small",
    setup: setupCache,
    teardown: teardownCache,
    iterations: 3000,
    fn: async (ctx, i) => {
      const c = ctx as CacheCtx;
      await c.cache.put(
        `https://bench.test/put-small/${i}`,
        new Response(c.smallBody, { headers: { "cache-control": "max-age=3600" } }),
      );
    },
  }));

  // PUT - medium
  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "medium",
    setup: setupCache,
    teardown: teardownCache,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as CacheCtx;
      await c.cache.put(
        `https://bench.test/put-medium/${i}`,
        new Response(c.mediumBody, {
          headers: { "cache-control": "max-age=3600", "content-type": "application/json" },
        }),
      );
    },
  }));

  // MATCH - small (hit)
  results.push(await bench({
    group: GROUP,
    name: "match",
    tag: "small (hit)",
    setup: setupCache,
    teardown: teardownCache,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as CacheCtx;
      const res = await c.cache.match(`https://bench.test/small/${i % 1000}`);
      if (res) await res.text();
    },
  }));

  // MATCH - medium (hit)
  results.push(await bench({
    group: GROUP,
    name: "match",
    tag: "medium (hit)",
    setup: setupCache,
    teardown: teardownCache,
    iterations: 3000,
    fn: async (ctx, i) => {
      const c = ctx as CacheCtx;
      const res = await c.cache.match(`https://bench.test/medium/${i % 1000}`);
      if (res) await res.text();
    },
  }));

  // MATCH - miss
  results.push(await bench({
    group: GROUP,
    name: "match",
    tag: "miss",
    setup: setupCache,
    teardown: teardownCache,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as CacheCtx;
      await c.cache.match(`https://bench.test/missing/${i}`);
    },
  }));

  // DELETE - small
  results.push(await bench({
    group: GROUP,
    name: "delete",
    tag: "small",
    setup: async () => {
      const ctx = await setupCache();
      for (let i = 0; i < 3000; i++) {
        await ctx.cache.put(
          `https://bench.test/del-small/${i}`,
          new Response(ctx.smallBody, { headers: { "cache-control": "max-age=3600" } }),
        );
      }
      return ctx;
    },
    teardown: teardownCache,
    iterations: 3000,
    fn: async (ctx, i) => {
      const c = ctx as CacheCtx;
      await c.cache.delete(`https://bench.test/del-small/${i}`);
    },
  }));

  // DELETE - medium
  results.push(await bench({
    group: GROUP,
    name: "delete",
    tag: "medium",
    setup: async () => {
      const ctx = await setupCache();
      for (let i = 0; i < 2000; i++) {
        await ctx.cache.put(
          `https://bench.test/del-medium/${i}`,
          new Response(ctx.mediumBody, {
            headers: { "cache-control": "max-age=3600", "content-type": "application/json" },
          }),
        );
      }
      return ctx;
    },
    teardown: teardownCache,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as CacheCtx;
      await c.cache.delete(`https://bench.test/del-medium/${i}`);
    },
  }));

  return results;
}
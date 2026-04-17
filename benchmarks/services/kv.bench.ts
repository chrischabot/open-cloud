import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createKVNamespace, type KVNamespaceImpl } from "../../src/services/kv.ts";

const GROUP = "KV";

interface KvCtx {
  kv: KVNamespaceImpl;
  dir: string;
  smallValue: string;
  mediumValue: string;
  largeValue: Uint8Array;
  jsonValue: string;
  prePopulatedKeys: string[];
}

async function setupKv(): Promise<KvCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-kv-"));
  const kv = createKVNamespace(dir, "bench");

  // Pre-populate keys for reads
  const prePopulatedKeys: string[] = [];
  for (let i = 0; i < 1000; i++) {
    const key = `prepop-${i}`;
    await kv.put(key, `value-${i}`);
    prePopulatedKeys.push(key);
  }
  // Add some keys with metadata
  for (let i = 0; i < 500; i++) {
    await kv.put(`meta-${i}`, `value-${i}`, { metadata: { tag: `t${i}`, version: i } });
  }
  // JSON value
  const jsonObj = { id: 1234, name: "benchmark", items: [1, 2, 3, 4, 5], nested: { value: "deep" } };

  return {
    kv,
    dir,
    smallValue: "small-value-12-chars",
    mediumValue: "x".repeat(1024),
    largeValue: new Uint8Array(64 * 1024).fill(0xAB),
    jsonValue: JSON.stringify(jsonObj),
    prePopulatedKeys,
  };
}

async function teardownKv(ctx: unknown): Promise<void> {
  const { kv, dir } = ctx as KvCtx;
  kv.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runKvBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];
  let counter = 0;

  // PUT benchmarks at different sizes
  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "small (20B)",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 5000,
    bytesPerOp: 20,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      await c.kv.put(`bench-put-small-${i}`, c.smallValue);
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "medium (1KB)",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 3000,
    bytesPerOp: 1024,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      await c.kv.put(`bench-put-medium-${i}`, c.mediumValue);
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "large (64KB)",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 1000,
    bytesPerOp: 64 * 1024,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      await c.kv.put(`bench-put-large-${i}`, c.largeValue.buffer as ArrayBuffer);
    },
  }));

  // PUT with metadata
  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "with metadata",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 3000,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      await c.kv.put(`bench-put-meta-${i}`, "value", { metadata: { i, tag: "bench" } });
    },
  }));

  // PUT with TTL
  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "with TTL",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 3000,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      await c.kv.put(`bench-put-ttl-${i}`, "value", { expirationTtl: 3600 });
    },
  }));

  // GET benchmarks (text)
  results.push(await bench({
    group: GROUP,
    name: "get",
    tag: "text (hot)",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      const key = c.prePopulatedKeys[i % c.prePopulatedKeys.length]!;
      await c.kv.get(key);
    },
  }));

  // GET as JSON
  results.push(await bench({
    group: GROUP,
    name: "get",
    tag: "as JSON",
    setup: async () => {
      const ctx = await setupKv();
      // Put a JSON value to read
      await ctx.kv.put("json-key", ctx.jsonValue);
      return ctx;
    },
    teardown: teardownKv,
    iterations: 10000,
    fn: async (ctx) => {
      const c = ctx as KvCtx;
      await c.kv.get("json-key", "json");
    },
  }));

  // GET as ArrayBuffer
  results.push(await bench({
    group: GROUP,
    name: "get",
    tag: "as ArrayBuffer",
    setup: async () => {
      const ctx = await setupKv();
      await ctx.kv.put("ab-key", ctx.largeValue.buffer as ArrayBuffer);
      return ctx;
    },
    teardown: teardownKv,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as KvCtx;
      await c.kv.get("ab-key", "arrayBuffer");
    },
  }));

  // GET miss
  results.push(await bench({
    group: GROUP,
    name: "get",
    tag: "miss",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      await c.kv.get(`nonexistent-${i}`);
    },
  }));

  // getWithMetadata
  results.push(await bench({
    group: GROUP,
    name: "getWithMetadata",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      await c.kv.getWithMetadata(`meta-${i % 500}`);
    },
  }));

  // DELETE
  results.push(await bench({
    group: GROUP,
    name: "delete",
    setup: async () => {
      const ctx = await setupKv();
      // Pre-populate keys to delete
      for (let i = 0; i < 5000; i++) {
        await ctx.kv.put(`delete-${i}`, "v");
      }
      return ctx;
    },
    teardown: teardownKv,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as KvCtx;
      await c.kv.delete(`delete-${i}`);
    },
  }));

  // LIST
  results.push(await bench({
    group: GROUP,
    name: "list",
    tag: "100 keys",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 1000,
    fn: async (ctx) => {
      const c = ctx as KvCtx;
      await c.kv.list({ limit: 100 });
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "list",
    tag: "with prefix",
    setup: setupKv,
    teardown: teardownKv,
    iterations: 2000,
    fn: async (ctx) => {
      const c = ctx as KvCtx;
      await c.kv.list({ prefix: "prepop-", limit: 50 });
    },
  }));

  return results;
}
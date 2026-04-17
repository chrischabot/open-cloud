import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createR2Bucket, type R2BucketImpl } from "../../src/services/r2.ts";

const GROUP = "R2";

interface R2Ctx {
  bucket: R2BucketImpl;
  dir: string;
  smallData: ArrayBuffer;
  mediumData: ArrayBuffer;
  largeData: ArrayBuffer;
}

async function setupR2(): Promise<R2Ctx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-r2-"));
  const bucket = createR2Bucket(dir, "bench");

  // Pre-populate keys for read benchmarks
  const small = new Uint8Array(256).fill(0xAB).buffer as ArrayBuffer;
  const medium = new Uint8Array(64 * 1024).fill(0xCD).buffer as ArrayBuffer;
  const large = new Uint8Array(1024 * 1024).fill(0xEF).buffer as ArrayBuffer;

  for (let i = 0; i < 1000; i++) {
    await bucket.put(`small-${i}`, small);
  }
  for (let i = 0; i < 100; i++) {
    await bucket.put(`medium-${i}`, medium);
  }
  for (let i = 0; i < 10; i++) {
    await bucket.put(`large-${i}`, large);
  }

  return {
    bucket,
    dir,
    smallData: small,
    mediumData: medium,
    largeData: large,
  };
}

async function teardownR2(ctx: unknown): Promise<void> {
  const { bucket, dir } = ctx as R2Ctx;
  bucket.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runR2Benchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  // PUT benchmarks
  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "small (256B)",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 2000,
    bytesPerOp: 256,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      await c.bucket.put(`bench-small-${i}`, c.smallData);
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "medium (64KB)",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 1000,
    bytesPerOp: 64 * 1024,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      await c.bucket.put(`bench-medium-${i}`, c.mediumData);
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "large (1MB)",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 200,
    bytesPerOp: 1024 * 1024,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      await c.bucket.put(`bench-large-${i}`, c.largeData);
    },
  }));

  // PUT with metadata
  results.push(await bench({
    group: GROUP,
    name: "put",
    tag: "with metadata",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      await c.bucket.put(`bench-meta-${i}`, c.smallData, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: { id: String(i), tag: "bench" },
      });
    },
  }));

  // GET (small)
  results.push(await bench({
    group: GROUP,
    name: "get",
    tag: "small",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      const obj = await c.bucket.get(`small-${i % 1000}`);
      if (obj) await obj.arrayBuffer();
    },
  }));

  // GET (medium)
  results.push(await bench({
    group: GROUP,
    name: "get",
    tag: "medium",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      const obj = await c.bucket.get(`medium-${i % 100}`);
      if (obj) await obj.arrayBuffer();
    },
  }));

  // GET miss
  results.push(await bench({
    group: GROUP,
    name: "get",
    tag: "miss",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      await c.bucket.get(`nonexistent-${i}`);
    },
  }));

  // HEAD
  results.push(await bench({
    group: GROUP,
    name: "head",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      await c.bucket.head(`small-${i % 1000}`);
    },
  }));

  // DELETE
  results.push(await bench({
    group: GROUP,
    name: "delete",
    setup: async () => {
      const ctx = await setupR2();
      for (let i = 0; i < 2000; i++) {
        await ctx.bucket.put(`del-${i}`, ctx.smallData);
      }
      return ctx;
    },
    teardown: teardownR2,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      await c.bucket.delete(`del-${i}`);
    },
  }));

  // LIST
  results.push(await bench({
    group: GROUP,
    name: "list",
    tag: "100 keys",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 1000,
    fn: async (ctx) => {
      const c = ctx as R2Ctx;
      await c.bucket.list({ limit: 100 });
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "list",
    tag: "with prefix",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 1000,
    fn: async (ctx) => {
      const c = ctx as R2Ctx;
      await c.bucket.list({ prefix: "small-", limit: 50 });
    },
  }));

  // Multipart upload (small parts)
  results.push(await bench({
    group: GROUP,
    name: "multipart",
    tag: "5 parts × 64KB",
    setup: setupR2,
    teardown: teardownR2,
    iterations: 100,
    fn: async (ctx, i) => {
      const c = ctx as R2Ctx;
      const upload = await c.bucket.createMultipartUpload(`mp-${i}`);
      const parts = [];
      for (let p = 1; p <= 5; p++) {
        parts.push(await upload.uploadPart(p, c.mediumData));
      }
      await upload.complete(parts);
    },
  }));

  return results;
}
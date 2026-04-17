import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createVectorizeIndex, VectorizeIndexImpl } from "../../src/services/vectorize.ts";
import type { VectorizeVector } from "../../src/types.ts";

const GROUP = "Vectorize";

interface VecCtx {
  index: VectorizeIndexImpl;
  dir: string;
  dims: number;
  queryVectors: Float32Array[];
}

function randomVector(dims: number): Float32Array {
  const v = new Float32Array(dims);
  for (let i = 0; i < dims; i++) v[i] = Math.random() - 0.5;
  return v;
}

async function setupVectorize(dims: number, prePopulate: number): Promise<VecCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-vec-"));
  const dbPath = path.join(dir, "vec.sqlite");
  const index = new VectorizeIndexImpl(dbPath, "bench", { dimensions: dims, metric: "cosine" });

  // Pre-populate
  const batch: VectorizeVector[] = [];
  for (let i = 0; i < prePopulate; i++) {
    batch.push({ id: `vec-${i}`, values: randomVector(dims), metadata: { tag: `t${i % 10}` } });
    if (batch.length === 1000) {
      await index.insert(batch);
      batch.length = 0;
    }
  }
  if (batch.length > 0) await index.insert(batch);

  // Pre-compute query vectors
  const queryVectors: Float32Array[] = [];
  for (let i = 0; i < 100; i++) queryVectors.push(randomVector(dims));

  return { index, dir, dims, queryVectors };
}

async function teardownVectorize(ctx: unknown): Promise<void> {
  const { index, dir } = ctx as VecCtx;
  index.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runVectorizeBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  // INSERT (single)
  results.push(await bench({
    group: GROUP,
    name: "insert",
    tag: "1 vector × 384d",
    setup: () => setupVectorize(384, 1000),
    teardown: teardownVectorize,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      await c.index.insert([{ id: `ins-${i}`, values: randomVector(c.dims) }]);
    },
  }));

  // INSERT (batch of 100)
  results.push(await bench({
    group: GROUP,
    name: "insert",
    tag: "100 vectors × 384d",
    setup: () => setupVectorize(384, 1000),
    teardown: teardownVectorize,
    iterations: 200,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      const batch = Array.from({ length: 100 }, (_, j) => ({
        id: `bins-${i}-${j}`,
        values: randomVector(c.dims),
      }));
      await c.index.insert(batch);
    },
  }));

  // UPSERT
  results.push(await bench({
    group: GROUP,
    name: "upsert",
    tag: "1 vector × 384d",
    setup: () => setupVectorize(384, 1000),
    teardown: teardownVectorize,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      await c.index.upsert([{ id: `vec-${i % 1000}`, values: randomVector(c.dims) }]);
    },
  }));

  // QUERY at different topK
  results.push(await bench({
    group: GROUP,
    name: "query",
    tag: "topK=10, 1K vectors, 384d",
    setup: () => setupVectorize(384, 1000),
    teardown: teardownVectorize,
    iterations: 1000,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      await c.index.query(c.queryVectors[i % c.queryVectors.length]!, { topK: 10 });
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "query",
    tag: "topK=10, 10K vectors, 384d",
    setup: () => setupVectorize(384, 10000),
    teardown: teardownVectorize,
    iterations: 200,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      await c.index.query(c.queryVectors[i % c.queryVectors.length]!, { topK: 10 });
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "query",
    tag: "topK=100, 10K vectors, 384d",
    setup: () => setupVectorize(384, 10000),
    teardown: teardownVectorize,
    iterations: 200,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      await c.index.query(c.queryVectors[i % c.queryVectors.length]!, { topK: 100 });
    },
  }));

  // QUERY with smaller dimensions (faster)
  results.push(await bench({
    group: GROUP,
    name: "query",
    tag: "topK=10, 1K vectors, 128d",
    setup: () => setupVectorize(128, 1000),
    teardown: teardownVectorize,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      await c.index.query(c.queryVectors[i % c.queryVectors.length]!, { topK: 10 });
    },
  }));

  // QUERY with metadata filter
  results.push(await bench({
    group: GROUP,
    name: "query",
    tag: "with $eq filter",
    setup: () => setupVectorize(384, 1000),
    teardown: teardownVectorize,
    iterations: 1000,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      await c.index.query(c.queryVectors[i % c.queryVectors.length]!, {
        topK: 10,
        filter: { tag: { $eq: "t5" } },
      });
    },
  }));

  // getByIds
  results.push(await bench({
    group: GROUP,
    name: "getByIds",
    tag: "10 ids",
    setup: () => setupVectorize(384, 1000),
    teardown: teardownVectorize,
    iterations: 2000,
    fn: async (ctx) => {
      const c = ctx as VecCtx;
      const ids = Array.from({ length: 10 }, (_, j) => `vec-${j}`);
      await c.index.getByIds(ids);
    },
  }));

  // deleteByIds
  results.push(await bench({
    group: GROUP,
    name: "deleteByIds",
    setup: async () => {
      const ctx = await setupVectorize(384, 5000);
      return ctx;
    },
    teardown: teardownVectorize,
    iterations: 1000,
    fn: async (ctx, i) => {
      const c = ctx as VecCtx;
      await c.index.deleteByIds([`vec-${i}`]);
    },
  }));

  return results;
}
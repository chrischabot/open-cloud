import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createDurableObjectCoordinator, type DurableObjectCoordinator } from "../../src/services/durable-objects.ts";
import type { DurableObjectState } from "../../src/types.ts";

const GROUP = "DurableObjects";

class Counter {
  state: DurableObjectState;
  constructor(state: DurableObjectState) {
    this.state = state;
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/inc") {
      const n = ((await this.state.storage.get<number>("n")) ?? 0) + 1;
      await this.state.storage.put("n", n);
      return Response.json({ n });
    }
    if (url.pathname === "/get") {
      const n = (await this.state.storage.get<number>("n")) ?? 0;
      return Response.json({ n });
    }
    return new Response("ok");
  }
}

interface DoCtx {
  coord: DurableObjectCoordinator;
  dir: string;
  storage: any;
  preFilledKeys: string[];
}

async function setupStorage(): Promise<DoCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-do-"));
  const coord = createDurableObjectCoordinator(dir);
  coord.registerClass("Counter", Counter as any);
  const ns = coord.createNamespace("Counter");
  const id = ns.idFromName("bench-instance");
  const stub = ns.get(id);

  // Trigger instance creation by sending a request
  await stub.fetch("http://x/get");

  // Get a direct handle to its storage for fast inner-loop benchmarking
  const instance = (coord as any).instances.get(`Counter:${id.toString()}`);
  const storage = instance.storage;

  // Pre-populate storage
  const preFilledKeys: string[] = [];
  for (let i = 0; i < 1000; i++) {
    const k = `pre-${i}`;
    await storage.put(k, { value: i, name: `name-${i}` });
    preFilledKeys.push(k);
  }

  return { coord, dir, storage, preFilledKeys };
}

async function teardownStorage(ctx: unknown): Promise<void> {
  const { coord, dir } = ctx as DoCtx;
  coord.shutdown();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runDurableObjectBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  // Storage put (single key)
  results.push(await bench({
    group: GROUP,
    name: "storage.put",
    tag: "single key",
    setup: setupStorage,
    teardown: teardownStorage,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as DoCtx;
      await c.storage.put(`bench-${i}`, { val: i });
    },
  }));

  // Storage put (batch via Record)
  results.push(await bench({
    group: GROUP,
    name: "storage.put",
    tag: "batch of 10",
    setup: setupStorage,
    teardown: teardownStorage,
    iterations: 1000,
    fn: async (ctx, i) => {
      const c = ctx as DoCtx;
      const batch: Record<string, unknown> = {};
      for (let j = 0; j < 10; j++) batch[`batch-${i}-${j}`] = j;
      await c.storage.put(batch);
    },
  }));

  // Storage get (single)
  results.push(await bench({
    group: GROUP,
    name: "storage.get",
    tag: "single key",
    setup: setupStorage,
    teardown: teardownStorage,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as DoCtx;
      await c.storage.get(c.preFilledKeys[i % c.preFilledKeys.length]);
    },
  }));

  // Storage get (multi)
  results.push(await bench({
    group: GROUP,
    name: "storage.get",
    tag: "10 keys",
    setup: setupStorage,
    teardown: teardownStorage,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as DoCtx;
      const keys = c.preFilledKeys.slice(0, 10);
      await c.storage.get(keys);
    },
  }));

  // Storage list
  results.push(await bench({
    group: GROUP,
    name: "storage.list",
    tag: "100 keys",
    setup: setupStorage,
    teardown: teardownStorage,
    iterations: 1000,
    fn: async (ctx) => {
      const c = ctx as DoCtx;
      await c.storage.list({ limit: 100 });
    },
  }));

  // Storage list with prefix
  results.push(await bench({
    group: GROUP,
    name: "storage.list",
    tag: "with prefix",
    setup: setupStorage,
    teardown: teardownStorage,
    iterations: 2000,
    fn: async (ctx) => {
      const c = ctx as DoCtx;
      await c.storage.list({ prefix: "pre-", limit: 50 });
    },
  }));

  // Storage delete
  results.push(await bench({
    group: GROUP,
    name: "storage.delete",
    setup: async () => {
      const ctx = await setupStorage();
      for (let i = 0; i < 5000; i++) {
        await ctx.storage.put(`del-${i}`, i);
      }
      return ctx;
    },
    teardown: teardownStorage,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as DoCtx;
      await c.storage.delete(`del-${i}`);
    },
  }));

  // Transaction
  results.push(await bench({
    group: GROUP,
    name: "storage.transaction",
    tag: "5 ops",
    setup: setupStorage,
    teardown: teardownStorage,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as DoCtx;
      await c.storage.transaction(async (txn: any) => {
        await txn.put(`tx-${i}-a`, 1);
        await txn.put(`tx-${i}-b`, 2);
        await txn.put(`tx-${i}-c`, 3);
        await txn.get(`tx-${i}-a`);
        await txn.delete(`tx-${i}-c`);
      });
    },
  }));

  // Stub.fetch dispatch (full request through coordinator)
  results.push(await bench({
    group: GROUP,
    name: "stub.fetch",
    tag: "increment",
    setup: async () => {
      const ctx = await setupStorage();
      const ns = ctx.coord.createNamespace("Counter");
      const id = ns.idFromName("bench-stub");
      const stub = ns.get(id);
      return { ...ctx, stub };
    },
    teardown: teardownStorage,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as any;
      await c.stub.fetch("http://x/inc");
    },
  }));

  return results;
}
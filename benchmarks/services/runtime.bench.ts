import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { PlatformServer } from "../../src/server.ts";

const GROUP = "WorkerRuntime";

interface RuntimeCtx {
  server: PlatformServer;
  dir: string;
  workerDir: string;
}

async function setupRuntime(isolation: "none" | "isolate" = "none"): Promise<RuntimeCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-runtime-"));
  const workerDir = path.join(dir, "workers");
  fs.mkdirSync(workerDir, { recursive: true });

  const mainScript = `
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/echo") {
      return new Response("ok");
    }
    if (url.pathname === "/json") {
      return Response.json({ ok: true, ts: Date.now() });
    }
    if (url.pathname === "/kv") {
      await env.MY_KV.put("k", "v");
      return new Response("kv-ok");
    }
    if (url.pathname === "/svc") {
      const r = await env.UPSTREAM.fetch("/echo");
      return new Response(await r.text());
    }
    return new Response("nope", { status: 404 });
  }
};
`;
  const upstreamScript = `
export default {
  async fetch(request) {
    return new Response("upstream-ok");
  }
};
`;

  fs.writeFileSync(path.join(workerDir, "main.js"), mainScript);
  fs.writeFileSync(path.join(workerDir, "upstream.js"), upstreamScript);

  const server = new PlatformServer({
    gateway: { listenAddress: "127.0.0.1", port: 0 },
    runtime: { isolation, maxWorkers: 64, workerMemoryLimitMb: 128, workerCpuTimeMs: 30000 },
    storage: { dataDir: path.join(dir, "data") },
  });

  await server.deployWorker({
    id: "upstream",
    name: "upstream",
    scriptPath: path.join(workerDir, "upstream.js"),
    bindings: {},
  });

  await server.deployWorker({
    id: "main",
    name: "main",
    scriptPath: path.join(workerDir, "main.js"),
    bindings: {
      MY_KV: { type: "kv", name: "MY_KV", resourceId: "bench-kv" },
      UPSTREAM: { type: "service", name: "UPSTREAM", resourceId: "upstream" },
    },
    routes: ["/*"],
  });

  return { server, dir, workerDir };
}

async function teardownRuntime(ctx: unknown): Promise<void> {
  const { server, dir } = ctx as RuntimeCtx;
  await server.shutdown();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runWorkerRuntimeBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  // In-process mode
  results.push(await bench({
    group: GROUP,
    name: "dispatchFetch",
    tag: "in-process /echo",
    setup: () => setupRuntime("none"),
    teardown: teardownRuntime,
    iterations: 10000,
    fn: async (ctx) => {
      const c = ctx as RuntimeCtx;
      const res = await c.server.getRuntime().dispatchFetch(new Request("http://x/echo"));
      await res.text();
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "dispatchFetch",
    tag: "in-process /json",
    setup: () => setupRuntime("none"),
    teardown: teardownRuntime,
    iterations: 10000,
    fn: async (ctx) => {
      const c = ctx as RuntimeCtx;
      const res = await c.server.getRuntime().dispatchFetch(new Request("http://x/json"));
      await res.json();
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "dispatchFetch",
    tag: "in-process /kv (binding)",
    setup: () => setupRuntime("none"),
    teardown: teardownRuntime,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as RuntimeCtx;
      const res = await c.server.getRuntime().dispatchFetch(new Request("http://x/kv"));
      await res.text();
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "dispatchFetch",
    tag: "in-process /svc (service binding)",
    setup: () => setupRuntime("none"),
    teardown: teardownRuntime,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as RuntimeCtx;
      const res = await c.server.getRuntime().dispatchFetch(new Request("http://x/svc"));
      await res.text();
    },
  }));

  // Isolate mode (worker thread)
  results.push(await bench({
    group: GROUP,
    name: "dispatchFetch",
    tag: "isolate /echo",
    setup: () => setupRuntime("isolate"),
    teardown: teardownRuntime,
    iterations: 2000,
    fn: async (ctx) => {
      const c = ctx as RuntimeCtx;
      const res = await c.server.getRuntime().dispatchFetch(new Request("http://x/echo"));
      await res.text();
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "dispatchFetch",
    tag: "isolate /kv (binding RPC)",
    setup: () => setupRuntime("isolate"),
    teardown: teardownRuntime,
    iterations: 1000,
    fn: async (ctx) => {
      const c = ctx as RuntimeCtx;
      const res = await c.server.getRuntime().dispatchFetch(new Request("http://x/kv"));
      await res.text();
    },
  }));

  return results;
}
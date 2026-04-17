import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { PlatformServer } from "../src/server.ts";
import type { WorkerConfig } from "../src/types.ts";
import * as fs from "fs";
import * as path from "path";

const TEST_DIR = "/tmp/platform-test-worker-isolation";
const WORKER_DIR = path.join(TEST_DIR, "workers");
const MAIN_PROBE_KEY = "__platform_worker_isolation_main_probe";
const WORKER_COUNTER_KEY = "__platform_worker_isolation_counter";

let server: PlatformServer;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORKER_DIR, { recursive: true });

  delete (globalThis as Record<string, unknown>)[WORKER_COUNTER_KEY];
  (globalThis as Record<string, unknown>)[MAIN_PROBE_KEY] = "main-thread-only";

  const workerScript = `
const MAIN_PROBE_KEY = ${JSON.stringify(MAIN_PROBE_KEY)};
const WORKER_COUNTER_KEY = ${JSON.stringify(WORKER_COUNTER_KEY)};

globalThis[WORKER_COUNTER_KEY] = globalThis[WORKER_COUNTER_KEY] ?? 0;

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/probe") {
      globalThis[WORKER_COUNTER_KEY] += 1;

      return Response.json({
        workerCounter: globalThis[WORKER_COUNTER_KEY],
        seesMainProbe: globalThis[MAIN_PROBE_KEY] ?? null,
      });
    }

    return new Response("Not found", { status: 404 });
  }
};
`;
  fs.writeFileSync(path.join(WORKER_DIR, "isolated-worker.js"), workerScript);

  server = new PlatformServer({
    gateway: { listenAddress: "127.0.0.1", port: 0 },
    runtime: { isolation: "isolate" },
    storage: { dataDir: path.join(TEST_DIR, "data") },
  });

  const config: WorkerConfig = {
    id: "isolated-worker",
    name: "isolated-worker",
    scriptPath: path.join(WORKER_DIR, "isolated-worker.js"),
    bindings: {},
    routes: ["/*"],
  };

  await server.deployWorker(config);
});

afterAll(async () => {
  await server?.shutdown();
  delete (globalThis as Record<string, unknown>)[MAIN_PROBE_KEY];
  delete (globalThis as Record<string, unknown>)[WORKER_COUNTER_KEY];
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Worker Thread Isolation", () => {
  test("isolated worker uses a separate global heap and remains warm", async () => {
    const firstResponse = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/probe"),
    );
    const secondResponse = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/probe"),
    );

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    const firstData = await firstResponse.json() as {
      workerCounter: number;
      seesMainProbe: string | null;
    };

    const secondData = await secondResponse.json() as {
      workerCounter: number;
      seesMainProbe: string | null;
    };

    expect(firstData.seesMainProbe).toBeNull();
    expect(secondData.seesMainProbe).toBeNull();
    expect(firstData.workerCounter).toBe(1);
    expect(secondData.workerCounter).toBe(2);

    expect((globalThis as Record<string, unknown>)[WORKER_COUNTER_KEY]).toBeUndefined();
    expect((globalThis as Record<string, unknown>)[MAIN_PROBE_KEY]).toBe("main-thread-only");
  });
});
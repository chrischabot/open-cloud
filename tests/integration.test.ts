import { Database } from "bun:sqlite";
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { PlatformServer } from "../src/server.ts";
import type { WorkerConfig } from "../src/types.ts";
import * as fs from "fs";
import * as path from "path";

const TEST_DIR = "/tmp/platform-test-integration";
const WORKER_DIR = path.join(TEST_DIR, "workers");

let server: PlatformServer;

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number = 1000,
  intervalMs: number = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      if (await condition()) {
        return;
      }
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }

    await Bun.sleep(intervalMs);
  }

  if (lastError) {
    throw lastError;
  }

  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function writeWorkerScript(directory: string, fileName: string, source: string): string {
  fs.mkdirSync(directory, { recursive: true });
  const scriptPath = path.join(directory, fileName);
  fs.writeFileSync(scriptPath, source);
  return scriptPath;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORKER_DIR, { recursive: true });

  const workerScript = `
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/hello") {
      return new Response("Hello from Worker!");
    }

    if (url.pathname === "/kv-test") {
      await env.MY_KV.put("test-key", "test-value");
      const value = await env.MY_KV.get("test-key");
      return Response.json({ value });
    }

    if (url.pathname === "/kv-metadata-test") {
      await env.MY_KV.put("meta-key", "meta-value", {
        metadata: { scope: "integration", version: 1 },
      });
      const result = await env.MY_KV.getWithMetadata("meta-key");
      return Response.json(result);
    }

    if (url.pathname === "/d1-test") {
      await env.MY_DB.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT)");
      await env.MY_DB.prepare("INSERT INTO items (name) VALUES (?)").bind("test-item").run();
      const result = await env.MY_DB.prepare("SELECT * FROM items ORDER BY id").all();
      return Response.json({ items: result.results });
    }

    if (url.pathname === "/d1-batch-test") {
      await env.MY_DB.exec("CREATE TABLE IF NOT EXISTS batch_items (id INTEGER PRIMARY KEY, name TEXT)");
      const results = await env.MY_DB.batch([
        env.MY_DB.prepare("INSERT INTO batch_items (name) VALUES (?)").bind("one"),
        env.MY_DB.prepare("INSERT INTO batch_items (name) VALUES (?)").bind("two"),
        env.MY_DB.prepare("SELECT * FROM batch_items ORDER BY id"),
      ]);
      return Response.json({
        firstInsertChanges: results[0].meta.changes,
        secondInsertChanges: results[1].meta.changes,
        rows: results[2].results,
      });
    }

    if (url.pathname === "/r2-test") {
      await env.MY_BUCKET.put("test.txt", "R2 content here");
      const obj = await env.MY_BUCKET.get("test.txt");
      const text = await obj.text();
      return Response.json({ text, size: obj.size });
    }

    if (url.pathname === "/r2-head-test") {
      await env.MY_BUCKET.put("meta.json", JSON.stringify({ ok: true }), {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { scope: "integration" },
      });
      const head = await env.MY_BUCKET.head("meta.json");
      return Response.json({
        key: head.key,
        contentType: head.httpMetadata?.contentType,
        scope: head.customMetadata?.scope,
        httpEtag: head.httpEtag,
      });
    }

    if (url.pathname === "/r2-multipart-test") {
      const upload = await env.MY_BUCKET.createMultipartUpload("multipart.txt", { httpMetadata: { contentType: "text/plain" } });
      const part1 = await upload.uploadPart(1, "Hello, ");
      const part2 = await upload.uploadPart(2, "World!");
      const completed = await upload.complete([part1, part2]);
      const obj = await env.MY_BUCKET.get("multipart.txt");
      const text = await obj.text();
      return Response.json({ key: completed.key, size: completed.size, text });
    }

    if (url.pathname === "/service-binding-test") {
      const response = await env.DOWNSTREAM.fetch("/echo?source=main");
      const data = await response.json();
      return Response.json(data);
    }

    if (url.pathname === "/service-binding-post-test") {
      const response = await env.DOWNSTREAM.fetch(new Request("http://internal/body", { method: "POST", headers: { "x-custom": "test-header" }, body: "request-body-content" }));
      const data = await response.json();
      return Response.json(data);
    }

    if (url.pathname === "/service-binding-counter-test") {
      const res = await env.DOWNSTREAM.fetch("/counter");
      return new Response(await res.text(), { headers: { "content-type": "application/json" } });
    }

    return new Response("Not found", { status: 404 });
  }
};
`;
  fs.writeFileSync(path.join(WORKER_DIR, "test-worker.js"), workerScript);
  // Service worker for service binding tests
  const serviceWorkerScript = `
let counter = 0;
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/echo") {
      return Response.json({ worker: "service-worker", method: request.method, path: url.pathname, source: url.searchParams.get("source") });
    }
    if (url.pathname === "/body") {
      const body = await request.text();
      return Response.json({ worker: "service-worker", method: request.method, customHeader: request.headers.get("x-custom"), body });
    }
    if (url.pathname === "/counter") {
      counter += 1;
      return Response.json({ count: counter });
    }
    return new Response("Not found", { status: 404 });
  }
};
`;
  fs.writeFileSync(path.join(WORKER_DIR, "service-worker.js"), serviceWorkerScript);

  server = new PlatformServer({
    gateway: { listenAddress: "127.0.0.1", port: 0 },
    storage: { dataDir: path.join(TEST_DIR, "data") },
  });

  // Deploy service worker (no routes - accessed via service binding only)
  await server.deployWorker({
    id: "service-worker",
    name: "service-worker",
    scriptPath: path.join(WORKER_DIR, "service-worker.js"),
    bindings: {},
  });

  const config: WorkerConfig = {
    id: "test-worker",
    name: "test-worker",
    scriptPath: path.join(WORKER_DIR, "test-worker.js"),
    bindings: {
      MY_KV: { type: "kv", name: "MY_KV", resourceId: "test-kv-ns" },
      MY_DB: { type: "d1", name: "MY_DB", resourceId: "test-d1-db" },
      MY_BUCKET: { type: "r2", name: "MY_BUCKET", resourceId: "test-r2-bucket" },
      DOWNSTREAM: { type: "service", name: "DOWNSTREAM", resourceId: "service-worker" },
    },
    routes: ["/*"],
  };

  await server.deployWorker(config);
});

afterAll(async () => {
  await server?.shutdown();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Platform Integration", () => {
  test("worker handles fetch request", async () => {
    const response = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/hello"),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Hello from Worker!");
  });

  test("worker can use KV binding", async () => {
    const response = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/kv-test"),
    );

    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.value).toBe("test-value");
  });

  test("worker can use KV getWithMetadata", async () => {
    const response = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/kv-metadata-test"),
    );

    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.value).toBe("meta-value");
    expect(data.metadata).toEqual({ scope: "integration", version: 1 });
  });

  test("worker can use D1 binding", async () => {
    const response = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/d1-test"),
    );

    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.items.length).toBeGreaterThanOrEqual(1);
    expect(data.items[0].name).toBe("test-item");
  });

  test("worker can use D1 batch", async () => {
    const response = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/d1-batch-test"),
    );

    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.firstInsertChanges).toBe(1);
    expect(data.secondInsertChanges).toBe(1);
    expect(data.rows).toHaveLength(2);
    expect(data.rows.map((row: any) => row.name)).toEqual(["one", "two"]);
  });

  test("D1 state persists across requests", async () => {
    const firstResponse = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/d1-test"),
    );
    const firstData = await firstResponse.json() as any;

    const secondResponse = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/d1-test"),
    );
    const secondData = await secondResponse.json() as any;

    expect(secondData.items.length).toBeGreaterThan(firstData.items.length);
  });

  test("worker can use R2 binding", async () => {
    const response = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/r2-test"),
    );

    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.text).toBe("R2 content here");
    expect(data.size).toBe(15);
  });

  test("worker can use R2 head metadata", async () => {
    const response = await server.getRuntime().dispatchFetch(
      new Request("http://localhost/r2-head-test"),
    );

    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.key).toBe("meta.json");
    expect(data.contentType).toBe("application/json");
    expect(data.scope).toBe("integration");
    expect(data.httpEtag).toMatch(/^".+"$/);
  });

  test("worker can complete R2 multipart uploads", async () => {
    const response = await server.getRuntime().dispatchFetch(new Request("http://localhost/r2-multipart-test"));
    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.key).toBe("multipart.txt");
    expect(data.text).toBe("Hello, World!");
    expect(data.size).toBe(13);
  });

  test("worker returns 404 for unknown routes", async () => {
    const response = await server.getRuntime().dispatchFetch(new Request("http://localhost/unknown"));
    expect(response.status).toBe(404);
  });
});

describe("Service Bindings", () => {
  test("service binding dispatches GET to target worker", async () => {
    const response = await server.getRuntime().dispatchFetch(new Request("http://localhost/service-binding-test"));
    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.worker).toBe("service-worker");
    expect(data.method).toBe("GET");
    expect(data.path).toBe("/echo");
    expect(data.source).toBe("main");
  });

  test("service binding dispatches POST with headers and body", async () => {
    const response = await server.getRuntime().dispatchFetch(new Request("http://localhost/service-binding-post-test"));
    expect(response.status).toBe(200);
    const data = await response.json() as any;
    expect(data.worker).toBe("service-worker");
    expect(data.method).toBe("POST");
    expect(data.customHeader).toBe("test-header");
    expect(data.body).toBe("request-body-content");
  });

  test("service binding target maintains state across calls", async () => {
    const res1 = await server.getRuntime().dispatchFetch(new Request("http://localhost/service-binding-counter-test"));
    const data1 = await res1.json() as any;
    const res2 = await server.getRuntime().dispatchFetch(new Request("http://localhost/service-binding-counter-test"));
    const data2 = await res2.json() as any;
    expect(data1.count).toBeGreaterThanOrEqual(1);
    expect(data2.count).toBe(data1.count + 1);
  });
});

describe("Platform Worker Registry and Cron Integration", () => {
  test("workers persist across restart, tolerate missing scripts, and can be removed from the registry", async () => {
    const testRoot = path.join(TEST_DIR, "registry-persistence");
    const dataDir = path.join(testRoot, "data");
    const workerDir = path.join(testRoot, "workers");

    fs.rmSync(testRoot, { recursive: true, force: true });

    const scriptPath = writeWorkerScript(workerDir, "persisted-worker.js", `
export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/persisted") {
      return new Response("persisted worker");
    }

    if (url.pathname === "/r2-multipart-test") {
      const upload = await env.MY_BUCKET.createMultipartUpload("multipart.txt", { httpMetadata: { contentType: "text/plain" } });
      const part1 = await upload.uploadPart(1, "Hello, ");
      const part2 = await upload.uploadPart(2, "World!");
      const completed = await upload.complete([part1, part2]);
      const obj = await env.MY_BUCKET.get("multipart.txt");
      const text = await obj.text();
      return Response.json({ key: completed.key, size: completed.size, text });
    }

    if (url.pathname === "/service-binding-test") {
      const response = await env.DOWNSTREAM.fetch("/echo?source=main");
      const data = await response.json();
      return Response.json(data);
    }

    if (url.pathname === "/service-binding-post-test") {
      const response = await env.DOWNSTREAM.fetch(new Request("http://internal/body", { method: "POST", headers: { "x-custom": "test-header" }, body: "request-body-content" }));
      const data = await response.json();
      return Response.json(data);
    }

    if (url.pathname === "/service-binding-counter-test") {
      const res = await env.DOWNSTREAM.fetch("/counter");
      return new Response(await res.text(), { headers: { "content-type": "application/json" } });
    }

    return new Response("Not found", { status: 404 });
  }
};
`);

    const config: WorkerConfig = {
      id: "persisted-worker",
      name: "persisted-worker",
      scriptPath,
      bindings: {},
      routes: ["/*"],
    };

    const isolatedRuntime = {
      maxWorkers: 64,
      workerMemoryLimitMb: 128,
      workerCpuTimeMs: 30000,
      isolation: "isolate" as const,
    };

    const firstServer = new PlatformServer({
      gateway: { listenAddress: "127.0.0.1", port: 0 },
      storage: { dataDir },
    });

    let restartedServer: PlatformServer | null = null;
    let missingScriptServer: PlatformServer | null = null;

    try {
      await firstServer.deployWorker(config);

      const registryDb = new Database(path.join(dataDir, "platform.sqlite"));
      const persistedRow = registryDb.query(
        "SELECT id, name, script_path, routes FROM workers WHERE id = ?",
      ).get(config.id) as {
        id: string;
        name: string;
        script_path: string;
        routes: string | null;
      } | null;
      registryDb.close();

      expect(persistedRow).not.toBeNull();
      expect(persistedRow?.name).toBe(config.name);
      expect(persistedRow?.script_path).toBe(config.scriptPath);
      expect(JSON.parse(persistedRow?.routes ?? "[]")).toEqual(["/*"]);

      await firstServer.shutdown();

      restartedServer = new PlatformServer({
        gateway: { listenAddress: "127.0.0.1", port: 0 },
        runtime: isolatedRuntime,
        storage: { dataDir },
      });

      await restartedServer.start();

      expect(restartedServer.getRuntime().getWorkerIds()).toContain(config.id);

      const restartedResponse = await restartedServer.getRuntime().dispatchFetch(
        new Request("http://localhost/persisted"),
      );

      expect(restartedResponse.status).toBe(200);
      expect(await restartedResponse.text()).toBe("persisted worker");

      await restartedServer.shutdown();

      fs.rmSync(scriptPath, { force: true });

      missingScriptServer = new PlatformServer({
        gateway: { listenAddress: "127.0.0.1", port: 0 },
        runtime: isolatedRuntime,
        storage: { dataDir },
      });

      await missingScriptServer.start();

      expect(missingScriptServer.getRuntime().getWorkerIds()).not.toContain(config.id);

      const missingResponse = await missingScriptServer.getRuntime().dispatchFetch(
        new Request("http://localhost/persisted"),
      );
      expect(missingResponse.status).toBe(404);

      await missingScriptServer.removeWorker(config.id);

      const cleanedDb = new Database(path.join(dataDir, "platform.sqlite"));
      const cleanedRow = cleanedDb.query(
        "SELECT COUNT(*) AS count FROM workers WHERE id = ?",
      ).get(config.id) as { count: number } | null;
      cleanedDb.close();

      expect(cleanedRow?.count).toBe(0);
    } finally {
      await missingScriptServer?.shutdown();
      await restartedServer?.shutdown();
      await firstServer.shutdown();
    }
  });

  test("cron triggers are registered on deploy and dispatch scheduled handlers after server start", async () => {
    const testRoot = path.join(TEST_DIR, "cron-integration");
    const dataDir = path.join(testRoot, "data");
    const workerDir = path.join(testRoot, "workers");

    fs.rmSync(testRoot, { recursive: true, force: true });

    const scriptPath = writeWorkerScript(workerDir, "cron-worker.js", `
let scheduledRuns = 0;
let lastCron = null;

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/cron-status") {
      return Response.json({ scheduledRuns, lastCron });
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller) {
    scheduledRuns += 1;
    lastCron = controller.cron;
  }
};
`);

    const config: WorkerConfig = {
      id: "cron-worker",
      name: "cron-worker",
      scriptPath,
      bindings: {},
      routes: ["/*"],
      cronTriggers: ["* * * * *"],
    };

    const cronServer = new PlatformServer({
      gateway: { listenAddress: "127.0.0.1", port: 0 },
      cron: { pollIntervalMs: 50 },
      storage: { dataDir },
    });

    try {
      await cronServer.deployWorker(config);

      const cronDb = new Database(path.join(dataDir, "cron-scheduler.sqlite"));
      const persistedCronRow = cronDb.query(
        "SELECT worker_id, cron FROM cron_jobs WHERE worker_id = ? AND cron = ?",
      ).get(config.id, "* * * * *") as { worker_id: string; cron: string } | null;
      cronDb.close();

      expect(persistedCronRow).not.toBeNull();
      expect(persistedCronRow?.worker_id).toBe(config.id);
      expect(persistedCronRow?.cron).toBe("* * * * *");

      await cronServer.start();

      await waitFor(async () => {
        const response = await cronServer.getRuntime().dispatchFetch(
          new Request("http://localhost/cron-status"),
        );
        const data = await response.json() as any;
        return data.scheduledRuns > 0;
      }, 1500, 50);

      const statusResponse = await cronServer.getRuntime().dispatchFetch(
        new Request("http://localhost/cron-status"),
      );

      expect(statusResponse.status).toBe(200);
      const status = await statusResponse.json() as any;
      expect(status.scheduledRuns).toBeGreaterThan(0);
      expect(status.lastCron).toBe("* * * * *");

      await cronServer.removeWorker(config.id);

      expect(cronServer.getRuntime().getWorkerIds()).not.toContain(config.id);

      const cronCleanupDb = new Database(path.join(dataDir, "cron-scheduler.sqlite"));
      const remainingCronJobs = cronCleanupDb.query(
        "SELECT COUNT(*) AS count FROM cron_jobs WHERE worker_id = ?",
      ).get(config.id) as { count: number } | null;
      cronCleanupDb.close();

      expect(remainingCronJobs?.count).toBe(0);

      const removedResponse = await cronServer.getRuntime().dispatchFetch(
        new Request("http://localhost/cron-status"),
      );
      expect(removedResponse.status).toBe(404);
    } finally {
      await cronServer.shutdown();
    }
  });
});
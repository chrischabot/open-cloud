import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { PlatformServer } from "../src/server.ts";
import * as fs from "fs";
import * as path from "path";

const TEST_DIR = "/tmp/platform-test-admin-auth";
const ADMIN_TOKEN = "test-admin-secret-token-xyz";

let server: PlatformServer;
let baseUrl: string;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  process.env.PLATFORM_ADMIN_TOKEN = ADMIN_TOKEN;

  server = new PlatformServer({
    gateway: { listenAddress: "127.0.0.1", port: 0 },
    storage: { dataDir: path.join(TEST_DIR, "data") },
  });

  await server.start();

  // Bun.serve with port 0 picks a random port; read it from the server instance
  const addr = (server as any).server?.port;
  baseUrl = `http://127.0.0.1:${addr}`;
});

afterAll(async () => {
  delete process.env.PLATFORM_ADMIN_TOKEN;
  await server?.shutdown();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Admin Auth - Loopback Access", () => {
  test("localhost requests to /__admin/livez succeed without token", async () => {
    const res = await fetch(`${baseUrl}/__admin/livez`);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.status).toBe("ok");
  });

  test("localhost requests to /__admin/health succeed without token", async () => {
    const res = await fetch(`${baseUrl}/__admin/health`);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.ready).toBe(true);
  });

  test("localhost requests to /__admin/workers succeed without token", async () => {
    const res = await fetch(`${baseUrl}/__admin/workers`);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data).toHaveProperty("workers");
  });

  test("localhost requests to /__admin/metrics succeed without token", async () => {
    const res = await fetch(`${baseUrl}/__admin/metrics`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("platform_workers_total");
    expect(text).toContain("platform_http_in_flight_requests");
  });
});

describe("Admin Auth - Bearer Token", () => {
  test("valid Bearer token grants access to admin endpoints", async () => {
    const res = await fetch(`${baseUrl}/__admin/health`, {
      headers: { "Authorization": `Bearer ${ADMIN_TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  test("valid x-admin-token header grants access", async () => {
    const res = await fetch(`${baseUrl}/__admin/health`, {
      headers: { "x-admin-token": ADMIN_TOKEN },
    });
    expect(res.status).toBe(200);
  });
});

describe("Admin Auth - Health Check Details", () => {
  test("health endpoint returns readiness details", async () => {
    const res = await fetch(`${baseUrl}/__admin/health`);
    expect(res.status).toBe(200);
    const data = await res.json() as any;

    expect(data.status).toBe("ok");
    expect(data.ready).toBe(true);
    expect(data.checks).toHaveProperty("platformSqlite");
    expect(data.checks).toHaveProperty("queueSqlite");
    expect(data.checks.platformSqlite).toBe(true);
    expect(data.checks.queueSqlite).toBe(true);
    expect(typeof data.workers).toBe("number");
    expect(data.runtime).toHaveProperty("workers");
    expect(data.queues).toHaveProperty("consumers");
    expect(data.durableObjects).toHaveProperty("instances");
  });
});

describe("Admin Auth - Metrics Content", () => {
  test("metrics endpoint returns valid Prometheus format", async () => {
    const res = await fetch(`${baseUrl}/__admin/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");

    const text = await res.text();

    // Verify Prometheus format: HELP, TYPE, and value lines
    expect(text).toContain("# HELP platform_workers_total");
    expect(text).toContain("# TYPE platform_workers_total gauge");
    expect(text).toContain("# HELP platform_active_invocations");
    expect(text).toContain("# HELP platform_queue_consumers");
    expect(text).toContain("# HELP platform_durable_object_instances");
    expect(text).toContain("# HELP platform_http_in_flight_requests");
    expect(text).toContain("# HELP platform_shutting_down");
  });
});

describe("Admin Auth - Unknown Admin Paths", () => {
  test("unknown admin paths return 404", async () => {
    const res = await fetch(`${baseUrl}/__admin/nonexistent`);
    expect(res.status).toBe(404);
  });
});
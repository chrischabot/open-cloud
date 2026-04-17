import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createCacheStorage, CacheStorageImpl } from "../src/services/cache.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-cache";

let storage: CacheStorageImpl;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  storage = createCacheStorage(TEST_DIR, 100);
});

afterEach(() => {
  storage?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Cache API", () => {
  test("put and match a response", async () => {
    const cache = storage.default;
    const request = new Request("https://example.com/api/data");
    const response = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    await cache.put(request, response);
    const matched = await cache.match(request);

    expect(matched).toBeDefined();
    expect(matched!.status).toBe(200);
    expect(await matched!.json()).toEqual({ ok: true });
  });

  test("match returns undefined for missing entry", async () => {
    const matched = await storage.default.match("https://example.com/missing");
    expect(matched).toBeUndefined();
  });

  test("delete removes cached entry", async () => {
    const cache = storage.default;
    await cache.put("https://example.com/api", new Response("cached"));

    const deleted = await cache.delete("https://example.com/api");
    expect(deleted).toBe(true);

    expect(await cache.match("https://example.com/api")).toBeUndefined();
  });

  test("delete returns false for missing entry", async () => {
    expect(await storage.default.delete("https://example.com/missing")).toBe(false);
  });

  test("respects Cache-Control max-age for TTL", async () => {
    const cache = storage.default;
    await cache.put(
      "https://example.com/short-ttl",
      new Response("short-lived", { headers: { "cache-control": "max-age=1" } }),
    );

    expect(await cache.match("https://example.com/short-ttl")).toBeDefined();
    await Bun.sleep(1500);
    expect(await cache.match("https://example.com/short-ttl")).toBeUndefined();
  });

  test("preserves response headers", async () => {
    const cache = storage.default;
    await cache.put(
      "https://example.com/headers",
      new Response("body", {
        status: 201,
        headers: { "content-type": "text/plain", "x-custom": "value" },
      }),
    );

    const matched = await cache.match("https://example.com/headers");
    expect(matched!.status).toBe(201);
    expect(matched!.headers.get("content-type")).toBe("text/plain");
    expect(matched!.headers.get("x-custom")).toBe("value");
  });

  test("different methods are cached separately", async () => {
    const cache = storage.default;
    await cache.put(new Request("https://example.com/api", { method: "GET" }), new Response("get-result"));
    await cache.put(new Request("https://example.com/api", { method: "POST" }), new Response("post-result"));

    const getMatch = await cache.match(new Request("https://example.com/api", { method: "GET" }));
    const postMatch = await cache.match(new Request("https://example.com/api", { method: "POST" }));

    expect(await getMatch!.text()).toBe("get-result");
    expect(await postMatch!.text()).toBe("post-result");
  });

  test("ignoreMethod matches across all stored methods", async () => {
    const cache = storage.default;
    // Store a POST response only
    await cache.put(
      new Request("https://example.com/api", { method: "POST" }),
      new Response("post-only"),
    );

    // Without ignoreMethod, GET should NOT find the POST entry
    const noIgnore = await cache.match(
      new Request("https://example.com/api", { method: "GET" }),
    );
    expect(noIgnore).toBeUndefined();

    // With ignoreMethod, GET should find the POST entry
    const withIgnore = await cache.match(
      new Request("https://example.com/api", { method: "GET" }),
      { ignoreMethod: true },
    );
    expect(withIgnore).toBeDefined();
    expect(await withIgnore!.text()).toBe("post-only");
  });

  test("ignoreMethod delete removes all method variants", async () => {
    const cache = storage.default;
    await cache.put(new Request("https://example.com/api", { method: "GET" }), new Response("get"));
    await cache.put(new Request("https://example.com/api", { method: "POST" }), new Response("post"));

    // Delete with ignoreMethod should remove both
    const deleted = await cache.delete(
      new Request("https://example.com/api", { method: "GET" }),
      { ignoreMethod: true },
    );
    expect(deleted).toBe(true);

    // Both should be gone
    expect(await cache.match(new Request("https://example.com/api", { method: "GET" }))).toBeUndefined();
    expect(await cache.match(new Request("https://example.com/api", { method: "POST" }))).toBeUndefined();
  });

  test("open() creates named caches", async () => {
    const cache1 = await storage.open("cache-1");
    const cache2 = await storage.open("cache-2");

    await cache1.put("https://example.com/api", new Response("cache-1-value"));
    await cache2.put("https://example.com/api", new Response("cache-2-value"));

    expect(await (await cache1.match("https://example.com/api"))!.text()).toBe("cache-1-value");
    expect(await (await cache2.match("https://example.com/api"))!.text()).toBe("cache-2-value");
  });

  test("overwriting a cached entry replaces it", async () => {
    const cache = storage.default;
    await cache.put("https://example.com/api", new Response("v1"));
    await cache.put("https://example.com/api", new Response("v2"));

    const matched = await cache.match("https://example.com/api");
    expect(await matched!.text()).toBe("v2");
  });
});
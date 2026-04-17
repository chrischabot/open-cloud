import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createKVNamespace, KVNamespaceImpl } from "../src/services/kv.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-kv";

let kv: KVNamespaceImpl;

function streamFromString(value: string): ReadableStream {
  const bytes = new TextEncoder().encode(value);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function streamFromBytes(bytes: Uint8Array): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function readStreamText(stream: ReadableStream | null): Promise<string | null> {
  if (!stream) return null;
  return new Response(stream).text();
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  kv = createKVNamespace(TEST_DIR, "test-ns");
});

afterEach(() => {
  kv?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("KV Namespace", () => {
  test("put and get text", async () => {
    await kv.put("hello", "world");
    const value = await kv.get("hello");
    expect(value).toBe("world");
  });

  test("get returns null for missing key", async () => {
    const value = await kv.get("nonexistent");
    expect(value).toBeNull();
  });

  test("get with type json", async () => {
    await kv.put("data", JSON.stringify({ foo: "bar" }));
    const value = await kv.get("data", "json") as { foo: string };
    expect(value.foo).toBe("bar");
  });

  test("get with options object { type: 'json' }", async () => {
    await kv.put("data", JSON.stringify({ answer: 42 }));
    const value = await kv.get("data", { type: "json" }) as { answer: number };
    expect(value).toEqual({ answer: 42 });
  });

  test("get with type arrayBuffer", async () => {
    await kv.put("binary", "hello");
    const value = await kv.get("binary", "arrayBuffer") as ArrayBuffer;

    expect(value).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(value)).toBe("hello");
  });

  test("get with type stream", async () => {
    await kv.put("stream-test", "streamed");
    const value = await kv.get("stream-test", "stream") as ReadableStream;

    expect(value).toBeInstanceOf(ReadableStream);
    expect(await readStreamText(value)).toBe("streamed");
  });

  test("put with ArrayBuffer value", async () => {
    const data = new TextEncoder().encode("binary data");
    await kv.put("binary", data.buffer as ArrayBuffer);

    const value = await kv.get("binary");
    expect(value).toBe("binary data");
  });

  test("put with ArrayBufferView value", async () => {
    const source = Uint8Array.from([0, 65, 66, 67, 0]);
    const view = source.subarray(1, 4);

    await kv.put("view", view);
    expect(await kv.get("view")).toBe("ABC");
  });

  test("put with ReadableStream value", async () => {
    await kv.put("stream-put", streamFromString("stream value"));
    expect(await kv.get("stream-put")).toBe("stream value");
  });

  test("put stores expirationTtl and metadata together", async () => {
    await kv.put("combo", "value", {
      expirationTtl: 60,
      metadata: { kind: "combo", version: 1 },
    });

    const result = await kv.list<{ kind: string; version: number }>();
    const entry = result.keys.find((key) => key.name === "combo");

    expect(entry).toBeDefined();
    expect(entry!.expiration).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(entry!.metadata).toEqual({ kind: "combo", version: 1 });
  });

  test("delete removes key", async () => {
    await kv.put("to-delete", "value");
    await kv.delete("to-delete");

    const value = await kv.get("to-delete");
    expect(value).toBeNull();
  });

  test("delete of non-existent key does not throw", async () => {
    await expect(kv.delete("missing-key")).resolves.toBeUndefined();
  });

  test("put with TTL expires key", async () => {
    await kv.put("ttl-key", "value", { expirationTtl: 1 });

    const value = await kv.get("ttl-key");
    expect(value).toBe("value");

    await Bun.sleep(1500);

    const expired = await kv.get("ttl-key");
    expect(expired).toBeNull();
  });

  test("TTL behavior keeps key visible before expiry and removes it after expiry", async () => {
    await kv.put("ttl-visibility", "value", { expirationTtl: 1 });

    expect(await kv.get("ttl-visibility")).toBe("value");
    await Bun.sleep(1100);
    expect(await kv.get("ttl-visibility")).toBeNull();
  });

  test("put with absolute expiration", async () => {
    const futureExpiration = Math.floor(Date.now() / 1000) + 1;
    await kv.put("exp-key", "value", { expiration: futureExpiration });

    const value = await kv.get("exp-key");
    expect(value).toBe("value");

    await Bun.sleep(1500);

    const expired = await kv.get("exp-key");
    expect(expired).toBeNull();
  });

  test("put with metadata", async () => {
    await kv.put("meta-key", "value", { metadata: { type: "test", version: 1 } });

    const result = await kv.getWithMetadata<{ type: string; version: number }>("meta-key");
    expect(result.value).toBe("value");
    expect(result.metadata).toEqual({ type: "test", version: 1 });
    expect(result.cacheStatus).toBeNull();
  });

  test("getWithMetadata returns null for missing key", async () => {
    const result = await kv.getWithMetadata("nonexistent");
    expect(result.value).toBeNull();
    expect(result.metadata).toBeNull();
    expect(result.cacheStatus).toBeNull();
  });

  test("getWithMetadata for text returns value and metadata", async () => {
    await kv.put("text-meta", "hello", { metadata: { language: "en" } });

    const result = await kv.getWithMetadata<{ language: string }>("text-meta");
    expect(result.value).toBe("hello");
    expect(result.metadata).toEqual({ language: "en" });
  });

  test("getWithMetadata for json returns parsed value and metadata", async () => {
    await kv.put("json-meta", JSON.stringify({ foo: "bar" }), { metadata: { version: 2 } });

    const result = await kv.getWithMetadata<{ foo: string }, { version: number }>("json-meta", "json");
    expect(result.value).toEqual({ foo: "bar" });
    expect(result.metadata).toEqual({ version: 2 });
  });

  test("getWithMetadata for arrayBuffer returns binary data and metadata", async () => {
    const bytes = Uint8Array.from([1, 2, 3, 4]);
    await kv.put("buffer-meta", bytes, { metadata: { type: "bytes" } });

    const result = await kv.getWithMetadata<{ type: string }>("buffer-meta", "arrayBuffer");
    expect(Array.from(new Uint8Array(result.value as ArrayBuffer))).toEqual([1, 2, 3, 4]);
    expect(result.metadata).toEqual({ type: "bytes" });
  });

  test("getWithMetadata for stream returns stream and metadata", async () => {
    await kv.put("stream-meta", streamFromString("stream body"), { metadata: { streamed: true } });

    const result = await kv.getWithMetadata<{ streamed: boolean }>("stream-meta", "stream");
    expect(result.value).toBeInstanceOf(ReadableStream);
    expect(await readStreamText(result.value as ReadableStream)).toBe("stream body");
    expect(result.metadata).toEqual({ streamed: true });
  });

  test("getWithMetadata returns null metadata when none was stored", async () => {
    await kv.put("plain", "value");

    const result = await kv.getWithMetadata("plain");
    expect(result.value).toBe("value");
    expect(result.metadata).toBeNull();
  });

  test("list returns all keys", async () => {
    await kv.put("a", "1");
    await kv.put("b", "2");
    await kv.put("c", "3");

    const result = await kv.list();
    expect(result.keys.length).toBe(3);
    expect(result.list_complete).toBe(true);
    expect(result.cacheStatus).toBeNull();
    expect(result.keys.map((k) => k.name)).toEqual(["a", "b", "c"]);
  });

  test("list with prefix filter", async () => {
    await kv.put("user:1", "Alice");
    await kv.put("user:2", "Bob");
    await kv.put("post:1", "Hello");

    const result = await kv.list({ prefix: "user:" });
    expect(result.keys.length).toBe(2);
    expect(result.keys.map((k) => k.name)).toEqual(["user:1", "user:2"]);
  });

  test("list with limit and cursor pagination", async () => {
    for (let i = 0; i < 5; i++) {
      await kv.put(`key-${i}`, `value-${i}`);
    }

    const page1 = await kv.list({ limit: 2 });
    expect(page1.keys.length).toBe(2);
    expect(page1.list_complete).toBe(false);
    expect(page1.cursor).toBeDefined();

    const page2 = await kv.list({ limit: 2, cursor: page1.cursor! });
    expect(page2.keys.length).toBe(2);
    expect(page2.list_complete).toBe(false);
    expect(page2.cursor).toBeDefined();

    const page3 = await kv.list({ limit: 2, cursor: page2.cursor! });
    expect(page3.keys.length).toBe(1);
    expect(page3.list_complete).toBe(true);
  });

  test("list cursor pagination can exhaustively walk all keys", async () => {
    const names = Array.from({ length: 7 }, (_, i) => `item-${String(i).padStart(2, "0")}`);
    for (const name of names) {
      await kv.put(name, name);
    }

    const seen: string[] = [];
    let cursor: string | undefined;

    do {
      const page = await kv.list({ limit: 3, cursor });
      seen.push(...page.keys.map((key) => key.name));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);

    expect(seen).toEqual(names);
  });

  test("list includes metadata and expiration", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    await kv.put("key-with-meta", "value", { metadata: { foo: "bar" }, expiration: exp });

    const result = await kv.list<{ foo: string }>();
    expect(result.keys.length).toBe(1);
    expect(result.keys[0]!.metadata).toEqual({ foo: "bar" });
    expect(result.keys[0]!.expiration).toBe(exp);
  });

  test("list accepts null prefix and null cursor", async () => {
    await kv.put("alpha", "1");
    await kv.put("beta", "2");

    const result = await kv.list({ prefix: null, cursor: null });
    expect(result.keys.map((key) => key.name)).toEqual(["alpha", "beta"]);
  });

  test("list returns empty results for non-matching prefix", async () => {
    await kv.put("user:1", "Alice");

    const result = await kv.list({ prefix: "post:" });
    expect(result.keys).toEqual([]);
    expect(result.list_complete).toBe(true);
  });

  test("overwrite existing key", async () => {
    await kv.put("key", "value1");
    await kv.put("key", "value2");

    const value = await kv.get("key");
    expect(value).toBe("value2");
  });

  test("put overwriting existing key preserves new metadata", async () => {
    await kv.put("key", "value1", { metadata: { version: 1 } });
    await kv.put("key", "value2", { metadata: { version: 2 } });

    const result = await kv.getWithMetadata<{ version: number }>("key");
    expect(result.value).toBe("value2");
    expect(result.metadata).toEqual({ version: 2 });
  });

  test("put overwriting key clears old metadata when no metadata is provided", async () => {
    await kv.put("key", "value1", { metadata: { version: 1 } });
    await kv.put("key", "value2");

    const result = await kv.getWithMetadata("key");
    expect(result.value).toBe("value2");
    expect(result.metadata).toBeNull();
  });

  test("stores and retrieves large values larger than 1KB", async () => {
    const large = "x".repeat(2048);

    await kv.put("large", large);
    const value = await kv.get("large");

    expect(value).toBe(large);
  });

  test("supports empty string key and empty string value", async () => {
    await kv.put("", "");

    expect(await kv.get("")).toBe("");
    const listed = await kv.list();
    expect(listed.keys.some((key) => key.name === "")).toBe(true);
  });

  test("supports unicode keys and values", async () => {
    const key = "ключ-🔑";
    const value = "こんにちは世界 🌏";

    await kv.put(key, value);
    expect(await kv.get(key)).toBe(value);
  });

  test("binary data round-trips correctly", async () => {
    const bytes = Uint8Array.from([0, 1, 2, 3, 254, 255]);

    await kv.put("binary-roundtrip", bytes);
    const value = await kv.get("binary-roundtrip", "arrayBuffer") as ArrayBuffer;

    expect(Array.from(new Uint8Array(value))).toEqual(Array.from(bytes));
  });

  test("ReadableStream values round-trip as streams", async () => {
    const bytes = Uint8Array.from([65, 66, 67, 68]);

    await kv.put("stream-bytes", streamFromBytes(bytes));
    const value = await kv.get("stream-bytes", "stream") as ReadableStream;

    expect(Array.from(new Uint8Array(await Bun.readableStreamToArrayBuffer(value)))).toEqual([65, 66, 67, 68]);
  });
});
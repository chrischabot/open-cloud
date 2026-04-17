import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  createDurableObjectCoordinator,
  DurableObjectStorageImpl,
  TransactionRolledBack,
  DurableObjectCoordinator,
} from "../src/services/durable-objects.ts";
import type { DurableObjectState } from "../src/types.ts";
import * as fs from "fs";
import * as path from "path";

const TEST_DIR = "/tmp/platform-test-do";

let coordinator: DurableObjectCoordinator;

function createStorage(name: string): DurableObjectStorageImpl {
  return new DurableObjectStorageImpl(path.join(TEST_DIR, "storage", `${name}.sqlite`));
}

async function withStorage(
  name: string,
  fn: (storage: DurableObjectStorageImpl) => Promise<void> | void,
): Promise<void> {
  const storage = createStorage(name);
  try {
    await fn(storage);
  } finally {
    storage.close();
  }
}

async function readJson(response: Response): Promise<any> {
  return await response.json();
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  coordinator = createDurableObjectCoordinator(TEST_DIR);
});

afterEach(() => {
  coordinator?.shutdown();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

class CounterDO {
  constructor(private state: DurableObjectState, _env: Record<string, unknown>) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/increment") {
      const count = ((await this.state.storage.get<number>("count")) ?? 0) + 1;
      await this.state.storage.put("count", count);
      return Response.json({ count });
    }

    if (url.pathname === "/get") {
      const count = (await this.state.storage.get<number>("count")) ?? 0;
      return Response.json({ count });
    }

    return new Response("Not found", { status: 404 });
  }
}

class IdentityDO {
  private readonly instanceId = crypto.randomUUID();
  private seen = 0;

  constructor(_state: DurableObjectState, _env: Record<string, unknown>) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/id") {
      this.seen += 1;
      return Response.json({ instanceId: this.instanceId, seen: this.seen });
    }

    return new Response("Not found", { status: 404 });
  }
}

class SequentialDO {
  private active = 0;
  private maxActive = 0;
  private sequence = 0;

  constructor(_state: DurableObjectState, _env: Record<string, unknown>) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/work") {
      return new Response("Not found", { status: 404 });
    }

    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const sequence = ++this.sequence;

    await Bun.sleep(25);

    const maxActive = this.maxActive;
    this.active -= 1;

    return Response.json({ sequence, maxActive });
  }
}

class AlarmDO {
  constructor(private state: DurableObjectState, _env: Record<string, unknown>) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/set") {
      await this.state.storage.setAlarm(Date.now() + 25);
      return new Response("scheduled");
    }

    if (url.pathname === "/count") {
      const count = (await this.state.storage.get<number>("alarmCount")) ?? 0;
      return Response.json({ count });
    }

    return new Response("Not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    const count = ((await this.state.storage.get<number>("alarmCount")) ?? 0) + 1;
    await this.state.storage.put("alarmCount", count);
  }
}

describe("Durable Objects Storage", () => {
  test("get and put single values", async () => {
    await withStorage("single", async (storage) => {
      await storage.put("key1", "value1");
      const val = await storage.get<string>("key1");
      expect(val).toBe("value1");
    });
  });

  test("get returns undefined for missing key", async () => {
    await withStorage("missing", async (storage) => {
      const val = await storage.get("nonexistent");
      expect(val).toBeUndefined();
    });
  });

  test("get multiple keys", async () => {
    await withStorage("multi-get", async (storage) => {
      await storage.put("a", 1);
      await storage.put("b", 2);

      const result = await storage.get<number>(["a", "b", "c"]) as Map<string, number>;
      expect(result.get("a")).toBe(1);
      expect(result.get("b")).toBe(2);
      expect(result.has("c")).toBe(false);
    });
  });

  test("get([]) returns an empty Map", async () => {
    await withStorage("empty-get-array", async (storage) => {
      const result = await storage.get([]) as Map<string, unknown>;
      expect(result).toBeInstanceOf(Map);
      expect(result.size).toBe(0);
    });
  });

  test("put multiple entries", async () => {
    await withStorage("multi-put", async (storage) => {
      await storage.put({ x: 10, y: 20, z: 30 });

      expect(await storage.get<number>("x")).toBe(10);
      expect(await storage.get<number>("y")).toBe(20);
      expect(await storage.get<number>("z")).toBe(30);
    });
  });

  test("delete single key returns boolean", async () => {
    await withStorage("delete-single", async (storage) => {
      await storage.put("key", "value");

      const deleted = await storage.delete("key");
      expect(deleted).toBe(true);
      expect(await storage.get("key")).toBeUndefined();
    });
  });

  test("delete multiple keys returns count", async () => {
    await withStorage("delete-multi", async (storage) => {
      await storage.put({ a: 1, b: 2, c: 3 });

      const deleted = await storage.delete(["a", "missing", "c"]);
      expect(deleted).toBe(2);

      const remaining = await storage.list<number>();
      expect(Array.from(remaining.entries())).toEqual([["b", 2]]);
    });
  });

  test("delete returns false and 0 for missing keys", async () => {
    await withStorage("delete-missing", async (storage) => {
      expect(await storage.delete("nope")).toBe(false);
      expect(await storage.delete(["nope-a", "nope-b"])).toBe(0);
    });
  });

  test("deleteAll removes everything", async () => {
    await withStorage("delete-all", async (storage) => {
      await storage.put({ a: 1, b: 2, c: 3 });
      await storage.deleteAll();

      const result = await storage.list();
      expect(result.size).toBe(0);
    });
  });

  test("list() supports all major option variants", async () => {
    await withStorage("list-options", async (storage) => {
      await storage.put({
        "item:01": "a",
        "item:02": "b",
        "item:03": "c",
        "item:04": "d",
        "other:01": "z",
      });

      const all = await storage.list<string>();
      expect(Array.from(all.keys())).toEqual(["item:01", "item:02", "item:03", "item:04", "other:01"]);

      const prefix = await storage.list<string>({ prefix: "item:" });
      expect(Array.from(prefix.keys())).toEqual(["item:01", "item:02", "item:03", "item:04"]);

      const limited = await storage.list<string>({ limit: 2 });
      expect(Array.from(limited.keys())).toEqual(["item:01", "item:02"]);

      const start = await storage.list<string>({ start: "item:02" });
      expect(Array.from(start.keys())).toEqual(["item:02", "item:03", "item:04", "other:01"]);

      const startAfter = await storage.list<string>({ startAfter: "item:02" });
      expect(Array.from(startAfter.keys())).toEqual(["item:03", "item:04", "other:01"]);

      const end = await storage.list<string>({ end: "item:04" });
      expect(Array.from(end.keys())).toEqual(["item:01", "item:02", "item:03"]);

      const reverse = await storage.list<string>({ reverse: true });
      expect(Array.from(reverse.keys())).toEqual(["other:01", "item:04", "item:03", "item:02", "item:01"]);
    });
  });

  test("list() supports combined options", async () => {
    await withStorage("list-combined", async (storage) => {
      await storage.put({
        "user:01": "Alice",
        "user:02": "Bob",
        "user:03": "Carol",
        "user:04": "Dave",
        "zeta:01": "Other",
      });

      const result = await storage.list<string>({
        prefix: "user:",
        start: "user:02",
        end: "user:04",
        reverse: true,
        limit: 2,
      });

      expect(Array.from(result.entries())).toEqual([
        ["user:03", "Carol"],
        ["user:02", "Bob"],
      ]);
    });
  });

  test("transaction commits on success", async () => {
    await withStorage("txn-commit", async (storage) => {
      await storage.transaction(async (txn) => {
        await txn.put("a", 1);
        await txn.put("b", 2);
      });

      expect(await storage.get<number>("a")).toBe(1);
      expect(await storage.get<number>("b")).toBe(2);
    });
  });

  test("transaction rolls back on error", async () => {
    await withStorage("txn-error", async (storage) => {
      try {
        await storage.transaction(async (txn) => {
          await txn.put("should-not-exist", "value");
          throw new Error("test error");
        });
      } catch (e: any) {
        expect(e.message).toBe("test error");
      }

      expect(await storage.get("should-not-exist")).toBeUndefined();
    });
  });

  test("transaction rollback() throws TransactionRolledBack", async () => {
    await withStorage("txn-rollback", async (storage) => {
      try {
        await storage.transaction(async (txn) => {
          await txn.put("rolled-back", "value");
          txn.rollback();
        });
      } catch (e) {
        expect(e).toBeInstanceOf(TransactionRolledBack);
      }

      expect(await storage.get("rolled-back")).toBeUndefined();
    });
  });

  test("alarm get/set/delete", async () => {
    await withStorage("alarm-basic", async (storage) => {
      expect(await storage.getAlarm()).toBeNull();

      await storage.setAlarm(Date.now() + 60_000);
      const alarm = await storage.getAlarm();
      expect(alarm).not.toBeNull();

      await storage.deleteAlarm();
      expect(await storage.getAlarm()).toBeNull();
    });
  });

  test("alarm accepts Date objects", async () => {
    await withStorage("alarm-date", async (storage) => {
      const scheduled = new Date(Date.now() + 30_000);

      await storage.setAlarm(scheduled);
      expect(await storage.getAlarm()).toBe(scheduled.getTime());
    });
  });
});

describe("Durable Objects Coordinator", () => {
  test("namespace idFromName is deterministic", () => {
    coordinator.registerClass("Counter", CounterDO as any);
    const ns = coordinator.createNamespace("Counter");

    const id1 = ns.idFromName("room-123");
    const id2 = ns.idFromName("room-123");

    expect(id1.toString()).toBe(id2.toString());
    expect(id1.name).toBe("room-123");
    expect(id1.equals(id2)).toBe(true);
  });

  test("namespace newUniqueId generates unique IDs", () => {
    coordinator.registerClass("Counter", CounterDO as any);
    const ns = coordinator.createNamespace("Counter");

    const id1 = ns.newUniqueId();
    const id2 = ns.newUniqueId();

    expect(id1.toString()).not.toBe(id2.toString());
    expect(id1.equals(id2)).toBe(false);
  });

  test("namespace idFromString recreates the same ID", () => {
    coordinator.registerClass("Counter", CounterDO as any);
    const ns = coordinator.createNamespace("Counter");

    const id = ns.idFromString("abc123");
    const same = ns.idFromString("abc123");
    const different = ns.idFromString("xyz789");

    expect(id.toString()).toBe("abc123");
    expect(id.equals(same)).toBe(true);
    expect(id.equals(different)).toBe(false);
  });

  test("stub.fetch dispatches to DO instance", async () => {
    coordinator.registerClass("Counter", CounterDO as any);
    const ns = coordinator.createNamespace("Counter");
    const id = ns.idFromName("test-counter");
    const stub = ns.get(id);

    const res1 = await stub.fetch("http://internal/increment");
    expect((await readJson(res1)).count).toBe(1);

    const res2 = await stub.fetch("http://internal/increment");
    expect((await readJson(res2)).count).toBe(2);

    const res3 = await stub.fetch("http://internal/get");
    expect((await readJson(res3)).count).toBe(2);
  });

  test("same ID routes to the same instance and preserves in-memory state", async () => {
    coordinator.registerClass("Identity", IdentityDO as any);
    const ns = coordinator.createNamespace("Identity");
    const id = ns.idFromName("shared");
    const stub1 = ns.get(id);
    const stub2 = ns.get(id);

    const first = await readJson(await stub1.fetch("http://internal/id"));
    const second = await readJson(await stub2.fetch("http://internal/id"));

    expect(first.instanceId).toBe(second.instanceId);
    expect(first.seen).toBe(1);
    expect(second.seen).toBe(2);
  });

  test("different IDs route to different instances", async () => {
    coordinator.registerClass("Identity", IdentityDO as any);
    const ns = coordinator.createNamespace("Identity");

    const a = ns.get(ns.idFromName("a"));
    const b = ns.get(ns.idFromName("b"));

    const first = await readJson(await a.fetch("http://internal/id"));
    const second = await readJson(await b.fetch("http://internal/id"));

    expect(first.instanceId).not.toBe(second.instanceId);
    expect(first.seen).toBe(1);
    expect(second.seen).toBe(1);
  });

  test("different IDs preserve separate storage state", async () => {
    coordinator.registerClass("Counter", CounterDO as any);
    const ns = coordinator.createNamespace("Counter");

    const alpha = ns.get(ns.idFromName("alpha"));
    const beta = ns.get(ns.idFromName("beta"));

    await alpha.fetch("http://internal/increment");
    await alpha.fetch("http://internal/increment");

    const betaState = await readJson(await beta.fetch("http://internal/get"));
    const alphaState = await readJson(await alpha.fetch("http://internal/get"));

    expect(alphaState.count).toBe(2);
    expect(betaState.count).toBe(0);
  });

  test("requests to the same instance are processed sequentially", async () => {
    coordinator.registerClass("Sequential", SequentialDO as any);
    const ns = coordinator.createNamespace("Sequential");
    const stub = ns.get(ns.idFromName("sequential"));

    const responses = await Promise.all([
      stub.fetch("http://internal/work"),
      stub.fetch("http://internal/work"),
      stub.fetch("http://internal/work"),
    ]);

    const payloads = await Promise.all(responses.map((response) => readJson(response)));

    expect(payloads.map((payload) => payload.sequence)).toEqual([1, 2, 3]);
    expect(payloads.every((payload) => payload.maxActive === 1)).toBe(true);
  });

  test("alarm fires and calls the Durable Object alarm handler", async () => {
    coordinator.registerClass("Alarm", AlarmDO as any);
    const ns = coordinator.createNamespace("Alarm");
    const stub = ns.get(ns.idFromName("alarm-room"));

    await stub.fetch("http://internal/set");
    await Bun.sleep(100);

    const result = await readJson(await stub.fetch("http://internal/count"));
    expect(result.count).toBe(1);
  });
});
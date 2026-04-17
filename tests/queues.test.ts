import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createQueueBroker, QueueBroker } from "../src/services/queues.ts";
import type { MessageBatch } from "../src/types.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-queues";

let broker: QueueBroker;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function queryOne<T>(sql: string, ...params: unknown[]): T {
  return broker.getDatabase().query(sql).get(...params) as T;
}

function queryAll<T>(sql: string, ...params: unknown[]): T[] {
  return broker.getDatabase().query(sql).all(...params) as T[];
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  broker = createQueueBroker(TEST_DIR, { pollIntervalMs: 100, maxRetries: 2 });
});

afterEach(() => {
  broker?.shutdown();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Queue Producer", () => {
  test("send with json contentType by default", async () => {
    const producer = broker.createProducer<any>("test-queue");
    await producer.send({ hello: "world" });

    const row = queryOne<{ content_type: string; body: Uint8Array }>(
      "SELECT content_type, body FROM messages WHERE queue_name = ?",
      "test-queue",
    );

    expect(row.content_type).toBe("json");
    expect(JSON.parse(decode(row.body))).toEqual({ hello: "world" });
  });

  test("send with text contentType", async () => {
    const producer = broker.createProducer<any>("text-queue");
    await producer.send("plain text", { contentType: "text" });

    const row = queryOne<{ content_type: string; body: Uint8Array }>(
      "SELECT content_type, body FROM messages WHERE queue_name = ?",
      "text-queue",
    );

    expect(row.content_type).toBe("text");
    expect(decode(row.body)).toBe("plain text");
  });

  test("send with bytes contentType", async () => {
    const producer = broker.createProducer<any>("bytes-queue");
    const bytes = Uint8Array.from([1, 2, 3, 255]);

    await producer.send(bytes, { contentType: "bytes" });

    const row = queryOne<{ content_type: string; body: Uint8Array }>(
      "SELECT content_type, body FROM messages WHERE queue_name = ?",
      "bytes-queue",
    );

    expect(row.content_type).toBe("bytes");
    expect(Array.from(row.body)).toEqual([1, 2, 3, 255]);
  });

  test("send with delaySeconds", async () => {
    const producer = broker.createProducer<any>("delay-queue");
    const before = nowSeconds();

    await producer.send("delayed", { delaySeconds: 5 });

    const row = queryOne<{ visible_at: number }>(
      "SELECT visible_at FROM messages WHERE queue_name = ?",
      "delay-queue",
    );

    expect(row.visible_at).toBeGreaterThanOrEqual(before + 5);
    expect(row.visible_at).toBeLessThanOrEqual(before + 6);
  });

  test("sendBatch multiple messages", async () => {
    const producer = broker.createProducer<any>("test-queue");
    await producer.sendBatch([
      { body: { msg: "one" } },
      { body: { msg: "two" } },
      { body: { msg: "three" } },
    ]);

    const count = queryOne<{ c: number }>(
      "SELECT COUNT(*) as c FROM messages WHERE queue_name = ?",
      "test-queue",
    );

    expect(count.c).toBe(3);
  });

  test("sendBatch with mixed content types", async () => {
    const producer = broker.createProducer<any>("mixed-queue");

    await producer.sendBatch([
      { body: { msg: "json" } },
      { body: "text body", contentType: "text" },
      { body: Uint8Array.from([7, 8, 9]), contentType: "bytes" },
    ]);

    const rows = queryAll<{ content_type: string; body: Uint8Array }>(
      "SELECT content_type, body FROM messages WHERE queue_name = ? ORDER BY id ASC",
      "mixed-queue",
    );

    expect(rows.map((row) => row.content_type)).toEqual(["json", "text", "bytes"]);
    expect(JSON.parse(decode(rows[0]!.body))).toEqual({ msg: "json" });
    expect(decode(rows[1]!.body)).toBe("text body");
    expect(Array.from(rows[2]!.body)).toEqual([7, 8, 9]);
  });

  test("sendBatch with batch-level delaySeconds", async () => {
    const producer = broker.createProducer<any>("batch-delay-queue");
    const before = nowSeconds();

    await producer.sendBatch(
      [
        { body: "one" },
        { body: "two" },
      ],
      { delaySeconds: 3 },
    );

    const rows = queryAll<{ visible_at: number }>(
      "SELECT visible_at FROM messages WHERE queue_name = ? ORDER BY id ASC",
      "batch-delay-queue",
    );

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.visible_at).toBeGreaterThanOrEqual(before + 3);
      expect(row.visible_at).toBeLessThanOrEqual(before + 4);
    }
  });

  test("sendBatch with per-message delaySeconds overrides batch delay", async () => {
    const producer = broker.createProducer<any>("per-message-delay-queue");
    const before = nowSeconds();

    await producer.sendBatch(
      [
        { body: "default-delay" },
        { body: "override-delay", delaySeconds: 1 },
      ],
      { delaySeconds: 4 },
    );

    const rows = queryAll<{ body: Uint8Array; visible_at: number }>(
      "SELECT body, visible_at FROM messages WHERE queue_name = ? ORDER BY id ASC",
      "per-message-delay-queue",
    );

    expect(JSON.parse(decode(rows[0]!.body))).toBe("default-delay");
    expect(rows[0]!.visible_at).toBeGreaterThanOrEqual(before + 4);
    expect(rows[0]!.visible_at).toBeLessThanOrEqual(before + 5);

    expect(JSON.parse(decode(rows[1]!.body))).toBe("override-delay");
    expect(rows[1]!.visible_at).toBeGreaterThanOrEqual(before + 1);
    expect(rows[1]!.visible_at).toBeLessThanOrEqual(before + 2);
  });
});

describe("Queue Broker", () => {
  test("delivers messages to consumer and exposes id, timestamp, body, attempts, and batch.queue", async () => {
    const producer = broker.createProducer<any>("delivery-queue");
    await producer.send({ data: "test-message" });

    let captured: {
      queue: string;
      id: string;
      timestamp: Date;
      body: unknown;
      attempts: number;
    } | null = null;

    broker.registerConsumer("delivery-queue", async (batch: MessageBatch) => {
      const msg = batch.messages[0]!;
      captured = {
        queue: batch.queue,
        id: msg.id,
        timestamp: msg.timestamp,
        body: msg.body,
        attempts: msg.attempts,
      };
      msg.ack();
    });

    await broker.deliverAll();

    expect(captured).not.toBeNull();
    expect(captured!.queue).toBe("delivery-queue");
    expect(captured!.id).toMatch(/^\d+$/);
    expect(captured!.timestamp).toBeInstanceOf(Date);
    expect(Math.abs(Date.now() - captured!.timestamp.getTime())).toBeLessThan(10_000);
    expect(captured!.body).toEqual({ data: "test-message" });
    expect(captured!.attempts).toBe(1);

    const count = queryOne<{ c: number }>(
      "SELECT COUNT(*) as c FROM messages WHERE queue_name = ?",
      "delivery-queue",
    );
    expect(count.c).toBe(0);
  });

  test("ack() removes a single message", async () => {
    const producer = broker.createProducer<any>("ack-queue");
    await producer.send({ data: "ack-me" });

    broker.registerConsumer("ack-queue", async (batch: MessageBatch) => {
      batch.messages[0]!.ack();
    });

    await broker.deliverAll();

    const count = queryOne<{ c: number }>(
      "SELECT COUNT(*) as c FROM messages WHERE queue_name = ?",
      "ack-queue",
    );
    expect(count.c).toBe(0);
  });

  test("ackAll() acknowledges entire batch", async () => {
    const producer = broker.createProducer<any>("ack-all-queue");
    await producer.sendBatch([
      { body: "msg1" },
      { body: "msg2" },
    ]);

    broker.registerConsumer("ack-all-queue", async (batch: MessageBatch) => {
      batch.ackAll();
    });

    await broker.deliverAll();

    const count = queryOne<{ c: number }>(
      "SELECT COUNT(*) as c FROM messages WHERE queue_name = ?",
      "ack-all-queue",
    );
    expect(count.c).toBe(0);
  });

  test("retry() re-enqueues a message with explicit delaySeconds", async () => {
    const producer = broker.createProducer<any>("retry-queue");
    await producer.send({ data: "retry-me" });

    const before = nowSeconds();

    broker.registerConsumer("retry-queue", async (batch: MessageBatch) => {
      batch.messages[0]!.retry({ delaySeconds: 5 });
    });

    await broker.deliverAll();

    const msg = queryOne<{ status: string; attempts: number; visible_at: number }>(
      "SELECT status, attempts, visible_at FROM messages WHERE queue_name = ?",
      "retry-queue",
    );

    expect(msg.status).toBe("pending");
    expect(msg.attempts).toBe(1);
    expect(msg.visible_at).toBeGreaterThanOrEqual(before + 5);
    expect(msg.visible_at).toBeLessThanOrEqual(before + 6);
  });

  test("retry() without delaySeconds uses backoff", async () => {
    const producer = broker.createProducer<any>("backoff-queue");
    await producer.send({ data: "retry-me" });

    const before = nowSeconds();

    broker.registerConsumer("backoff-queue", async (batch: MessageBatch) => {
      batch.messages[0]!.retry();
    });

    await broker.deliverAll();

    const msg = queryOne<{ status: string; attempts: number; visible_at: number }>(
      "SELECT status, attempts, visible_at FROM messages WHERE queue_name = ?",
      "backoff-queue",
    );

    expect(msg.status).toBe("pending");
    expect(msg.attempts).toBe(1);
    expect(msg.visible_at).toBeGreaterThanOrEqual(before + 2);
    expect(msg.visible_at).toBeLessThanOrEqual(before + 3);
  });

  test("retryAll() re-enqueues all messages", async () => {
    const producer = broker.createProducer<any>("retry-all-queue");
    await producer.sendBatch([
      { body: "one" },
      { body: "two" },
    ]);

    broker.registerConsumer("retry-all-queue", async (batch: MessageBatch) => {
      batch.retryAll({ delaySeconds: 0 });
    });

    await broker.deliverAll();

    const rows = queryAll<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM messages WHERE queue_name = ? ORDER BY id ASC",
      "retry-all-queue",
    );

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.status)).toEqual(["pending", "pending"]);
    expect(rows.map((row) => row.attempts)).toEqual([1, 1]);
  });

  test("consumer exception triggers retryAll behavior", async () => {
    const producer = broker.createProducer<any>("throwing-queue");
    await producer.send("boom");

    broker.registerConsumer("throwing-queue", async () => {
      throw new Error("consumer failed");
    });

    await broker.deliverAll();

    const row = queryOne<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM messages WHERE queue_name = ?",
      "throwing-queue",
    );

    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
  });

  test("exceeded retries moves messages to dead letters", async () => {
    const producer = broker.createProducer<any>("dead-queue");
    await producer.send({ data: "will-die" });

    broker.registerConsumer("dead-queue", async (batch: MessageBatch) => {
      for (const msg of batch.messages) {
        msg.retry({ delaySeconds: 0 });
      }
    });

    await broker.deliverAll();
    await Bun.sleep(10);
    await broker.deliverAll();

    const deadCount = queryOne<{ c: number }>(
      "SELECT COUNT(*) as c FROM dead_letters WHERE queue_name = ?",
      "dead-queue",
    );
    const liveCount = queryOne<{ c: number }>(
      "SELECT COUNT(*) as c FROM messages WHERE queue_name = ?",
      "dead-queue",
    );

    expect(deadCount.c).toBe(1);
    expect(liveCount.c).toBe(0);
  });

  test("no consumer registered means no delivery occurs", async () => {
    const producer = broker.createProducer<any>("orphan-queue");
    await producer.send({ data: "orphan" });

    await broker.deliverAll();

    const row = queryOne<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM messages WHERE queue_name = ?",
      "orphan-queue",
    );

    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
  });

  test("multiple queues deliver to separate consumers", async () => {
    const alpha = broker.createProducer<any>("alpha-queue");
    const beta = broker.createProducer<any>("beta-queue");

    await alpha.send("a");
    await beta.send("b");

    const seen: Array<{ queue: string; body: unknown }> = [];

    broker.registerConsumer("alpha-queue", async (batch: MessageBatch) => {
      seen.push({ queue: batch.queue, body: batch.messages[0]!.body });
      batch.ackAll();
    });

    broker.registerConsumer("beta-queue", async (batch: MessageBatch) => {
      seen.push({ queue: batch.queue, body: batch.messages[0]!.body });
      batch.ackAll();
    });

    await broker.deliverAll();

    expect(seen).toEqual([
      { queue: "alpha-queue", body: "a" },
      { queue: "beta-queue", body: "b" },
    ]);
  });

  test("message.attempts increments on retry", async () => {
    const producer = broker.createProducer<any>("attempts-queue");
    await producer.send("retry twice");

    const seenAttempts: number[] = [];

    broker.registerConsumer("attempts-queue", async (batch: MessageBatch) => {
      const msg = batch.messages[0]!;
      seenAttempts.push(msg.attempts);

      if (msg.attempts === 1) {
        msg.retry({ delaySeconds: 0 });
      } else {
        msg.ack();
      }
    });

    await broker.deliverAll();
    await broker.deliverAll();

    expect(seenAttempts).toEqual([1, 2]);
  });

  test("default behavior with no ack or retry is implicit ack", async () => {
    const producer = broker.createProducer<any>("implicit-ack-queue");
    await producer.send("implicit");

    broker.registerConsumer("implicit-ack-queue", async () => {
      // Intentionally no ack() or retry()
    });

    await broker.deliverAll();

    const count = queryOne<{ c: number }>(
      "SELECT COUNT(*) as c FROM messages WHERE queue_name = ?",
      "implicit-ack-queue",
    );
    expect(count.c).toBe(0);
  });
});
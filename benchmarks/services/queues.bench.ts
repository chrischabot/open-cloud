import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createQueueBroker, type QueueBroker, type QueueProducer } from "../../src/services/queues.ts";
import type { MessageBatch } from "../../src/types.ts";

const GROUP = "Queues";

interface QueueCtx {
  broker: QueueBroker;
  producer: QueueProducer<any>;
  dir: string;
}

async function setupQueue(): Promise<QueueCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-q-"));
  const broker = createQueueBroker(dir, { pollIntervalMs: 100 });
  const producer = broker.createProducer<any>("bench-queue");
  return { broker, producer, dir };
}

async function teardownQueue(ctx: unknown): Promise<void> {
  const { broker, dir } = ctx as QueueCtx;
  broker.shutdown();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runQueueBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  // send (small JSON)
  results.push(await bench({
    group: GROUP,
    name: "send",
    tag: "small",
    setup: setupQueue,
    teardown: teardownQueue,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as QueueCtx;
      await c.producer.send({ id: i, type: "test" });
    },
  }));

  // send (medium JSON)
  results.push(await bench({
    group: GROUP,
    name: "send",
    tag: "medium",
    setup: setupQueue,
    teardown: teardownQueue,
    iterations: 3000,
    fn: async (ctx, i) => {
      const c = ctx as QueueCtx;
      await c.producer.send({
        id: i,
        type: "event",
        payload: { items: Array.from({ length: 50 }, (_, j) => ({ index: j, name: `item-${j}` })) },
      });
    },
  }));

  // sendBatch (10 messages)
  results.push(await bench({
    group: GROUP,
    name: "sendBatch",
    tag: "10 msgs",
    setup: setupQueue,
    teardown: teardownQueue,
    iterations: 2000,
    fn: async (ctx, i) => {
      const c = ctx as QueueCtx;
      const messages = Array.from({ length: 10 }, (_, j) => ({ body: { id: i * 10 + j } }));
      await c.producer.sendBatch(messages);
    },
  }));

  // sendBatch (100 messages)
  results.push(await bench({
    group: GROUP,
    name: "sendBatch",
    tag: "100 msgs",
    setup: setupQueue,
    teardown: teardownQueue,
    iterations: 500,
    fn: async (ctx, i) => {
      const c = ctx as QueueCtx;
      const messages = Array.from({ length: 100 }, (_, j) => ({ body: { id: i * 100 + j } }));
      await c.producer.sendBatch(messages);
    },
  }));

  // End-to-end: produce + consume one message
  results.push(await bench({
    group: GROUP,
    name: "produce + consume",
    tag: "end-to-end",
    setup: async () => {
      const ctx = await setupQueue();
      let consumeResolve: (() => void) | null = null;

      ctx.broker.registerConsumer("bench-queue-e2e", async (batch: MessageBatch) => {
        for (const msg of batch.messages) msg.ack();
        if (consumeResolve) {
          const r = consumeResolve;
          consumeResolve = null;
          r();
        }
      });

      const producer = ctx.broker.createProducer<any>("bench-queue-e2e");
      return { ...ctx, producer, setResolve: (r: () => void) => { consumeResolve = r; } };
    },
    teardown: teardownQueue,
    iterations: 1000,
    fn: async (ctx, i) => {
      const c = ctx as any;
      const consumed = new Promise<void>((resolve) => c.setResolve(resolve));
      await c.producer.send({ id: i });
      await c.broker.deliverAll();
      await consumed;
    },
  }));

  return results;
}
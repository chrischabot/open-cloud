# Queues

Persistent at-least-once message queue with retries, dead-letter, and batch consumers.

## What it is

Cloudflare Queues are producer/consumer pipes between workers: one worker pushes messages, another worker's `queue()` handler receives them in batches. Messages are acked per-message; failures retry with backoff and eventually land in a dead-letter queue. `open-cloud` implements this end-to-end:

- Single SQLite at `{dataDir}/queues.sqlite`
- Polling loop (default 1 s) claims `pending` rows, dispatches a batch to the consumer worker
- Crash recovery — any row stuck in `processing` on startup is returned to `pending`
- Retry backoff is exponential with jitter, dead-letter after configurable max retries

## How to use

Producer side — just bind the queue:

```typescript
bindings: {
  MAIL: { type: "queue", name: "MAIL", resourceId: "mail-out" },
}
```

```typescript
await env.MAIL.send({ to: "ada@example.com", subject: "Hello" });
await env.MAIL.sendBatch([
  { body: { to: "a@x" } },
  { body: { to: "b@x" }, delaySeconds: 60 },
]);
```

Consumer worker exposes a `queue` handler. It's activated by the scheduler; you don't HTTP-address it:

```typescript
export default {
  async queue(batch: MessageBatch, env, ctx) {
    for (const msg of batch.messages) {
      try {
        await sendEmail(msg.body);
        msg.ack();
      } catch {
        msg.retry({ delaySeconds: 30 });
      }
    }
  },
};
```

Wire the worker as a consumer when deploying:

```typescript
await server.deployWorker({
  id: "mail-sender",
  name: "mail-sender",
  scriptPath: "./workers/mail-sender.ts",
  queueConsumers: [{ queue: "mail-out", batchSize: 25, maxRetries: 5 }],
});
```

## API

```typescript
interface Queue<T = unknown> {
  send(body: T, options?: { delaySeconds?: number; contentType?: "text" | "json" | "bytes" | "v8" }): Promise<void>;
  sendBatch(messages: { body: T; delaySeconds?: number; contentType?: string }[]): Promise<void>;
}

interface MessageBatch<T = unknown> {
  readonly queue: string;
  readonly messages: Message<T>[];
  ackAll(): void;
  retryAll(options?: { delaySeconds?: number }): void;
}

interface Message<T = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: T;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/queues/
- **API reference** — https://developers.cloudflare.com/queues/configuration/javascript-apis/
- **TypeScript types** — `@cloudflare/workers-types` → `Queue`, `MessageBatch`, `Message`

## Our docs

### Send

```typescript
await env.MAIL.send({ to: "a@x" });                           // immediate
await env.MAIL.send({ to: "a@x" }, { delaySeconds: 300 });    // visibility delay
```

`sendBatch` is a single transaction — all messages land or none do.

### Consumer lifecycle

1. Broker polls every 1 s (configurable).
2. Eligible rows: `status='pending' AND visibleAt <= now`, ordered by `id`, limited to `batchSize`.
3. Rows flipped to `processing` in a single transaction.
4. Broker calls `worker.queue(batch)` with `waitUntil` tracking.
5. On each message, `ack` → row deleted; `retry` → row flipped to `pending` with incremented `attempts` and backoff.
6. Messages with `attempts >= maxRetries` are moved to `{queue}-dlq` instead of retrying.

### `ackAll` / `retryAll`

Shortcut for uniform outcomes. Anything not explicitly acked or retried within the batch is retried when the batch promise resolves — matches Cloudflare default-on-exception.

### Crash recovery

On startup the broker runs:

```sql
UPDATE messages SET status = 'pending' WHERE status = 'processing';
```

Dead rows become retriable. There's no "in-flight forever" state.

### Dead-letter queues

A DLQ is a regular queue named `{source}-dlq`. You can consume it like any other queue — set up a monitoring worker that forwards DLQ contents to your incident channel.

### Differences from Cloudflare Queues

- **Polling resolution** is 1 s; Cloudflare's is faster but opaque. For tests you can configure a 10 ms poll.
- **No region pinning** — single node.
- **Content type** is stored but not enforced — bodies are JSON-serialized via `JSON.stringify` for non-V8 content types.

### Implementation file map

| File | Role |
|------|------|
| `src/services/queues.ts` | `QueueBroker`, `QueueProducer`, polling loop |
| `src/services/queues/` | Effect v4 wrapper |
| `tests/queues.test.ts` | 474 lines of coverage |
| `benchmarks/services/queues.bench.ts` | Performance suite |

### Performance notes

- `send`: p50 35 µs, p99 110 µs, ~25 000 ops/sec
- `sendBatch` 10 msgs: p50 90 µs
- End-to-end produce → consume: dominated by 1 s poll; set `pollIntervalMs` smaller in tests
- Memory: ~1 MB base + ~100 B per in-flight message

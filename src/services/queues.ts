import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import type {
  Queue,
  QueueSendOptions,
  QueueSendBatchOptions,
  MessageSendRequest,
  Message,
  MessageBatch,
  QueueRetryOptions,
} from "../types.ts";
import { createLogger } from "../logging.ts";

const QUEUE_INIT_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_name TEXT NOT NULL,
  body BLOB NOT NULL,
  content_type TEXT DEFAULT 'json',
  enqueued_at INTEGER DEFAULT (unixepoch()),
  visible_at INTEGER DEFAULT (unixepoch()),
  attempts INTEGER DEFAULT 0,
  max_retries INTEGER DEFAULT 3,
  status TEXT DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS idx_msg_delivery ON messages(queue_name, status, visible_at);

CREATE TABLE IF NOT EXISTS dead_letters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_name TEXT NOT NULL,
  body BLOB NOT NULL,
  content_type TEXT DEFAULT 'json',
  error_message TEXT,
  attempts INTEGER DEFAULT 0,
  dead_at INTEGER DEFAULT (unixepoch())
);
`;

const logger = createLogger("queues");

export class QueueProducer<Body = unknown> implements Queue<Body> {
  private db: Database;
  private queueName: string;

  constructor(db: Database, queueName: string) {
    this.db = db;
    this.queueName = queueName;
  }

  async send(message: Body, options?: QueueSendOptions): Promise<void> {
    const body = this.serializeBody(message, options?.contentType ?? "json");
    const delaySecs = options?.delaySeconds ?? 0;
    const visibleAt = Math.floor(Date.now() / 1000) + delaySecs;

    this.db.run(
      "INSERT INTO messages (queue_name, body, content_type, visible_at) VALUES (?, ?, ?, ?)",
      [this.queueName, body, options?.contentType ?? "json", visibleAt],
    );
  }

  async sendBatch(messages: Iterable<MessageSendRequest<Body>>, options?: QueueSendBatchOptions): Promise<void> {
    const defaultDelay = options?.delaySeconds ?? 0;
    const stmt = this.db.prepare(
      "INSERT INTO messages (queue_name, body, content_type, visible_at) VALUES (?, ?, ?, ?)"
    );

    const tx = this.db.transaction(() => {
      for (const msg of messages) {
        const body = this.serializeBody(msg.body, msg.contentType ?? "json");
        const delaySecs = msg.delaySeconds ?? defaultDelay;
        const visibleAt = Math.floor(Date.now() / 1000) + delaySecs;
        stmt.run(this.queueName, body, msg.contentType ?? "json", visibleAt);
      }
    });

    tx();
  }

  private serializeBody(message: Body, contentType: string): Uint8Array {
    switch (contentType) {
      case "json":
        return new TextEncoder().encode(JSON.stringify(message));
      case "text":
        return new TextEncoder().encode(String(message));
      case "bytes":
        if (message instanceof ArrayBuffer) {
          return new Uint8Array(message);
        }

        if (ArrayBuffer.isView(message)) {
          return new Uint8Array(message.buffer as ArrayBuffer, message.byteOffset, message.byteLength);
        }

        return new TextEncoder().encode(String(message));
      default:
        return new TextEncoder().encode(JSON.stringify(message));
    }
  }
}

export type QueueConsumerHandler = (batch: MessageBatch) => Promise<void>;

interface MessageRow {
  id: number;
  queue_name: string;
  body: Uint8Array;
  content_type: string;
  enqueued_at: number;
  visible_at: number;
  attempts: number;
  max_retries: number;
  status: string;
}

export class QueueBroker {
  private db: Database;
  private consumers = new Map<string, QueueConsumerHandler>();
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private batchSize: number;
  private maxRetries: number;
  private pollIntervalMs: number;
  private activeDeliveries = new Set<Promise<unknown>>();
  private pollInProgress = false;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(dbPath: string, options?: { batchSize?: number; maxRetries?: number; pollIntervalMs?: number }) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(QUEUE_INIT_SQL);

    const recoveryResult = this.db.run(
      "UPDATE messages SET status = 'pending', visible_at = unixepoch() WHERE status = 'processing'"
    );

    if (recoveryResult.changes > 0) {
      logger.info("queue_processing_messages_recovered", { count: recoveryResult.changes });
    }

    this.batchSize = options?.batchSize ?? 10;
    this.maxRetries = options?.maxRetries ?? 3;
    this.pollIntervalMs = options?.pollIntervalMs ?? 1000;
  }

  getDatabase(): Database {
    return this.db;
  }

  getStats(): {
    consumers: number;
    activeDeliveries: number;
    pollInProgress: boolean;
    closing: boolean;
  } {
    return {
      consumers: this.consumers.size,
      activeDeliveries: this.activeDeliveries.size,
      pollInProgress: this.pollInProgress,
      closing: this.closing,
    };
  }

  createProducer<Body = unknown>(queueName: string): QueueProducer<Body> {
    return new QueueProducer<Body>(this.db, queueName);
  }

  registerConsumer(queueName: string, handler: QueueConsumerHandler): void {
    this.consumers.set(queueName, handler);
    logger.debug("queue_consumer_registered", { queueName });
  }

  unregisterConsumer(queueName: string): void {
    this.consumers.delete(queueName);
    logger.debug("queue_consumer_unregistered", { queueName });
  }

  startPolling(): void {
    if (this.pollInterval || this.closing) {
      return;
    }

    this.pollInterval = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);

    logger.info("queue_polling_started", { pollIntervalMs: this.pollIntervalMs });
  }

  stopPolling(): void {
    if (!this.pollInterval) {
      return;
    }

    clearInterval(this.pollInterval);
    this.pollInterval = null;
    logger.info("queue_polling_stopped");
  }

  async deliverAll(): Promise<void> {
    for (const [queueName, handler] of this.consumers) {
      try {
        await this.deliverBatch(queueName, handler);
      } catch (error) {
        logger.error("queue_batch_delivery_failed", {
          queueName,
          error,
        });
      }
    }
  }

  async drain(timeoutMs: number = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while ((this.activeDeliveries.size > 0 || this.pollInProgress) && Date.now() < deadline) {
      await Bun.sleep(25);
    }

    if (this.activeDeliveries.size > 0 || this.pollInProgress) {
      logger.warn("queue_broker_drain_timeout", {
        activeDeliveries: this.activeDeliveries.size,
        pollInProgress: this.pollInProgress,
      });
    }
  }

  async close(timeoutMs: number = 10_000): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closePromise = (async () => {
      this.closing = true;
      this.stopPolling();
      await this.drain(timeoutMs);
      this.consumers.clear();

      try {
        this.db.close();
      } catch (error) {
        logger.error("queue_broker_close_failed", { error });
      }

      logger.info("queue_broker_closed");
    })();

    return this.closePromise;
  }

  shutdown(): void {
    if (this.closePromise) {
      return;
    }

    if (this.activeDeliveries.size === 0 && !this.pollInProgress) {
      this.closing = true;
      this.stopPolling();
      this.consumers.clear();

      try {
        this.db.close();
      } catch (error) {
        logger.error("queue_broker_close_failed", { error });
      }

      this.closePromise = Promise.resolve();
      logger.info("queue_broker_closed");
      return;
    }

    void this.close();
  }

  private async pollOnce(): Promise<void> {
    if (this.pollInProgress || this.closing) {
      return;
    }

    this.pollInProgress = true;

    const delivery = (async () => {
      try {
        await this.deliverAll();
      } finally {
        this.pollInProgress = false;
        this.activeDeliveries.delete(delivery);
      }
    })();

    this.activeDeliveries.add(delivery);
    await delivery;
  }

  private async deliverBatch(queueName: string, handler: QueueConsumerHandler): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    let rows: MessageRow[] = [];

    const claimTransaction = this.db.transaction(() => {
      rows = this.db.query(
        `SELECT * FROM messages
         WHERE queue_name = ? AND status = 'pending' AND visible_at <= ?
         ORDER BY id ASC LIMIT ?`
      ).all(queueName, now, this.batchSize) as MessageRow[];

      if (rows.length === 0) {
        return;
      }

      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => "?").join(",");
      this.db.run(
        `UPDATE messages SET status = 'processing', attempts = attempts + 1 WHERE id IN (${placeholders})`,
        ids,
      );
    });

    claimTransaction();

    if (rows.length === 0) {
      return;
    }

    const ackedIds = new Set<number>();
    const retriedIds = new Set<number>();
    const retryDelays = new Map<number, number>();
    let allAcked = false;
    let allRetried = false;
    let allRetryDelay: number | undefined;
    let consumerErrorMessage: string | undefined;

    const messages: Message[] = rows.map((row) => ({
      id: String(row.id),
      timestamp: new Date(row.enqueued_at * 1000),
      body: this.deserializeBody(row.body, row.content_type),
      attempts: row.attempts + 1,
      ack() {
        ackedIds.add(row.id);
      },
      retry(options?: QueueRetryOptions) {
        retriedIds.add(row.id);
        if (options?.delaySeconds !== undefined) {
          retryDelays.set(row.id, options.delaySeconds);
        }
      },
    }));

    const batch: MessageBatch = {
      messages,
      queue: queueName,
      ackAll() {
        allAcked = true;
      },
      retryAll(options?: QueueRetryOptions) {
        allRetried = true;
        allRetryDelay = options?.delaySeconds;
      },
    };

    try {
      await handler(batch);
    } catch (error) {
      consumerErrorMessage = error instanceof Error ? error.message : String(error);
      allRetried = true;

      logger.error("queue_consumer_failed", {
        queueName,
        error,
      });
    }

    for (const row of rows) {
      const msgId = row.id;
      const maxRetries = this.maxRetries;

      if (allAcked || ackedIds.has(msgId)) {
        this.db.run("DELETE FROM messages WHERE id = ?", [msgId]);
      } else if (allRetried || retriedIds.has(msgId)) {
        const delay = retryDelays.get(msgId) ?? allRetryDelay ?? this.computeBackoff(row.attempts + 1);

        if (row.attempts + 1 >= maxRetries) {
          this.db.run(
            "INSERT INTO dead_letters (queue_name, body, content_type, error_message, attempts) VALUES (?, ?, ?, ?, ?)",
            [
              queueName,
              row.body,
              row.content_type,
              consumerErrorMessage ?? "Max retries exceeded",
              row.attempts + 1,
            ],
          );
          this.db.run("DELETE FROM messages WHERE id = ?", [msgId]);
        } else {
          const newVisibleAt = Math.floor(Date.now() / 1000) + delay;
          this.db.run(
            "UPDATE messages SET status = 'pending', visible_at = ? WHERE id = ?",
            [newVisibleAt, msgId],
          );
        }
      } else {
        this.db.run("DELETE FROM messages WHERE id = ?", [msgId]);
      }
    }
  }

  private computeBackoff(attempts: number): number {
    return Math.min(Math.pow(2, attempts), 300);
  }

  private deserializeBody(buf: Uint8Array, contentType: string): unknown {
    switch (contentType) {
      case "json":
        try {
          return JSON.parse(new TextDecoder().decode(buf));
        } catch {
          return new TextDecoder().decode(buf);
        }
      case "text":
        return new TextDecoder().decode(buf);
      case "bytes":
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      default:
        try {
          return JSON.parse(new TextDecoder().decode(buf));
        } catch {
          return new TextDecoder().decode(buf);
        }
    }
  }
}

export function createQueueBroker(
  dataDir: string,
  options?: { batchSize?: number; maxRetries?: number; pollIntervalMs?: number },
): QueueBroker {
  const dbPath = path.join(dataDir, "queues", "broker.sqlite");
  return new QueueBroker(dbPath, options);
}
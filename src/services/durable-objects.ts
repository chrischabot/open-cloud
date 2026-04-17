import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import type {
  DurableObjectId,
  DurableObjectNamespace,
  DurableObjectStub,
  DurableObjectState,
  DurableObjectStorage,
  DurableObjectTransaction,
  DurableObjectGetOptions,
  DurableObjectPutOptions,
  DurableObjectListOptions,
} from "../types.ts";
import { createLogger } from "../logging.ts";
import { assertSafeDurableObjectId, assertSafeResourceId } from "../validation.ts";

const STORAGE_INIT_SQL = `
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alarm (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  scheduled_at INTEGER
);
`;

const logger = createLogger("durable-objects");

export class TransactionRolledBack extends Error {
  constructor() {
    super("Transaction was explicitly rolled back");
    this.name = "TransactionRolledBack";
  }
}

export class DurableObjectStorageImpl implements DurableObjectStorage {
  private db: Database;
  onAlarmChanged: (() => void) | null = null;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(STORAGE_INIT_SQL);
  }

  async get<T = unknown>(keyOrKeys: string | string[], _options?: DurableObjectGetOptions): Promise<T | undefined | Map<string, T>> {
    if (Array.isArray(keyOrKeys)) {
      const result = new Map<string, T>();

      if (keyOrKeys.length === 0) {
        return result;
      }

      const placeholders = keyOrKeys.map(() => "?").join(",");
      const rows = this.db.query(
        `SELECT key, value FROM kv WHERE key IN (${placeholders})`
      ).all(...keyOrKeys) as Array<{ key: string; value: string }>;

      for (const row of rows) {
        result.set(row.key, JSON.parse(row.value) as T);
      }

      return result;
    }

    const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(keyOrKeys) as { value: string } | null;
    return row ? JSON.parse(row.value) as T : undefined;
  }

  async list<T = unknown>(options?: DurableObjectListOptions): Promise<Map<string, T>> {
    let sql = "SELECT key, value FROM kv WHERE 1=1";
    const params: unknown[] = [];

    if (options?.prefix) {
      sql += " AND key LIKE ?";
      params.push(options.prefix + "%");
    }

    if (options?.start) {
      sql += " AND key >= ?";
      params.push(options.start);
    }

    if (options?.startAfter) {
      sql += " AND key > ?";
      params.push(options.startAfter);
    }

    if (options?.end) {
      sql += " AND key < ?";
      params.push(options.end);
    }

    sql += options?.reverse ? " ORDER BY key DESC" : " ORDER BY key ASC";

    if (options?.limit) {
      sql += " LIMIT ?";
      params.push(options.limit);
    }

    const rows = this.db.query(sql).all(...params) as Array<{ key: string; value: string }>;
    const result = new Map<string, T>();

    for (const row of rows) {
      result.set(row.key, JSON.parse(row.value) as T);
    }

    return result;
  }

  async put<T>(
    keyOrEntries: string | Record<string, T>,
    valueOrOptions?: T | DurableObjectPutOptions,
    _options?: DurableObjectPutOptions,
  ): Promise<void> {
    if (typeof keyOrEntries === "string") {
      this.db.run(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
        [keyOrEntries, JSON.stringify(valueOrOptions)],
      );
      return;
    }

    const stmt = this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)");
    const batch = this.db.transaction(() => {
      for (const [key, value] of Object.entries(keyOrEntries)) {
        stmt.run(key, JSON.stringify(value));
      }
    });

    batch();
  }

  async delete(keyOrKeys: string | string[], _options?: DurableObjectPutOptions): Promise<boolean | number> {
    if (Array.isArray(keyOrKeys)) {
      if (keyOrKeys.length === 0) {
        return 0;
      }

      const placeholders = keyOrKeys.map(() => "?").join(",");
      return this.db.run(`DELETE FROM kv WHERE key IN (${placeholders})`, keyOrKeys).changes;
    }

    return this.db.run("DELETE FROM kv WHERE key = ?", [keyOrKeys]).changes > 0;
  }

  async deleteAll(_options?: DurableObjectPutOptions): Promise<void> {
    this.db.run("DELETE FROM kv");
  }

  async transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> {
    const txnProxy: DurableObjectTransaction = {
      get: ((k: any, o?: any) => this.get(k, o)) as DurableObjectTransaction["get"],
      list: ((o?: any) => this.list(o)) as DurableObjectTransaction["list"],
      put: ((k: any, v?: any, o?: any) => this.put(k, v, o)) as DurableObjectTransaction["put"],
      delete: ((k: any, o?: any) => this.delete(k, o)) as DurableObjectTransaction["delete"],
      rollback: () => {
        throw new TransactionRolledBack();
      },
      getAlarm: ((o?: any) => this.getAlarm(o)) as DurableObjectTransaction["getAlarm"],
      setAlarm: ((t: any, o?: any) => this.setAlarm(t, o)) as DurableObjectTransaction["setAlarm"],
      deleteAlarm: ((o?: any) => this.deleteAlarm(o)) as DurableObjectTransaction["deleteAlarm"],
    } as DurableObjectTransaction;

    this.db.run("SAVEPOINT do_txn");

    try {
      const result = await closure(txnProxy);
      this.db.run("RELEASE SAVEPOINT do_txn");
      return result;
    } catch (error) {
      this.db.run("ROLLBACK TO SAVEPOINT do_txn");
      this.db.run("RELEASE SAVEPOINT do_txn");
      throw error;
    }
  }

  getAlarmSync(): number | null {
    const row = this.db.query("SELECT scheduled_at FROM alarm WHERE id = 1").get() as { scheduled_at: number | null } | null;
    return row?.scheduled_at ?? null;
  }

  async getAlarm(_options?: DurableObjectGetOptions): Promise<number | null> {
    return this.getAlarmSync();
  }

  async setAlarm(scheduledTime: number | Date, _options?: DurableObjectPutOptions): Promise<void> {
    const ms = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
    this.db.run("INSERT OR REPLACE INTO alarm (id, scheduled_at) VALUES (1, ?)", [ms]);
    this.onAlarmChanged?.();
  }

  deleteAlarmSync(notify: boolean = true): void {
    this.db.run("DELETE FROM alarm WHERE id = 1");

    if (notify) {
      this.onAlarmChanged?.();
    }
  }

  async deleteAlarm(_options?: DurableObjectPutOptions): Promise<void> {
    this.deleteAlarmSync(true);
  }

  async sync(): Promise<void> {
    // no-op
  }

  close(): void {
    this.db.close();
  }
}

class DurableObjectIdImpl implements DurableObjectId {
  private _id: string;
  readonly name?: string;

  constructor(id: string, name?: string) {
    this._id = id;
    this.name = name;
  }

  toString(): string {
    return this._id;
  }

  equals(other: DurableObjectId): boolean {
    return this._id === other.toString();
  }
}

interface FetchWorkItem {
  type: "fetch";
  request: Request;
  resolve: (value: Response) => void;
  reject: (error: unknown) => void;
}

interface AlarmWorkItem {
  type: "alarm";
  resolve: (value: void) => void;
  reject: (error: unknown) => void;
}

type WorkItem = FetchWorkItem | AlarmWorkItem;

interface DOInstanceEntry {
  id: string;
  className: string;
  instance: {
    fetch(request: Request): Promise<Response> | Response;
    alarm?(): Promise<void> | void;
  };
  storage: DurableObjectStorageImpl;
  state: DurableObjectState;
  workQueue: WorkItem[];
  processing: boolean;
  lastAccessed: number;
  alarmTimer: ReturnType<typeof setTimeout> | null;
  alarmVersion: number;
  markedForEviction: boolean;
}

export class DurableObjectCoordinator {
  private instances = new Map<string, DOInstanceEntry>();
  private classRegistry = new Map<string, new (state: DurableObjectState, env: Record<string, unknown>) => {
    fetch(request: Request): Promise<Response> | Response;
    alarm?(): Promise<void> | void;
  }>();
  private namespaceEnvironments = new Map<string, Record<string, unknown>>();
  private restoredAlarms = new Map<string, ReturnType<typeof setTimeout>>();
  private storageDir: string;
  private maxIdleMs: number;
  private evictionTimer: ReturnType<typeof setInterval> | null = null;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(storageDir: string, maxIdleMs: number = 300_000) {
    this.storageDir = storageDir;
    this.maxIdleMs = maxIdleMs;
    fs.mkdirSync(storageDir, { recursive: true });
    this.restoreAlarms();
  }

  registerClass(
    name: string,
    ctor: new (state: DurableObjectState, env: Record<string, unknown>) => {
      fetch(request: Request): Promise<Response> | Response;
      alarm?(): Promise<void> | void;
    },
  ): void {
    const safeName = assertSafeResourceId(name, "Durable Object class name");
    this.classRegistry.set(safeName, ctor);
    this.restoreAlarms(safeName);
  }

  createNamespace(className: string, env: Record<string, unknown> = {}): DurableObjectNamespace {
    const safeClassName = assertSafeResourceId(className, "Durable Object class name");
    const coordinator = this;

    this.namespaceEnvironments.set(safeClassName, env);

    return {
      newUniqueId(): DurableObjectId {
        return new DurableObjectIdImpl(crypto.randomUUID().replace(/-/g, ""));
      },

      idFromName(name: string): DurableObjectId {
        const hasher = new Bun.CryptoHasher("sha256");
        hasher.update(`${safeClassName}:${name}`);
        return new DurableObjectIdImpl(hasher.digest("hex"), name);
      },

      idFromString(id: string): DurableObjectId {
        return new DurableObjectIdImpl(assertSafeDurableObjectId(id));
      },

      get(id: DurableObjectId): DurableObjectStub {
        return {
          id,
          name: id.name,
          async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
            return coordinator.dispatch(safeClassName, id.toString(), new Request(input, init), env);
          },
        };
      },
    };
  }

  getStats(): {
    instances: number;
    busyInstances: number;
    restoredAlarms: number;
    closing: boolean;
  } {
    let busyInstances = 0;

    for (const entry of this.instances.values()) {
      if (entry.processing || entry.workQueue.length > 0) {
        busyInstances += 1;
      }
    }

    return {
      instances: this.instances.size,
      busyInstances,
      restoredAlarms: this.restoredAlarms.size,
      closing: this.closing,
    };
  }

  restoreAlarms(className?: string): void {
    if (this.closing) {
      return;
    }

    const classNames = className
      ? [assertSafeResourceId(className, "Durable Object class name")]
      : fs.existsSync(this.storageDir)
        ? fs.readdirSync(this.storageDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
        : [];

    if (classNames.length === 0) {
      if (className) {
        this.clearRestoredAlarmTimersForClass(className);
      }
      return;
    }

    const seenKeys = new Set<string>();
    let restoredCount = 0;

    for (const currentClassName of classNames) {
      let safeClassName: string;

      try {
        safeClassName = assertSafeResourceId(currentClassName, "Durable Object class name");
      } catch {
        continue;
      }

      const classDir = path.join(this.storageDir, safeClassName);
      if (!fs.existsSync(classDir)) {
        this.clearRestoredAlarmTimersForClass(safeClassName);
        continue;
      }

      const entries = fs.readdirSync(classDir, { withFileTypes: true });

      for (const fileEntry of entries) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(".sqlite")) {
          continue;
        }

        const rawId = fileEntry.name.slice(0, -".sqlite".length);
        let safeId: string;

        try {
          safeId = assertSafeDurableObjectId(rawId);
        } catch {
          continue;
        }

        const cacheKey = this.instanceKey(safeClassName, safeId);
        const dbPath = path.join(classDir, fileEntry.name);
        const storage = new DurableObjectStorageImpl(dbPath);
        const alarmTime = storage.getAlarmSync();
        storage.close();

        if (alarmTime === null) {
          this.clearRestoredAlarmTimer(cacheKey);
          continue;
        }

        seenKeys.add(cacheKey);

        const loadedEntry = this.instances.get(cacheKey);
        if (loadedEntry) {
          this.rescheduleAlarm(loadedEntry);
          continue;
        }

        this.scheduleRestoredAlarm(safeClassName, safeId, alarmTime);
        restoredCount += 1;
      }
    }

    const prefix = className ? `${className}:` : null;

    for (const cacheKey of Array.from(this.restoredAlarms.keys())) {
      if (prefix && !cacheKey.startsWith(prefix)) {
        continue;
      }

      if (!seenKeys.has(cacheKey) && !this.instances.has(cacheKey)) {
        this.clearRestoredAlarmTimer(cacheKey);
      }
    }

    if (restoredCount > 0) {
      logger.info("durable_object_alarms_restored", {
        count: restoredCount,
        className: className ?? "all",
      });
    }
  }

  evictIdle(): void {
    const now = Date.now();

    for (const entry of this.instances.values()) {
      if (
        now - entry.lastAccessed > this.maxIdleMs &&
        entry.workQueue.length === 0 &&
        !entry.processing
      ) {
        this.finalizeEviction(entry);
      } else if (
        now - entry.lastAccessed > this.maxIdleMs &&
        entry.workQueue.length === 0 &&
        entry.processing
      ) {
        entry.markedForEviction = true;
      }
    }
  }

  startEvictionLoop(intervalMs: number = 60_000): void {
    if (this.closing) {
      return;
    }

    this.restoreAlarms();

    if (this.evictionTimer) {
      return;
    }

    this.evictionTimer = setInterval(() => this.evictIdle(), intervalMs);
  }

  stopEvictionLoop(): void {
    if (!this.evictionTimer) {
      return;
    }

    clearInterval(this.evictionTimer);
    this.evictionTimer = null;
  }

  async drain(timeoutMs: number = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (this.hasBusyInstances() && Date.now() < deadline) {
      await Bun.sleep(25);
    }

    if (this.hasBusyInstances()) {
      logger.warn("durable_object_drain_timeout", this.getStats());
    }
  }

  async close(timeoutMs: number = 10_000): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closePromise = (async () => {
      this.closing = true;
      this.stopEvictionLoop();
      this.clearAllRestoredAlarmTimers();
      await this.drain(timeoutMs);

      for (const entry of Array.from(this.instances.values())) {
        if (entry.processing || entry.workQueue.length > 0) {
          entry.markedForEviction = true;
        } else {
          this.finalizeEviction(entry);
        }
      }

      this.namespaceEnvironments.clear();
      this.classRegistry.clear();

      logger.info("durable_object_coordinator_closed", this.getStats());
    })();

    return this.closePromise;
  }

  shutdown(): void {
    if (this.closePromise) {
      return;
    }

    if (!this.hasBusyInstances()) {
      this.closing = true;
      this.stopEvictionLoop();
      this.clearAllRestoredAlarmTimers();

      for (const entry of Array.from(this.instances.values())) {
        this.finalizeEviction(entry);
      }

      this.namespaceEnvironments.clear();
      this.classRegistry.clear();
      this.closePromise = Promise.resolve();

      logger.info("durable_object_coordinator_closed", this.getStats());
      return;
    }

    void this.close();
  }

  private instanceKey(className: string, id: string): string {
    return `${className}:${id}`;
  }

  private hasBusyInstances(): boolean {
    for (const entry of this.instances.values()) {
      if (entry.processing || entry.workQueue.length > 0) {
        return true;
      }
    }

    return false;
  }

  private async dispatch(
    className: string,
    id: string,
    request: Request,
    env: Record<string, unknown>,
  ): Promise<Response> {
    if (this.closing) {
      throw new Error("Durable Object coordinator is shutting down");
    }

    const entry = await this.getOrCreate(className, id, env);

    return new Promise<Response>((resolve, reject) => {
      entry.workQueue.push({ type: "fetch", request, resolve, reject });
      void this.processQueue(entry);
    });
  }

  private async processQueue(entry: DOInstanceEntry): Promise<void> {
    if (entry.processing) {
      return;
    }

    entry.processing = true;

    while (entry.workQueue.length > 0) {
      const item = entry.workQueue.shift()!;

      if (item.type === "fetch") {
        try {
          item.resolve(await entry.instance.fetch(item.request));
        } catch (error) {
          logger.error("durable_object_fetch_failed", {
            className: entry.className,
            id: entry.id,
            error,
          });
          item.reject(error);
        }
      } else {
        try {
          if (entry.instance.alarm) {
            await entry.instance.alarm();
          }
          item.resolve();
        } catch (error) {
          logger.error("durable_object_alarm_failed", {
            className: entry.className,
            id: entry.id,
            error,
          });
          item.reject(error);
        }
      }
    }

    entry.processing = false;
    entry.lastAccessed = Date.now();

    if (entry.markedForEviction) {
      this.finalizeEviction(entry);
    }
  }

  private async getOrCreate(
    className: string,
    id: string,
    env: Record<string, unknown>,
  ): Promise<DOInstanceEntry> {
    const safeClassName = assertSafeResourceId(className, "Durable Object class name");
    const safeId = assertSafeDurableObjectId(id);
    const cacheKey = this.instanceKey(safeClassName, safeId);
    const existing = this.instances.get(cacheKey);

    if (existing) {
      existing.lastAccessed = Date.now();
      existing.markedForEviction = false;
      return existing;
    }

    const Ctor = this.classRegistry.get(safeClassName);
    if (!Ctor) {
      throw new Error(`Unknown Durable Object class: ${safeClassName}`);
    }

    this.namespaceEnvironments.set(safeClassName, env);

    const dbPath = path.join(this.storageDir, safeClassName, `${safeId}.sqlite`);
    const storage = new DurableObjectStorageImpl(dbPath);
    const state: DurableObjectState = {
      id: new DurableObjectIdImpl(safeId),
      storage,
      async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
        return callback();
      },
      acceptWebSocket(): void {
        // not implemented
      },
      getWebSockets(): WebSocket[] {
        return [];
      },
      getTags(): string[] {
        return [];
      },
      waitUntil(): void {
        // no-op
      },
    };

    const instance = new Ctor(state, env);
    const entry: DOInstanceEntry = {
      id: safeId,
      className: safeClassName,
      instance,
      storage,
      state,
      workQueue: [],
      processing: false,
      lastAccessed: Date.now(),
      alarmTimer: null,
      alarmVersion: 0,
      markedForEviction: false,
    };

    this.clearRestoredAlarmTimer(cacheKey);

    storage.onAlarmChanged = () => {
      this.clearRestoredAlarmTimer(cacheKey);
      this.rescheduleAlarm(entry);
    };

    this.instances.set(cacheKey, entry);
    this.rescheduleAlarm(entry);

    return entry;
  }

  private async enqueueAlarm(entry: DOInstanceEntry): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      entry.workQueue.push({ type: "alarm", resolve, reject });
      void this.processQueue(entry);
    });
  }

  private rescheduleAlarm(entry: DOInstanceEntry): void {
    const cacheKey = this.instanceKey(entry.className, entry.id);
    this.clearRestoredAlarmTimer(cacheKey);

    if (entry.alarmTimer) {
      clearTimeout(entry.alarmTimer);
      entry.alarmTimer = null;
    }

    if (!entry.instance.alarm) {
      return;
    }

    const alarmTime = entry.storage.getAlarmSync();
    if (alarmTime === null) {
      return;
    }

    entry.alarmVersion += 1;
    const version = entry.alarmVersion;
    const delay = Math.max(0, alarmTime - Date.now());

    entry.alarmTimer = setTimeout(() => {
      void this.fireLoadedAlarm(entry, version);
    }, delay);
  }

  private async fireLoadedAlarm(entry: DOInstanceEntry, version: number): Promise<void> {
    if (entry.alarmVersion !== version) {
      return;
    }

    entry.alarmTimer = null;

    try {
      entry.storage.deleteAlarmSync(false);
      entry.alarmVersion += 1;
      await this.enqueueAlarm(entry);
    } catch (error) {
      logger.error("durable_object_alarm_fire_failed", {
        className: entry.className,
        id: entry.id,
        error,
      });
    }
  }

  private scheduleRestoredAlarm(className: string, id: string, alarmTime: number): void {
    const cacheKey = this.instanceKey(className, id);

    if (this.instances.has(cacheKey)) {
      const loadedEntry = this.instances.get(cacheKey)!;
      this.rescheduleAlarm(loadedEntry);
      return;
    }

    this.clearRestoredAlarmTimer(cacheKey);

    const delay = Math.max(0, alarmTime - Date.now());
    const timer = setTimeout(() => {
      this.restoredAlarms.delete(cacheKey);
      void this.dispatchRestoredAlarm(className, id);
    }, delay);

    this.restoredAlarms.set(cacheKey, timer);
  }

  private async dispatchRestoredAlarm(className: string, id: string): Promise<void> {
    if (this.closing) {
      return;
    }

    if (!this.classRegistry.has(className)) {
      logger.warn("durable_object_alarm_class_unavailable", { className, id });
      this.scheduleRestoredAlarm(className, id, Date.now() + 1000);
      return;
    }

    try {
      const env = this.namespaceEnvironments.get(className) ?? {};
      const entry = await this.getOrCreate(className, id, env);

      if (!entry.instance.alarm) {
        return;
      }

      if (entry.storage.getAlarmSync() === null) {
        return;
      }

      if (entry.alarmTimer) {
        clearTimeout(entry.alarmTimer);
        entry.alarmTimer = null;
      }

      entry.storage.deleteAlarmSync(false);
      entry.alarmVersion += 1;
      await this.enqueueAlarm(entry);
    } catch (error) {
      logger.error("durable_object_restored_alarm_failed", {
        className,
        id,
        error,
      });
    }
  }

  private clearRestoredAlarmTimer(cacheKey: string): void {
    const timer = this.restoredAlarms.get(cacheKey);
    if (!timer) {
      return;
    }

    clearTimeout(timer);
    this.restoredAlarms.delete(cacheKey);
  }

  private clearRestoredAlarmTimersForClass(className: string): void {
    const prefix = `${className}:`;

    for (const [cacheKey, timer] of Array.from(this.restoredAlarms.entries())) {
      if (!cacheKey.startsWith(prefix)) {
        continue;
      }

      clearTimeout(timer);
      this.restoredAlarms.delete(cacheKey);
    }
  }

  private clearAllRestoredAlarmTimers(): void {
    for (const timer of this.restoredAlarms.values()) {
      clearTimeout(timer);
    }

    this.restoredAlarms.clear();
  }

  private finalizeEviction(entry: DOInstanceEntry): void {
    const cacheKey = this.instanceKey(entry.className, entry.id);

    if (entry.alarmTimer) {
      clearTimeout(entry.alarmTimer);
    }

    entry.storage.onAlarmChanged = null;

    try {
      entry.storage.close();
    } catch (error) {
      logger.warn("durable_object_storage_close_failed", {
        className: entry.className,
        id: entry.id,
        error,
      });
    }

    this.instances.delete(cacheKey);
  }
}

export function createDurableObjectCoordinator(dataDir: string): DurableObjectCoordinator {
  const storageDir = path.join(dataDir, "durable-objects");
  return new DurableObjectCoordinator(storageDir);
}
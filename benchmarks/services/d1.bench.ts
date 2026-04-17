import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createD1Database, type D1DatabaseImpl } from "../../src/services/d1.ts";

const GROUP = "D1";

interface D1Ctx {
  db: D1DatabaseImpl;
  dir: string;
}

async function setupD1(): Promise<D1Ctx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-d1-"));
  const db = createD1Database(dir, "bench");

  await db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT,
      created_at INTEGER DEFAULT (unixepoch())
    )
  `);
  await db.exec(`CREATE INDEX idx_users_email ON users(email)`);

  // Pre-populate 10000 rows
  const insertStmt = db.prepare("INSERT INTO users (name, email) VALUES (?, ?)");
  for (let i = 0; i < 10000; i++) {
    await insertStmt.bind(`User ${i}`, `user${i}@example.com`).run();
  }

  return { db, dir };
}

async function teardownD1(ctx: unknown): Promise<void> {
  const { db, dir } = ctx as D1Ctx;
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runD1Benchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  // prepare()
  results.push(await bench({
    group: GROUP,
    name: "prepare",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 50000,
    fn: (ctx) => {
      const c = ctx as D1Ctx;
      c.db.prepare("SELECT * FROM users WHERE id = ?");
    },
  }));

  // bind()
  results.push(await bench({
    group: GROUP,
    name: "prepare + bind",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 30000,
    fn: (ctx, i) => {
      const c = ctx as D1Ctx;
      c.db.prepare("SELECT * FROM users WHERE id = ?").bind(i);
    },
  }));

  // first() - single row
  results.push(await bench({
    group: GROUP,
    name: "first",
    tag: "by id",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("SELECT * FROM users WHERE id = ?").bind((i % 10000) + 1).first();
    },
  }));

  // first() with column selection
  results.push(await bench({
    group: GROUP,
    name: "first",
    tag: "single column",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("SELECT name FROM users WHERE id = ?").bind((i % 10000) + 1).first<string>("name");
    },
  }));

  // all() - small result set
  results.push(await bench({
    group: GROUP,
    name: "all",
    tag: "10 rows",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("SELECT * FROM users LIMIT 10").all();
    },
  }));

  // all() - 100 rows
  results.push(await bench({
    group: GROUP,
    name: "all",
    tag: "100 rows",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 2000,
    fn: async (ctx) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("SELECT * FROM users LIMIT 100").all();
    },
  }));

  // all() - 1000 rows
  results.push(await bench({
    group: GROUP,
    name: "all",
    tag: "1000 rows",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 500,
    fn: async (ctx) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("SELECT * FROM users LIMIT 1000").all();
    },
  }));

  // raw() - faster than all()
  results.push(await bench({
    group: GROUP,
    name: "raw",
    tag: "100 rows",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 2000,
    fn: async (ctx) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("SELECT * FROM users LIMIT 100").raw();
    },
  }));

  // INSERT (run)
  results.push(await bench({
    group: GROUP,
    name: "run",
    tag: "INSERT",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("INSERT INTO users (name, email) VALUES (?, ?)").bind(`Bench ${i}`, `bench${i}@x.com`).run();
    },
  }));

  // UPDATE (run)
  results.push(await bench({
    group: GROUP,
    name: "run",
    tag: "UPDATE",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("UPDATE users SET name = ? WHERE id = ?").bind(`Updated ${i}`, (i % 10000) + 1).run();
    },
  }));

  // DELETE (run)
  results.push(await bench({
    group: GROUP,
    name: "run",
    tag: "DELETE",
    setup: async () => {
      const ctx = await setupD1();
      // Add rows specifically for deletion
      for (let i = 0; i < 5000; i++) {
        await ctx.db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").bind(100000 + i, `del${i}`).run();
      }
      return ctx;
    },
    teardown: teardownD1,
    iterations: 5000,
    fn: async (ctx, i) => {
      const c = ctx as D1Ctx;
      await c.db.prepare("DELETE FROM users WHERE id = ?").bind(100000 + i).run();
    },
  }));

  // batch() - 5 statements
  results.push(await bench({
    group: GROUP,
    name: "batch",
    tag: "5 statements",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 1000,
    fn: async (ctx, i) => {
      const c = ctx as D1Ctx;
      await c.db.batch([
        c.db.prepare("INSERT INTO users (name) VALUES (?)").bind(`b1-${i}`),
        c.db.prepare("INSERT INTO users (name) VALUES (?)").bind(`b2-${i}`),
        c.db.prepare("INSERT INTO users (name) VALUES (?)").bind(`b3-${i}`),
        c.db.prepare("INSERT INTO users (name) VALUES (?)").bind(`b4-${i}`),
        c.db.prepare("INSERT INTO users (name) VALUES (?)").bind(`b5-${i}`),
      ]);
    },
  }));

  // batch() - 50 statements
  results.push(await bench({
    group: GROUP,
    name: "batch",
    tag: "50 statements",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 200,
    fn: async (ctx, i) => {
      const c = ctx as D1Ctx;
      const stmts = Array.from({ length: 50 }, (_, j) =>
        c.db.prepare("INSERT INTO users (name) VALUES (?)").bind(`b${i}-${j}`),
      );
      await c.db.batch(stmts);
    },
  }));

  // exec()
  results.push(await bench({
    group: GROUP,
    name: "exec",
    setup: setupD1,
    teardown: teardownD1,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as D1Ctx;
      await c.db.exec("SELECT 1");
    },
  }));

  return results;
}
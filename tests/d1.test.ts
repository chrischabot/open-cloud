import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createD1Database, D1DatabaseImpl } from "../src/services/d1.ts";
import * as fs from "fs";
import * as path from "path";

const TEST_DIR = "/tmp/platform-test-d1";

let db: D1DatabaseImpl;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });

  db = createD1Database(TEST_DIR, "test-db");
  db.getDatabase().exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      age INTEGER,
      active BOOLEAN,
      note TEXT
    );
  `);
});

afterEach(() => {
  db?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("D1 Database", () => {
  test("prepare and run INSERT", async () => {
    const result = await db
      .prepare("INSERT INTO users (name, age, active) VALUES (?, ?, ?)")
      .bind("Alice", 30, true)
      .run();

    expect(result.success).toBe(true);
    expect(result.results).toEqual([]);
    expect(result.meta.changes).toBe(1);
    expect(result.meta.last_row_id).toBe(1);
    expect(result.meta.rows_read).toBe(0);
    expect(result.meta.rows_written).toBe(1);
    expect(result.meta.changed_db).toBe(true);
    expect(result.meta.duration).toBeGreaterThan(0);
  });

  test("prepare and all SELECT", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Bob", 25).run();

    const result = await db.prepare("SELECT * FROM users ORDER BY name").all();
    expect(result.success).toBe(true);
    expect(result.results.length).toBe(2);
    expect((result.results[0] as any).name).toBe("Alice");
    expect((result.results[1] as any).name).toBe("Bob");
    expect(result.meta.rows_read).toBe(2);
    expect(result.meta.rows_written).toBe(0);
    expect(result.meta.changes).toBe(0);
    expect(result.meta.last_row_id).toBe(0);
    expect(result.meta.changed_db).toBe(false);
  });

  test("prepare and bind with all SQL types", async () => {
    await db.exec(`
      CREATE TABLE typed_values (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        null_col TEXT,
        int_col INTEGER,
        real_col REAL,
        text_col TEXT,
        blob_col BLOB
      );
    `);

    const blob = Uint8Array.from([0, 1, 2, 255]);

    await db
      .prepare("INSERT INTO typed_values (null_col, int_col, real_col, text_col, blob_col) VALUES (?, ?, ?, ?, ?)")
      .bind(null, 42, 3.14159, "hello", blob)
      .run();

    const row = await db
      .prepare("SELECT null_col, int_col, real_col, text_col, blob_col FROM typed_values")
      .first<Record<string, unknown>>();

    expect(row).not.toBeNull();
    expect(row!.null_col).toBeNull();
    expect(row!.int_col).toBe(42);
    expect(row!.real_col).toBeCloseTo(3.14159, 5);
    expect(row!.text_col).toBe("hello");
    expect(row!.blob_col).toBeInstanceOf(Uint8Array);
    expect(Array.from(row!.blob_col as Uint8Array)).toEqual(Array.from(blob));
  });

  test("bind() is immutable (returns new statement)", async () => {
    const stmt = db.prepare("INSERT INTO users (name, age) VALUES (?, ?)");
    const bound1 = stmt.bind("Alice", 30);
    const bound2 = stmt.bind("Bob", 25);

    await bound1.run();
    await bound2.run();

    const result = await db.prepare("SELECT COUNT(*) as count FROM users").first<{ count: number }>();
    expect(result!.count).toBe(2);
  });

  test("supports multiple sequential binds on the same statement", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 20).run();
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Bob", 30).run();
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Carol", 40).run();

    const stmt = db.prepare("SELECT name FROM users WHERE age >= ? ORDER BY age ASC");

    const over30 = await stmt.bind(30).raw();
    const over40 = await stmt.bind(40).raw();
    const over50 = await stmt.bind(50).raw();

    expect(over30).toEqual([["Bob"], ["Carol"]]);
    expect(over40).toEqual([["Carol"]]);
    expect(over50).toEqual([]);
  });

  test("first() returns single row", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();

    const row = await db
      .prepare("SELECT * FROM users WHERE name = ?")
      .bind("Alice")
      .first<{ name: string; age: number }>();

    expect(row).not.toBeNull();
    expect(row!.name).toBe("Alice");
    expect(row!.age).toBe(30);
  });

  test("first() returns null for no results", async () => {
    const row = await db.prepare("SELECT * FROM users WHERE name = ?").bind("Nobody").first();
    expect(row).toBeNull();
  });

  test("first(colName) returns specific column", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();

    const name = await db.prepare("SELECT * FROM users").first<string>("name");
    expect(name).toBe("Alice");
  });

  test("first(colName) returns null for a non-existent column", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();

    const missing = await db.prepare("SELECT * FROM users").first("missing_column");
    expect(missing).toBeNull();
  });

  test("first(colName) preserves falsy values", async () => {
    const stmt = db
      .prepare("SELECT 0 AS zero_value, '' AS empty_value, NULL AS null_value, ? AS false_value")
      .bind(false);

    expect(await stmt.first<number>("zero_value")).toBe(0);
    expect(await stmt.first<string>("empty_value")).toBe("");

    const falseValue = await stmt.first<unknown>("false_value");
    expect(falseValue).not.toBeNull();
    expect(Boolean(falseValue)).toBe(false);

    const nullValue = await stmt.first<unknown>("null_value");
    expect(nullValue).toBeNull();
  });

  test("raw() returns arrays", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();

    const rows = await db.prepare("SELECT name, age FROM users").raw();
    expect(rows.length).toBe(1);
    expect(rows[0]).toEqual(["Alice", 30]);
  });

  test("raw() with no options defaults to columnNames false", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Bob", 25).run();

    const rows = await db.prepare("SELECT name, age FROM users ORDER BY age ASC").raw();
    expect(rows).toEqual([
      ["Bob", 25],
      ["Alice", 30],
    ]);
  });

  test("raw({ columnNames: true }) returns header + rows", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();

    const result = await db.prepare("SELECT name, age FROM users").raw({ columnNames: true });
    expect(result[0]).toEqual(["name", "age"]);
    expect(result[1]).toEqual(["Alice", 30]);
  });

  test("raw({ columnNames: true }) returns header for empty results", async () => {
    const result = await db.prepare("SELECT name, age FROM users WHERE 1=0").raw({ columnNames: true });

    expect(result.length).toBe(1);
    expect(result[0]).toEqual(["name", "age"]);
  });

  test("raw({ columnNames: false }) returns rows without headers", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();

    const result = await db.prepare("SELECT name, age FROM users").raw({ columnNames: false });
    expect(result).toEqual([["Alice", 30]]);
  });

  test("batch() executes mixed read and write statements", async () => {
    const results = await db.batch([
      db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30),
      db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Bob", 25),
      db.prepare("SELECT * FROM users ORDER BY name"),
    ]);

    expect(results.length).toBe(3);
    expect(results[0]!.meta.changes).toBe(1);
    expect(results[0]!.meta.rows_written).toBe(1);
    expect(results[1]!.meta.changes).toBe(1);
    expect(results[2]!.results.length).toBe(2);
    expect((results[2]!.results[0] as any).name).toBe("Alice");
    expect((results[2]!.results[1] as any).name).toBe("Bob");
  });

  test("batch() with empty array returns empty results", async () => {
    const results = await db.batch([]);
    expect(results).toEqual([]);
  });

  test("batch() rolls back on error", async () => {
    try {
      await db.batch([
        db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30),
        db.prepare("INSERT INTO nonexistent_table VALUES (1)"),
      ]);
    } catch {
      // Expected
    }

    const result = await db.prepare("SELECT COUNT(*) as count FROM users").first<{ count: number }>();
    expect(result!.count).toBe(0);
  });

  test("exec() runs raw SQL", async () => {
    const result = await db.exec("INSERT INTO users (name, age) VALUES ('Alice', 30)");

    expect(result.count).toBe(1);
    expect(result.duration).toBeGreaterThan(0);

    const row = await db.prepare("SELECT COUNT(*) as count FROM users").first<{ count: number }>();
    expect(row!.count).toBe(1);
  });

  test("exec() runs multiple statements", async () => {
    const result = await db.exec(`
      INSERT INTO users (name, age, active) VALUES ('Alice', 30, 0);
      INSERT INTO users (name, age, active) VALUES ('Bob', 25, 1);
      UPDATE users SET active = 1 WHERE name = 'Alice';
    `);

    expect(result.count).toBe(1);
    expect(result.duration).toBeGreaterThan(0);

    const rows = await db.prepare("SELECT name, active FROM users ORDER BY name").all<{ name: string; active: number }>();
    expect(rows.results).toEqual([
      { name: "Alice", active: 1 },
      { name: "Bob", active: 1 },
    ]);
  });

  test("run() metadata tracks UPDATE and DELETE changes count", async () => {
    await db.prepare("INSERT INTO users (name, age, active) VALUES (?, ?, ?)").bind("Alice", 30, 0).run();
    await db.prepare("INSERT INTO users (name, age, active) VALUES (?, ?, ?)").bind("Bob", 25, 0).run();

    const update = await db.prepare("UPDATE users SET active = 1 WHERE age >= ?").bind(25).run();
    expect(update.meta.changes).toBe(2);
    expect(update.meta.rows_written).toBe(2);
    expect(update.meta.changed_db).toBe(true);

    const del = await db.prepare("DELETE FROM users WHERE name = ?").bind("Bob").run();
    expect(del.meta.changes).toBe(1);
    expect(del.meta.rows_written).toBe(1);
    expect(del.meta.changed_db).toBe(true);

    const remaining = await db.prepare("SELECT COUNT(*) as count FROM users").first<{ count: number }>();
    expect(remaining!.count).toBe(1);
  });

  test("REPLACE INTO overwrites existing row", async () => {
    await db.exec(`
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind("theme", "light").run();
    const replace = await db.prepare("REPLACE INTO settings (key, value) VALUES (?, ?)").bind("theme", "dark").run();

    const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind("theme").first<{ value: string }>();
    const count = await db.prepare("SELECT COUNT(*) as count FROM settings").first<{ count: number }>();

    expect(row!.value).toBe("dark");
    expect(count!.count).toBe(1);
    expect(replace.meta.rows_written).toBeGreaterThan(0);
    expect(replace.meta.changed_db).toBe(true);
  });

  test("foreign key enforcement is enabled", async () => {
    await db.exec(`
      CREATE TABLE parents (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL
      );
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        FOREIGN KEY (parent_id) REFERENCES parents(id)
      );
    `);

    await expect(
      db.prepare("INSERT INTO children (parent_id, name) VALUES (?, ?)").bind(999, "orphan").run(),
    ).rejects.toThrow();

    await db.prepare("INSERT INTO parents (id, name) VALUES (?, ?)").bind(1, "parent").run();
    const result = await db.prepare("INSERT INTO children (parent_id, name) VALUES (?, ?)").bind(1, "child").run();

    expect(result.meta.changes).toBe(1);
  });

  test("all() handles large result sets", async () => {
    const insert = db.prepare("INSERT INTO users (name, age, active) VALUES (?, ?, ?)");

    const statements = Array.from({ length: 250 }, (_, i) =>
      insert.bind(`User ${i}`, i, i % 2),
    );

    await db.batch(statements);

    const result = await db.prepare("SELECT * FROM users ORDER BY id").all<{ id: number; name: string }>();

    expect(result.results.length).toBe(250);
    expect(result.meta.rows_read).toBe(250);
    expect(result.results[0]!.name).toBe("User 0");
    expect(result.results[249]!.name).toBe("User 249");
  });

  test("special characters round-trip correctly", async () => {
    const value = `Unicode 🌍 "double" 'single'\nline two\nline three`;

    await db
      .prepare("INSERT INTO users (name, age, active, note) VALUES (?, ?, ?, ?)")
      .bind(value, 0, 0, value)
      .run();

    const row = await db.prepare("SELECT name, note FROM users").first<{ name: string; note: string }>();
    expect(row).not.toBeNull();
    expect(row!.name).toBe(value);
    expect(row!.note).toBe(value);
  });

  test("dump() returns a readable SQLite database snapshot", async () => {
    await db.prepare("INSERT INTO users (name, age) VALUES (?, ?)").bind("Alice", 30).run();

    const dump = await db.dump();
    expect(dump).toBeInstanceOf(ArrayBuffer);
    expect(dump.byteLength).toBeGreaterThan(0);

    // The dump should contain SQLite file header magic bytes
    const header = new Uint8Array(dump, 0, 16);
    const headerString = new TextDecoder().decode(header);
    expect(headerString.startsWith("SQLite format 3")).toBe(true);
  });
});
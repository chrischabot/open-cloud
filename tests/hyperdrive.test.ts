import { describe, test, expect } from "bun:test";
import { createHyperdrive } from "../src/services/hyperdrive.ts";

describe("Hyperdrive", () => {
  test("parses standard PostgreSQL connection string", () => {
    const hd = createHyperdrive("postgresql://myuser:mypass@db.example.com:5432/mydb");

    expect(hd.host).toBe("db.example.com");
    expect(hd.port).toBe(5432);
    expect(hd.user).toBe("myuser");
    expect(hd.password).toBe("mypass");
    expect(hd.database).toBe("mydb");
    expect(hd.connectionString).toBe("postgresql://myuser:mypass@db.example.com:5432/mydb");
  });

  test("defaults port to 5432 when not specified", () => {
    const hd = createHyperdrive("postgresql://user:pass@host/db");
    expect(hd.port).toBe(5432);
  });

  test("handles URL-encoded special characters in password", () => {
    const hd = createHyperdrive("postgresql://user:p%40ss%23word@host:5432/db");
    expect(hd.password).toBe("p@ss#word");
  });

  test("handles postgres:// scheme", () => {
    const hd = createHyperdrive("postgres://user:pass@host:5433/production");
    expect(hd.host).toBe("host");
    expect(hd.port).toBe(5433);
    expect(hd.database).toBe("production");
  });

  test("exposes the full connection string", () => {
    const connStr = "postgresql://admin:secret@db.internal:5432/app";
    const hd = createHyperdrive(connStr);
    expect(hd.connectionString).toBe(connStr);
  });
});
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createSecretsManager, SecretsManager } from "../src/services/secrets.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-secrets";

let secrets: SecretsManager;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  secrets = createSecretsManager(TEST_DIR, "test-master-key");
});

afterEach(() => {
  secrets?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Secrets Manager", () => {
  test("set and get a secret", () => {
    secrets.setSecret("worker-1", "API_KEY", "sk-abc123");
    expect(secrets.getSecret("worker-1", "API_KEY")).toBe("sk-abc123");
  });

  test("get returns null for missing secret", () => {
    expect(secrets.getSecret("worker-1", "MISSING")).toBeNull();
  });

  test("overwrite existing secret", () => {
    secrets.setSecret("worker-1", "KEY", "old-value");
    secrets.setSecret("worker-1", "KEY", "new-value");
    expect(secrets.getSecret("worker-1", "KEY")).toBe("new-value");
  });

  test("delete secret", () => {
    secrets.setSecret("worker-1", "KEY", "value");
    expect(secrets.deleteSecret("worker-1", "KEY")).toBe(true);
    expect(secrets.getSecret("worker-1", "KEY")).toBeNull();
  });

  test("delete returns false for missing secret", () => {
    expect(secrets.deleteSecret("worker-1", "MISSING")).toBe(false);
  });

  test("list secrets returns names only", () => {
    secrets.setSecret("worker-1", "KEY_B", "b");
    secrets.setSecret("worker-1", "KEY_A", "a");
    secrets.setSecret("worker-1", "KEY_C", "c");

    const names = secrets.listSecrets("worker-1");
    expect(names).toEqual(["KEY_A", "KEY_B", "KEY_C"]);
  });

  test("list secrets returns empty for unknown worker", () => {
    expect(secrets.listSecrets("unknown")).toEqual([]);
  });

  test("getWorkerSecrets returns all secrets as a record", () => {
    secrets.setSecret("worker-1", "DB_URL", "postgres://...");
    secrets.setSecret("worker-1", "API_KEY", "sk-123");

    const all = secrets.getWorkerSecrets("worker-1");
    expect(all).toEqual({
      DB_URL: "postgres://...",
      API_KEY: "sk-123",
    });
  });

  test("secrets are isolated between workers", () => {
    secrets.setSecret("worker-1", "KEY", "value-1");
    secrets.setSecret("worker-2", "KEY", "value-2");

    expect(secrets.getSecret("worker-1", "KEY")).toBe("value-1");
    expect(secrets.getSecret("worker-2", "KEY")).toBe("value-2");
  });

  test("secrets survive reopen with same key", () => {
    secrets.setSecret("worker-1", "PERSIST", "persistent-value");
    secrets.close();

    const reopened = createSecretsManager(TEST_DIR, "test-master-key");
    expect(reopened.getSecret("worker-1", "PERSIST")).toBe("persistent-value");
    reopened.close();
  });

  test("secrets fail to decrypt with wrong key", () => {
    secrets.setSecret("worker-1", "SECURE", "secret-data");
    secrets.close();

    const wrongKey = createSecretsManager(TEST_DIR, "wrong-master-key");
    // Decryption with wrong key returns null (logged as error)
    expect(wrongKey.getSecret("worker-1", "SECURE")).toBeNull();
    wrongKey.close();
  });

  test("handles special characters and unicode", () => {
    const value = 'pass"word\'with\nspecial\tchars🔑';
    secrets.setSecret("worker-1", "SPECIAL", value);
    expect(secrets.getSecret("worker-1", "SPECIAL")).toBe(value);
  });
});
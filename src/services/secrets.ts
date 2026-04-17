import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { createLogger } from "../logging.ts";

const logger = createLogger("secrets");

const SECRETS_INIT_SQL = `
CREATE TABLE IF NOT EXISTS secrets (
  worker_id TEXT NOT NULL,
  name TEXT NOT NULL,
  iv BLOB NOT NULL,
  encrypted_value BLOB NOT NULL,
  PRIMARY KEY (worker_id, name)
);
`;

function deriveKey(masterKey: string): Buffer {
  return crypto.createHash("sha256").update(masterKey).digest();
}

function encrypt(plaintext: string, key: Buffer): { iv: Buffer; ciphertext: Buffer } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv,
    ciphertext: Buffer.concat([encrypted, authTag]),
  };
}

function decrypt(ciphertext: Buffer, iv: Buffer, key: Buffer): string {
  const authTag = ciphertext.subarray(ciphertext.length - 16);
  const data = ciphertext.subarray(0, ciphertext.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return decipher.update(data) + decipher.final("utf-8");
}

export class SecretsManager {
  private db: Database;
  private key: Buffer;

  constructor(dbPath: string, masterKey?: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(SECRETS_INIT_SQL);

    const resolvedKey = masterKey ?? process.env.PLATFORM_SECRET_KEY ?? "platform-dev-key-not-for-production";
    this.key = deriveKey(resolvedKey);
  }

  setSecret(workerId: string, name: string, value: string): void {
    const { iv, ciphertext } = encrypt(value, this.key);
    this.db.run(
      "INSERT OR REPLACE INTO secrets (worker_id, name, iv, encrypted_value) VALUES (?, ?, ?, ?)",
      [workerId, name, iv, ciphertext],
    );
    logger.debug("secret_set", { workerId, name });
  }

  getSecret(workerId: string, name: string): string | null {
    const row = this.db.query(
      "SELECT iv, encrypted_value FROM secrets WHERE worker_id = ? AND name = ?",
    ).get(workerId, name) as { iv: Uint8Array; encrypted_value: Uint8Array } | null;

    if (!row) return null;

    try {
      return decrypt(Buffer.from(row.encrypted_value), Buffer.from(row.iv), this.key);
    } catch (error) {
      logger.error("secret_decrypt_failed", { workerId, name, error });
      return null;
    }
  }

  deleteSecret(workerId: string, name: string): boolean {
    const result = this.db.run(
      "DELETE FROM secrets WHERE worker_id = ? AND name = ?",
      [workerId, name],
    );
    return result.changes > 0;
  }

  listSecrets(workerId: string): string[] {
    const rows = this.db.query(
      "SELECT name FROM secrets WHERE worker_id = ? ORDER BY name",
    ).all(workerId) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  getWorkerSecrets(workerId: string): Record<string, string> {
    const rows = this.db.query(
      "SELECT name, iv, encrypted_value FROM secrets WHERE worker_id = ?",
    ).all(workerId) as Array<{ name: string; iv: Uint8Array; encrypted_value: Uint8Array }>;

    const result: Record<string, string> = {};
    for (const row of rows) {
      try {
        result[row.name] = decrypt(Buffer.from(row.encrypted_value), Buffer.from(row.iv), this.key);
      } catch {
        logger.warn("secret_decrypt_failed_skipping", { workerId, name: row.name });
      }
    }
    return result;
  }

  close(): void {
    this.db.close();
  }
}

export function createSecretsManager(dataDir: string, masterKey?: string): SecretsManager {
  const dbPath = path.join(dataDir, "secrets.sqlite");
  return new SecretsManager(dbPath, masterKey);
}
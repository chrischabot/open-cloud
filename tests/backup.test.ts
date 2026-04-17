import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createBackupService, BackupService } from "../src/services/backup.ts";
import { createKVNamespace } from "../src/services/kv.ts";
import { createD1Database } from "../src/services/d1.ts";
import { createR2Bucket } from "../src/services/r2.ts";
import { spawnSync } from "node:child_process";
import * as fs from "fs";
import * as path from "path";

const TEST_DIR = "/tmp/platform-test-backup";
const RESTORE_DIR = "/tmp/platform-test-restore";

let backup: BackupService;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.rmSync(RESTORE_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(RESTORE_DIR, { recursive: true });
  backup = createBackupService(TEST_DIR);
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.rmSync(RESTORE_DIR, { recursive: true, force: true });
});

function computeSha256Sync(filePath: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(new Uint8Array(fs.readFileSync(filePath)));
  return hasher.digest("hex");
}

function runTar(args: string[]): void {
  const result = spawnSync("tar", args, { stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) {
    throw new Error(
      `tar ${args.join(" ")} failed with status ${result.status}: ${result.stderr?.toString() ?? ""}`,
    );
  }
}

describe("Backup Creation", () => {
  test("creates backup of empty data directory", async () => {
    const meta = await backup.createBackup();
    expect(fs.existsSync(meta.path)).toBe(true);
    expect(meta.sizeBytes).toBeGreaterThan(0);
    expect(meta.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(meta.version).toBe(1);
  });

  test("creates backup of populated KV namespace", async () => {
    const kv = createKVNamespace(TEST_DIR, "test-ns");
    await kv.put("hello", "world");
    await kv.put("foo", "bar");
    kv.close();

    const meta = await backup.createBackup();
    expect(meta.sizeBytes).toBeGreaterThan(0);
  });

  test("creates backup with checksum sidecar", async () => {
    const meta = await backup.createBackup();
    const sidecarPath = `${meta.path}.meta.json`;
    expect(fs.existsSync(sidecarPath)).toBe(true);

    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf-8"));
    expect(sidecar.sha256).toBe(meta.sha256);
    expect(sidecar.path).toBe(meta.path);
  });

  test("backup captures WAL data via VACUUM INTO checkpointing", async () => {
    const kv = createKVNamespace(TEST_DIR, "wal-test");
    // Force WAL activity by inserting many records
    for (let i = 0; i < 100; i++) await kv.put(`key${i}`, `val${i}`);

    // Verify WAL file exists before backup (proves WAL mode is active)
    const kvDir = path.join(TEST_DIR, "kv");
    const beforeFiles = fs.readdirSync(kvDir);
    const hasWal = beforeFiles.some((f) => f.endsWith("-wal"));
    expect(hasWal).toBe(true);

    kv.close();

    // VACUUM INTO captures WAL contents into the staged backup file
    const meta = await backup.createBackup();
    expect(meta.sizeBytes).toBeGreaterThan(0);

    // After restore, all 100 keys are present (proves WAL data was captured)
    const restoreService = createBackupService(RESTORE_DIR);
    await restoreService.restoreBackup({ backupPath: meta.path });

    const restored = createKVNamespace(RESTORE_DIR, "wal-test");
    const value99 = await restored.get("key99");
    expect(value99).toBe("val99");
    const value0 = await restored.get("key0");
    expect(value0).toBe("val0");
    restored.close();
  });
});

describe("Backup Restore - happy path", () => {
  test("round-trip: KV data survives backup and restore", async () => {
    const kv1 = createKVNamespace(TEST_DIR, "roundtrip-ns");
    await kv1.put("alpha", "first");
    await kv1.put("beta", "second");
    await kv1.put("gamma", "third");
    kv1.close();

    const meta = await backup.createBackup();

    const restoreService = createBackupService(RESTORE_DIR);
    await restoreService.restoreBackup({ backupPath: meta.path });

    const kv2 = createKVNamespace(RESTORE_DIR, "roundtrip-ns");
    expect(await kv2.get("alpha")).toBe("first");
    expect(await kv2.get("beta")).toBe("second");
    expect(await kv2.get("gamma")).toBe("third");
    kv2.close();
  });

  test("round-trip: D1 data survives backup and restore", async () => {
    const db1 = createD1Database(TEST_DIR, "roundtrip-db");
    await db1.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
    await db1.prepare("INSERT INTO users (name) VALUES (?)").bind("Alice").run();
    await db1.prepare("INSERT INTO users (name) VALUES (?)").bind("Bob").run();
    db1.close();

    const meta = await backup.createBackup();

    const restoreService = createBackupService(RESTORE_DIR);
    await restoreService.restoreBackup({ backupPath: meta.path });

    const db2 = createD1Database(RESTORE_DIR, "roundtrip-db");
    const result = await db2.prepare("SELECT * FROM users ORDER BY id").all();
    expect(result.results).toHaveLength(2);
    expect((result.results[0] as any).name).toBe("Alice");
    expect((result.results[1] as any).name).toBe("Bob");
    db2.close();
  });

  test("round-trip: R2 blobs and metadata survive restore", async () => {
    const r1 = createR2Bucket(TEST_DIR, "roundtrip-bucket");
    await r1.put("file1.txt", "content one");
    await r1.put("file2.txt", "content two");
    r1.close();

    const meta = await backup.createBackup();

    const restoreService = createBackupService(RESTORE_DIR);
    await restoreService.restoreBackup({ backupPath: meta.path });

    const r2 = createR2Bucket(RESTORE_DIR, "roundtrip-bucket");
    const obj1 = await r2.get("file1.txt");
    const obj2 = await r2.get("file2.txt");
    expect(await obj1!.text()).toBe("content one");
    expect(await obj2!.text()).toBe("content two");
    r2.close();
  });

  test("restore accepts explicit expectedSha256 override", async () => {
    const kv = createKVNamespace(TEST_DIR, "explicit-sha");
    await kv.put("k", "v");
    kv.close();

    const meta = await backup.createBackup();
    fs.unlinkSync(`${meta.path}.meta.json`);

    const restoreService = createBackupService(RESTORE_DIR);
    await restoreService.restoreBackup({
      backupPath: meta.path,
      expectedSha256: meta.sha256,
    });

    const restored = createKVNamespace(RESTORE_DIR, "explicit-sha");
    expect(await restored.get("k")).toBe("v");
    restored.close();
  });
});

describe("Backup Restore - integrity safety", () => {
  test("restore verifies SHA-256 from sidecar and rejects tampered backup", async () => {
    const kv = createKVNamespace(TEST_DIR, "tamper-ns");
    await kv.put("data", "original");
    kv.close();

    const meta = await backup.createBackup();
    fs.writeFileSync(meta.path, Buffer.from("tampered content this is not a tar file"));

    const restoreService = createBackupService(RESTORE_DIR);
    await expect(
      restoreService.restoreBackup({ backupPath: meta.path }),
    ).rejects.toThrow(/checksum mismatch/i);
  });

  test("restore rejects when no sidecar AND no expectedSha256 provided", async () => {
    const meta = await backup.createBackup();
    fs.unlinkSync(`${meta.path}.meta.json`);

    const restoreService = createBackupService(RESTORE_DIR);
    await expect(
      restoreService.restoreBackup({ backupPath: meta.path }),
    ).rejects.toThrow(/integrity cannot be verified/i);
  });

  test("restore with explicit wrong expectedSha256 is rejected", async () => {
    const meta = await backup.createBackup();
    fs.unlinkSync(`${meta.path}.meta.json`);

    const restoreService = createBackupService(RESTORE_DIR);
    await expect(
      restoreService.restoreBackup({
        backupPath: meta.path,
        expectedSha256: "0".repeat(64),
      }),
    ).rejects.toThrow(/checksum mismatch/i);
  });
});

describe("Backup Restore - archive safety", () => {
  test("restore rejects tarball containing symlinks", async () => {
    // Build a tarball that contains a symlink. The quarantine walk catches
    // symlinks via lstat-based Dirent.isSymbolicLink() before ANY content
    // is moved into the data directory.
    const maliciousDir = path.join(TEST_DIR, "_malicious");
    fs.mkdirSync(maliciousDir, { recursive: true });
    fs.writeFileSync(path.join(maliciousDir, "_manifest.json"), '{"version":1,"createdAt":"2026-01-01T00:00:00Z","sourceDataDir":"/x"}');
    fs.symlinkSync("/etc/passwd", path.join(maliciousDir, "passwd-link"));

    const archivePath = path.join(TEST_DIR, "with-symlink.tar.gz");
    runTar(["-czf", archivePath, "-C", maliciousDir, "."]);

    const sha256 = computeSha256Sync(archivePath);

    const restoreService = createBackupService(RESTORE_DIR);
    await expect(
      restoreService.restoreBackup({
        backupPath: archivePath,
        expectedSha256: sha256,
      }),
    ).rejects.toThrow(/unsupported entry type "symlink"/i);

    // The data directory must be untouched after rejected restore
    const dataEntries = fs.existsSync(RESTORE_DIR)
      ? fs.readdirSync(RESTORE_DIR).filter((e) => e !== "backups")
      : [];
    expect(dataEntries).toHaveLength(0);
  });

  test("restore rejects tarball containing nested symlinks", async () => {
    const maliciousDir = path.join(TEST_DIR, "_malicious-nested");
    fs.mkdirSync(maliciousDir, { recursive: true });
    fs.writeFileSync(path.join(maliciousDir, "_manifest.json"), '{"version":1,"createdAt":"2026-01-01T00:00:00Z","sourceDataDir":"/x"}');

    const subDir = path.join(maliciousDir, "subdir");
    fs.mkdirSync(subDir);
    fs.writeFileSync(path.join(subDir, "innocent.txt"), "innocent");
    fs.symlinkSync("/etc/passwd", path.join(subDir, "deep-link"));

    const archivePath = path.join(TEST_DIR, "with-nested-symlink.tar.gz");
    runTar(["-czf", archivePath, "-C", maliciousDir, "."]);

    const sha256 = computeSha256Sync(archivePath);

    const restoreService = createBackupService(RESTORE_DIR);
    await expect(
      restoreService.restoreBackup({
        backupPath: archivePath,
        expectedSha256: sha256,
      }),
    ).rejects.toThrow(/symlink/i);
  });

  test("restore strips absolute paths from archive entries (tar safety)", async () => {
    // tar's --no-absolute-names flag strips leading "/" from entries.
    // This test verifies that an archive built with absolute paths cannot
    // write outside the dataDir; the entry lands as a relative path inside
    // dataDir if it survives validation.
    const maliciousDir = path.join(TEST_DIR, "_abs-path");
    fs.mkdirSync(maliciousDir, { recursive: true });
    fs.writeFileSync(path.join(maliciousDir, "_manifest.json"), '{"version":1,"createdAt":"2026-01-01T00:00:00Z","sourceDataDir":"/x"}');
    fs.writeFileSync(path.join(maliciousDir, "innocent.txt"), "innocent payload");

    const archivePath = path.join(TEST_DIR, "abs-paths.tar.gz");
    runTar([
      "-czf", archivePath,
      "-C", maliciousDir,
      "--absolute-names",
      "--transform", "s|^./innocent.txt|/etc/innocent.txt|",
      ".",
    ]);

    const sha256 = computeSha256Sync(archivePath);

    const restoreService = createBackupService(RESTORE_DIR);
    await restoreService.restoreBackup({
      backupPath: archivePath,
      expectedSha256: sha256,
    });

    // The leading "/" is stripped by tar, so the file lands at
    // RESTORE_DIR/etc/innocent.txt (proving path stripping took effect)
    const restoredPath = path.join(RESTORE_DIR, "etc", "innocent.txt");
    expect(fs.existsSync(restoredPath)).toBe(true);
    expect(fs.readFileSync(restoredPath, "utf-8")).toBe("innocent payload");

    // And no escape happened to the real /etc
    expect(fs.existsSync("/etc/innocent.txt")).toBe(false);
  });

  test("restore rejects tarball containing hardlinks", async () => {
    // Build a tarball with a hardlinked entry. The quarantine validator
    // detects regular files with nlink > 1 after extraction.
    const maliciousDir = path.join(TEST_DIR, "_hardlink");
    fs.mkdirSync(maliciousDir, { recursive: true });
    fs.writeFileSync(path.join(maliciousDir, "_manifest.json"), '{"version":1,"createdAt":"2026-01-01T00:00:00Z","sourceDataDir":"/x"}');

    // Create two hardlinked files. tar will preserve the link in the archive.
    const originalPath = path.join(maliciousDir, "original.txt");
    const linkPath = path.join(maliciousDir, "linked.txt");
    fs.writeFileSync(originalPath, "original content");
    fs.linkSync(originalPath, linkPath);

    // Verify the hardlink exists in the staging dir
    expect(fs.lstatSync(linkPath).nlink).toBe(2);

    const archivePath = path.join(TEST_DIR, "with-hardlink.tar.gz");
    runTar(["-czf", archivePath, "-C", maliciousDir, "."]);

    const sha256 = computeSha256Sync(archivePath);

    const restoreService = createBackupService(RESTORE_DIR);
    await expect(
      restoreService.restoreBackup({
        backupPath: archivePath,
        expectedSha256: sha256,
      }),
    ).rejects.toThrow(/hardlink|nlink/i);

    // The data directory must be untouched after rejected restore
    const dataEntries = fs.existsSync(RESTORE_DIR)
      ? fs.readdirSync(RESTORE_DIR).filter((e) => e !== "backups")
      : [];
    expect(dataEntries).toHaveLength(0);
  });
});

describe("Backup Restore - target dir handling", () => {
  test("restore refuses non-empty dataDir without overwrite flag", async () => {
    const kv = createKVNamespace(TEST_DIR, "preserve-ns");
    await kv.put("k", "v");
    kv.close();

    const meta = await backup.createBackup();

    fs.writeFileSync(path.join(RESTORE_DIR, "existing.txt"), "should not be touched");

    const restoreService = createBackupService(RESTORE_DIR);
    await expect(
      restoreService.restoreBackup({ backupPath: meta.path }),
    ).rejects.toThrow(/not empty/i);

    expect(fs.existsSync(path.join(RESTORE_DIR, "existing.txt"))).toBe(true);
  });

  test("restore with overwrite flag clears non-empty dataDir", async () => {
    const kv = createKVNamespace(TEST_DIR, "overwrite-ns");
    await kv.put("backup-key", "backup-value");
    kv.close();

    const meta = await backup.createBackup();

    fs.writeFileSync(path.join(RESTORE_DIR, "existing.txt"), "will be deleted");

    const restoreService = createBackupService(RESTORE_DIR);
    await restoreService.restoreBackup({ backupPath: meta.path, overwrite: true });

    expect(fs.existsSync(path.join(RESTORE_DIR, "existing.txt"))).toBe(false);

    const restored = createKVNamespace(RESTORE_DIR, "overwrite-ns");
    expect(await restored.get("backup-key")).toBe("backup-value");
    restored.close();
  });

  test("restore fails on missing backup file", async () => {
    const restoreService = createBackupService(RESTORE_DIR);
    await expect(
      restoreService.restoreBackup({ backupPath: "/nonexistent/backup.tar.gz" }),
    ).rejects.toThrow(/not found/i);
  });
});

describe("Backup Listing and Pruning", () => {
  test("listBackups returns metadata sorted newest-first", async () => {
    const meta1 = await backup.createBackup();
    await Bun.sleep(100);
    const meta2 = await backup.createBackup();

    const list = backup.listBackups();
    expect(list).toHaveLength(2);
    expect(list[0]!.createdAt >= list[1]!.createdAt).toBe(true);

    const paths = list.map((m) => m.path);
    expect(paths).toContain(meta1.path);
    expect(paths).toContain(meta2.path);
  });

  test("listBackups returns empty array when no backups exist", () => {
    const list = backup.listBackups();
    expect(list).toEqual([]);
  });

  test("pruneBackups removes backups older than retention period", async () => {
    const meta = await backup.createBackup();

    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const sidecarPath = `${meta.path}.meta.json`;
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf-8"));
    sidecar.createdAt = eightDaysAgo.toISOString();
    fs.writeFileSync(sidecarPath, JSON.stringify(sidecar));

    expect(backup.listBackups()).toHaveLength(1);

    const deleted = backup.pruneBackups(7);
    expect(deleted).toBe(1);
    expect(backup.listBackups()).toHaveLength(0);
    expect(fs.existsSync(meta.path)).toBe(false);
  });

  test("pruneBackups preserves recent backups", async () => {
    await backup.createBackup();
    await Bun.sleep(50);
    await backup.createBackup();

    const deleted = backup.pruneBackups(7);
    expect(deleted).toBe(0);
    expect(backup.listBackups()).toHaveLength(2);
  });
});
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "node:child_process";
import { createLogger } from "../logging.ts";

const logger = createLogger("backup");

export interface BackupMetadata {
  /** Timestamp the backup was created */
  createdAt: string;
  /** Schema version of the backup format */
  version: number;
  /** Size of the resulting backup file in bytes */
  sizeBytes: number;
  /** SHA-256 hash of the backup file contents */
  sha256: string;
  /** Path to the backup file */
  path: string;
}

export interface BackupOptions {
  /** Output directory for the backup file. Defaults to {dataDir}/backups */
  outputDir?: string;
  /** Compression level passed to gzip (1-9). Defaults to 6. */
  compressionLevel?: number;
}

export interface RestoreOptions {
  /** Path to backup .tar.gz file */
  backupPath: string;
  /** Whether to overwrite existing data dir contents */
  overwrite?: boolean;
  /**
   * Expected SHA-256 hash of the backup file. If provided, this is checked
   * before extraction and overrides any sidecar metadata. If not provided,
   * a sidecar `.meta.json` file MUST exist next to the backup.
   */
  expectedSha256?: string;
}

const BACKUP_FORMAT_VERSION = 1;

/**
 * BackupService creates point-in-time backups of all platform data.
 *
 * Backup strategy:
 * 1. For each SQLite database under dataDir, use VACUUM INTO to create a
 *    consistent checkpoint that includes any pending WAL data.
 * 2. Bundle all checkpointed databases plus non-SQLite files into a tar.gz
 *    archive. Symlinks and special files are skipped via Dirent inspection.
 * 3. Compute SHA-256 of the archive for integrity verification on restore.
 *
 * Restore strategy (defense in depth):
 * 1. Verify the backup file exists.
 * 2. MANDATORY integrity verification: either an explicit expectedSha256
 *    must be passed, or a sidecar .meta.json file must exist with the hash.
 * 3. Extract to an isolated quarantine directory, NOT into dataDir.
 * 4. Walk the extracted quarantine tree using readdirSync({withFileTypes:true}):
 *    - Reject symlinks (Dirent.isSymbolicLink uses lstat semantics)
 *    - Reject any entry that isn't a regular file or directory
 *    - Reject hardlinks: every regular file is stat'd and entries with
 *      st_nlink > 1 are rejected
 *    - Reject any path that escapes the quarantine root after realpath
 *      resolution
 * 5. Only after all validation passes, atomically move the quarantine
 *    contents into the data directory.
 */
export class BackupService {
  private dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  /**
   * Create a backup of the entire data directory.
   */
  async createBackup(options: BackupOptions = {}): Promise<BackupMetadata> {
    const outputDir = options.outputDir ?? path.join(this.dataDir, "backups");
    fs.mkdirSync(outputDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const tempStagingDir = path.join(outputDir, `_staging.${timestamp}.${process.pid}`);
    const finalArchivePath = path.join(outputDir, `platform-backup-${timestamp}.tar.gz`);

    fs.mkdirSync(tempStagingDir, { recursive: true });

    try {
      await this.stageDataDir(this.dataDir, tempStagingDir, outputDir);

      const manifest = {
        version: BACKUP_FORMAT_VERSION,
        createdAt: new Date().toISOString(),
        sourceDataDir: this.dataDir,
      };
      fs.writeFileSync(
        path.join(tempStagingDir, "_manifest.json"),
        JSON.stringify(manifest, null, 2),
      );

      await this.createTarball(tempStagingDir, finalArchivePath, options.compressionLevel ?? 6);

      const sha256 = await this.computeSha256(finalArchivePath);
      const stat = fs.statSync(finalArchivePath);

      const metadata: BackupMetadata = {
        createdAt: manifest.createdAt,
        version: BACKUP_FORMAT_VERSION,
        sizeBytes: stat.size,
        sha256,
        path: finalArchivePath,
      };

      fs.writeFileSync(`${finalArchivePath}.meta.json`, JSON.stringify(metadata, null, 2));

      logger.info("backup_created", {
        path: finalArchivePath,
        sizeBytes: stat.size,
        sha256,
      });

      return metadata;
    } finally {
      try {
        fs.rmSync(tempStagingDir, { recursive: true, force: true });
      } catch (error) {
        logger.warn("backup_staging_cleanup_failed", { tempStagingDir, error });
      }
    }
  }

  /**
   * Restore a backup into the data directory.
   *
   * SAFETY:
   * - Requires either expectedSha256 in options OR a sidecar .meta.json file.
   * - Extracts to an isolated quarantine directory FIRST.
   * - Validates extracted tree with lstat-based symlink check, regular-file
   *   stat-based hardlink check, and quarantine root containment check.
   * - Only after validation, moves contents into dataDir.
   */
  async restoreBackup(options: RestoreOptions): Promise<void> {
    const { backupPath, expectedSha256 } = options;
    const overwrite = options.overwrite ?? false;

    if (!fs.existsSync(backupPath)) {
      throw new Error(`Backup file not found: ${backupPath}`);
    }

    // Step 1: Determine trusted SHA-256 from one of two trusted sources.
    const metaPath = `${backupPath}.meta.json`;
    let trustedSha: string;
    let trustedVersion: number = BACKUP_FORMAT_VERSION;

    if (expectedSha256) {
      trustedSha = expectedSha256;
    } else if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as BackupMetadata;
      trustedSha = meta.sha256;
      trustedVersion = meta.version;
    } else {
      throw new Error(
        `Backup integrity cannot be verified: no sidecar metadata at ${metaPath} ` +
        `and no expectedSha256 was provided. Restore refused.`,
      );
    }

    // Step 2: Verify the backup file matches the trusted hash
    const actualSha = await this.computeSha256(backupPath);
    if (actualSha !== trustedSha) {
      throw new Error(
        `Backup checksum mismatch: expected ${trustedSha}, got ${actualSha}`,
      );
    }

    if (trustedVersion !== BACKUP_FORMAT_VERSION) {
      throw new Error(
        `Backup format version ${trustedVersion} is not supported (expected ${BACKUP_FORMAT_VERSION})`,
      );
    }

    // Step 3: Check that the data directory is empty (or overwrite is set).
    if (fs.existsSync(this.dataDir)) {
      const entries = fs.readdirSync(this.dataDir).filter((e) => e !== "backups");
      if (entries.length > 0 && !overwrite) {
        throw new Error(
          `Target data directory is not empty: ${this.dataDir} (set overwrite=true to clear it)`,
        );
      }
    }

    // Step 4: Extract to an isolated quarantine directory.
    const backupDir = path.dirname(backupPath);
    const quarantineDir = path.join(
      backupDir,
      `_restore_quarantine.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`,
    );
    fs.mkdirSync(quarantineDir, { recursive: true });

    try {
      await this.extractTarballToQuarantine(backupPath, quarantineDir);

      // Step 5: Walk the extracted tree and validate every entry.
      this.validateQuarantineTree(quarantineDir);

      // Step 6: Manifest must be present
      const quarantineManifest = path.join(quarantineDir, "_manifest.json");
      if (!fs.existsSync(quarantineManifest)) {
        throw new Error("Backup is missing _manifest.json - it may be corrupt");
      }

      // Step 7: Clear the data directory now that we're committed
      if (fs.existsSync(this.dataDir)) {
        const entries = fs.readdirSync(this.dataDir).filter((e) => e !== "backups");
        if (overwrite) {
          for (const entry of entries) {
            fs.rmSync(path.join(this.dataDir, entry), { recursive: true, force: true });
          }
        }
      }
      fs.mkdirSync(this.dataDir, { recursive: true });

      // Step 8: Move validated contents into dataDir.
      for (const entry of fs.readdirSync(quarantineDir)) {
        if (entry === "_manifest.json") continue;
        const srcPath = path.join(quarantineDir, entry);
        const dstPath = path.join(this.dataDir, entry);
        fs.renameSync(srcPath, dstPath);
      }

      logger.info("backup_restored", { backupPath, dataDir: this.dataDir });
    } finally {
      try {
        fs.rmSync(quarantineDir, { recursive: true, force: true });
      } catch (error) {
        logger.warn("backup_quarantine_cleanup_failed", { quarantineDir, error });
      }
    }
  }

  listBackups(backupDir?: string): BackupMetadata[] {
    const dir = backupDir ?? path.join(this.dataDir, "backups");
    if (!fs.existsSync(dir)) return [];

    const results: BackupMetadata[] = [];
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".meta.json")) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf-8")) as BackupMetadata;
        if (fs.existsSync(meta.path)) {
          results.push(meta);
        }
      } catch (error) {
        logger.warn("backup_metadata_read_failed", { entry, error });
      }
    }

    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  pruneBackups(retentionDays: number, backupDir?: string): number {
    const dir = backupDir ?? path.join(this.dataDir, "backups");
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    let deleted = 0;

    for (const meta of this.listBackups(dir)) {
      if (new Date(meta.createdAt).getTime() < cutoff) {
        try {
          fs.unlinkSync(meta.path);
          fs.unlinkSync(`${meta.path}.meta.json`);
          deleted += 1;
        } catch (error) {
          logger.warn("backup_prune_failed", { path: meta.path, error });
        }
      }
    }

    return deleted;
  }

  private async stageDataDir(
    sourceDir: string,
    stagingDir: string,
    excludeDir: string,
  ): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(sourceDir, { withFileTypes: true });
    } catch (error) {
      logger.warn("backup_readdir_failed", { sourceDir, error });
      return;
    }

    const resolvedExclude = path.resolve(excludeDir);

    for (const entry of entries) {
      const sourcePath = path.join(sourceDir, entry.name);

      if (path.resolve(sourcePath) === resolvedExclude) continue;

      if (entry.isSymbolicLink()) {
        logger.warn("backup_skipping_symlink", { sourcePath });
        continue;
      }

      const relativePath = path.relative(this.dataDir, sourcePath);
      const stagingPath = path.join(stagingDir, relativePath);

      if (entry.isDirectory()) {
        fs.mkdirSync(stagingPath, { recursive: true });
        await this.stageDataDir(sourcePath, stagingDir, excludeDir);
      } else if (entry.isFile()) {
        await this.stageFile(sourcePath, stagingPath);
      }
    }
  }

  private async stageFile(sourcePath: string, stagingPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(stagingPath), { recursive: true });

    if (sourcePath.endsWith("-wal") || sourcePath.endsWith("-shm")) {
      return;
    }

    if (sourcePath.endsWith(".sqlite")) {
      await this.checkpointDatabase(sourcePath, stagingPath);
    } else {
      fs.copyFileSync(sourcePath, stagingPath);
    }
  }

  private async checkpointDatabase(sourcePath: string, stagingPath: string): Promise<void> {
    let db: Database | null = null;
    try {
      db = new Database(sourcePath, { readonly: true });
      if (stagingPath.includes("'")) {
        throw new Error(`Backup staging path contains unsafe characters: ${stagingPath}`);
      }
      db.run(`VACUUM INTO '${stagingPath}'`);
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  private async createTarball(
    sourceDir: string,
    targetPath: string,
    compressionLevel: number,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const tar = spawn(
        "tar",
        ["-czf", targetPath, "-C", sourceDir, "."],
        {
          env: { ...process.env, GZIP: `-${compressionLevel}` },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stderr = "";
      tar.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

      tar.on("error", reject);
      tar.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`tar exited with code ${code}: ${stderr}`));
      });
    });
  }

  private async extractTarballToQuarantine(
    archivePath: string,
    quarantineDir: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const tar = spawn(
        "tar",
        ["-xzf", archivePath, "-C", quarantineDir],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      let stderr = "";
      tar.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

      tar.on("error", reject);
      tar.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`tar extract exited with code ${code}: ${stderr}`));
      });
    });
  }

  /**
   * Walk the quarantine tree and validate every entry.
   *
   * Rejection rules:
   *   - Symlinks (detected via Dirent.isSymbolicLink, which uses lstat)
   *   - Hardlinks (detected via stat.nlink > 1 on regular files)
   *   - Any non-file/non-directory entry type
   *   - Any directory whose realpath escapes the quarantine root
   */
  private validateQuarantineTree(quarantineDir: string): void {
    const resolvedQuarantine = fs.realpathSync(quarantineDir);

    const walk = (dir: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      for (const entry of entries) {
        const entryPath = path.join(dir, entry.name);
        const relPath = path.relative(quarantineDir, entryPath);

        // Symlink detection (Dirent uses lstat semantics)
        if (entry.isSymbolicLink()) {
          throw new Error(
            `Backup archive contains unsupported entry type "symlink" at ${relPath}`,
          );
        }

        // Reject anything that isn't a regular file or directory.
        // This catches sockets, FIFOs, character devices, block devices.
        if (!entry.isFile() && !entry.isDirectory()) {
          throw new Error(
            `Backup archive contains unsupported entry type at ${relPath}`,
          );
        }

        // Hardlink detection: regular files with link count > 1 indicate
        // a hardlinked tar entry. Freshly extracted files from a clean
        // tarball should always have nlink == 1.
        if (entry.isFile()) {
          let stat: fs.Stats;
          try {
            stat = fs.lstatSync(entryPath);
          } catch (error) {
            throw new Error(
              `Cannot stat ${relPath}: ${error}`,
            );
          }

          if (stat.nlink > 1) {
            throw new Error(
              `Backup archive contains unsupported entry type "hardlink" at ${relPath} (nlink=${stat.nlink})`,
            );
          }
        }

        // For directories, verify the resolved path stays within the
        // quarantine root (defense against any clever filesystem trickery).
        if (entry.isDirectory()) {
          let resolved: string;
          try {
            resolved = fs.realpathSync(entryPath);
          } catch (error) {
            throw new Error(
              `Cannot resolve path ${relPath}: ${error}`,
            );
          }

          if (!resolved.startsWith(resolvedQuarantine + path.sep) && resolved !== resolvedQuarantine) {
            throw new Error(
              `Backup archive entry escapes quarantine root: ${relPath} -> ${resolved}`,
            );
          }

          walk(entryPath);
        }
      }
    };

    walk(quarantineDir);
  }

  private async computeSha256(filePath: string): Promise<string> {
    const hasher = new Bun.CryptoHasher("sha256");
    const file = Bun.file(filePath);
    const stream = file.stream();
    const reader = stream.getReader();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hasher.update(value);
    }

    return hasher.digest("hex");
  }
}

export function createBackupService(dataDir: string): BackupService {
  return new BackupService(dataDir);
}
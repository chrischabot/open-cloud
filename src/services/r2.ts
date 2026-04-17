import { assertSafeResourceId } from "../validation.ts";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import type {
  R2Bucket,
  R2Object,
  R2ObjectBody,
  R2Objects,
  R2GetOptions,
  R2PutOptions,
  R2ListOptions,
  R2MultipartOptions,
  R2MultipartUpload,
  R2UploadedPart,
  R2HTTPMetadata,
  R2Checksums,
  R2StringChecksums,
} from "../types.ts";

const METADATA_INIT_SQL = `
CREATE TABLE IF NOT EXISTS objects (
  key TEXT PRIMARY KEY,
  blob_hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  etag TEXT NOT NULL,
  version TEXT NOT NULL,
  uploaded INTEGER NOT NULL,
  content_type TEXT DEFAULT 'application/octet-stream',
  custom_metadata TEXT DEFAULT '{}',
  http_metadata TEXT DEFAULT '{}',
  storage_class TEXT DEFAULT 'Standard'
);
CREATE INDEX IF NOT EXISTS idx_objects_blob_hash ON objects(blob_hash);
CREATE TABLE IF NOT EXISTS multipart_uploads (
  upload_id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  http_metadata TEXT DEFAULT '{}',
  custom_metadata TEXT DEFAULT '{}',
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS multipart_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  blob_hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);
CREATE INDEX IF NOT EXISTS idx_parts_blob_hash ON multipart_parts(blob_hash);
`;

function safeJsonParse<T>(value: string | null | undefined): T | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

class R2ChecksumsImpl implements R2Checksums {
  readonly md5?: ArrayBuffer;
  readonly sha1?: ArrayBuffer;
  readonly sha256?: ArrayBuffer;

  constructor(sha256Hex?: string) {
    if (sha256Hex) {
      const bytes = new Uint8Array(sha256Hex.match(/.{2}/g)!.map(b => parseInt(b, 16)));
      this.sha256 = bytes.buffer as ArrayBuffer;
    }
  }

  toJSON(): R2StringChecksums {
    const result: R2StringChecksums = {};
    if (this.sha256) {
      result.sha256 = Array.from(new Uint8Array(this.sha256)).map(b => b.toString(16).padStart(2, "0")).join("");
    }
    return result;
  }
}

interface ObjectRow {
  key: string;
  blob_hash: string;
  size: number;
  etag: string;
  version: string;
  uploaded: number;
  content_type: string;
  custom_metadata: string;
  http_metadata: string;
  storage_class: string;
}

class R2ObjectImpl implements R2Object {
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
  readonly checksums: R2Checksums;
  readonly uploaded: Date;
  readonly httpMetadata?: R2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
  readonly range?: undefined;
  readonly storageClass: string;

  constructor(row: ObjectRow) {
    this.key = row.key;
    this.version = row.version;
    this.size = row.size;
    this.etag = row.etag;
    this.httpEtag = `"${row.etag}"`;
    this.checksums = new R2ChecksumsImpl(row.blob_hash);
    this.uploaded = new Date(row.uploaded * 1000);
    this.httpMetadata = safeJsonParse<R2HTTPMetadata>(row.http_metadata);
    this.customMetadata = safeJsonParse<Record<string, string>>(row.custom_metadata);
    this.storageClass = row.storage_class;
  }

  writeHttpMetadata(headers: Headers): void {
    if (this.httpMetadata?.contentType) headers.set("content-type", this.httpMetadata.contentType);
    if (this.httpMetadata?.contentLanguage) headers.set("content-language", this.httpMetadata.contentLanguage);
    if (this.httpMetadata?.contentDisposition) headers.set("content-disposition", this.httpMetadata.contentDisposition);
    if (this.httpMetadata?.contentEncoding) headers.set("content-encoding", this.httpMetadata.contentEncoding);
    if (this.httpMetadata?.cacheControl) headers.set("cache-control", this.httpMetadata.cacheControl);
    headers.set("etag", this.httpEtag);
    headers.set("last-modified", this.uploaded.toUTCString());
  }
}

function resolveHttpMetadata(input?: R2HTTPMetadata | Headers): R2HTTPMetadata {
  if (!input) return {};
  if (input instanceof Headers) {
    return {
      contentType: input.get("content-type") ?? undefined,
      cacheControl: input.get("cache-control") ?? undefined,
      contentDisposition: input.get("content-disposition") ?? undefined,
      contentEncoding: input.get("content-encoding") ?? undefined,
      contentLanguage: input.get("content-language") ?? undefined,
    };
  }
  return input;
}

async function resolveValue(value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob): Promise<ArrayBuffer> {
  if (value === null) return new ArrayBuffer(0);
  if (typeof value === "string") return new TextEncoder().encode(value).buffer as ArrayBuffer;
  if (value instanceof Blob) return value.arrayBuffer();
  if (value instanceof ReadableStream) return Bun.readableStreamToArrayBuffer(value);
  if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  return value;
}

/**
 * Atomically write data to a target blob path.
 * Strategy: write to a unique temp file, fsync to ensure durability,
 * then atomic-rename into place. On any failure, the temp file is removed.
 *
 * Content-addressed deduplication: if the target already exists with the
 * same hash, we skip the write entirely.
 */
async function atomicWriteBlob(targetPath: string, data: ArrayBuffer | Uint8Array): Promise<void> {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  if (fs.existsSync(targetPath)) {
    return;
  }

  const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  let fd: number | null = null;

  try {
    fd = fs.openSync(tempPath, "w");
    const buffer = data instanceof Uint8Array
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(data);
    fs.writeSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Stream-assemble a multipart upload by sequentially copying part files
 * into a temp file using small read/write buffers. Avoids loading the
 * entire object into memory.
 *
 * Returns the assembled file size and SHA-256 hash.
 */
async function atomicAssembleMultipart(
  targetPath: string,
  partPaths: string[],
): Promise<{ size: number; sha256: string }> {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  if (fs.existsSync(targetPath)) {
    const stat = fs.statSync(targetPath);
    const hasher = new Bun.CryptoHasher("sha256");
    const fd = fs.openSync(targetPath, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      let pos = 0;
      while (true) {
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        if (n === 0) break;
        hasher.update(buf.subarray(0, n));
        pos += n;
      }
      return { size: stat.size, sha256: hasher.digest("hex") };
    } finally {
      fs.closeSync(fd);
    }
  }

  const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  let outFd: number | null = null;
  const hasher = new Bun.CryptoHasher("sha256");
  let totalSize = 0;
  const COPY_BUF_SIZE = 64 * 1024;
  const copyBuf = Buffer.alloc(COPY_BUF_SIZE);

  try {
    outFd = fs.openSync(tempPath, "w");

    for (const partPath of partPaths) {
      const inFd = fs.openSync(partPath, "r");
      try {
        let pos = 0;
        while (true) {
          const bytesRead = fs.readSync(inFd, copyBuf, 0, COPY_BUF_SIZE, pos);
          if (bytesRead === 0) break;
          fs.writeSync(outFd, copyBuf, 0, bytesRead);
          hasher.update(copyBuf.subarray(0, bytesRead));
          totalSize += bytesRead;
          pos += bytesRead;
        }
      } finally {
        fs.closeSync(inFd);
      }
    }

    fs.fsyncSync(outFd);
    fs.closeSync(outFd);
    outFd = null;

    fs.renameSync(tempPath, targetPath);

    return { size: totalSize, sha256: hasher.digest("hex") };
  } catch (error) {
    if (outFd !== null) {
      try { fs.closeSync(outFd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
    throw error;
  }
}

export interface R2GcResult {
  /** Number of orphan blob files deleted */
  blobsDeleted: number;
  /** Total bytes reclaimed from disk */
  bytesReclaimed: number;
  /** Number of blob files inspected */
  blobsScanned: number;
  /** Hashes of blobs that were deleted (for logging/audit) */
  deletedHashes: string[];
}

export class R2BucketImpl implements R2Bucket {
  private db: Database;
  private blobDir: string;

  constructor(bucketDir: string) {
    fs.mkdirSync(bucketDir, { recursive: true });
    const blobDir = path.join(bucketDir, "blobs");
    fs.mkdirSync(blobDir, { recursive: true });

    this.blobDir = blobDir;
    this.db = new Database(path.join(bucketDir, "metadata.sqlite"));
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(METADATA_INIT_SQL);
  }

  async head(key: string): Promise<R2Object | null> {
    const row = this.db.query("SELECT * FROM objects WHERE key = ?").get(key) as ObjectRow | null;
    if (!row) return null;
    return new R2ObjectImpl(row);
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
    const row = this.db.query("SELECT * FROM objects WHERE key = ?").get(key) as ObjectRow | null;
    if (!row) return null;

    if (options?.onlyIf && !(options.onlyIf instanceof Headers)) {
      const cond = options.onlyIf;
      if (cond.etagMatches && cond.etagMatches !== row.etag) return null;
      if (cond.etagDoesNotMatch && cond.etagDoesNotMatch === row.etag) return null;
      if (cond.uploadedBefore && row.uploaded * 1000 >= cond.uploadedBefore.getTime()) return null;
      if (cond.uploadedAfter && row.uploaded * 1000 <= cond.uploadedAfter.getTime()) return null;
    }

    const blobPath = this.getBlobPath(row.blob_hash);
    const file = Bun.file(blobPath);
    const obj = new R2ObjectImpl(row);
    let bodyUsed = false;

    const body: R2ObjectBody = {
      key: obj.key,
      version: obj.version,
      size: obj.size,
      etag: obj.etag,
      httpEtag: obj.httpEtag,
      checksums: obj.checksums,
      uploaded: obj.uploaded,
      httpMetadata: obj.httpMetadata,
      customMetadata: obj.customMetadata,
      range: obj.range,
      storageClass: obj.storageClass,
      writeHttpMetadata: obj.writeHttpMetadata.bind(obj),

      get body() {
        return file.stream();
      },
      get bodyUsed() {
        return bodyUsed;
      },
      async arrayBuffer() {
        bodyUsed = true;
        return file.arrayBuffer();
      },
      async text() {
        bodyUsed = true;
        return file.text();
      },
      async json<T>() {
        bodyUsed = true;
        return file.json() as T;
      },
      async blob() {
        bodyUsed = true;
        const ab = await file.arrayBuffer();
        return new Blob([ab], { type: row.content_type });
      },
    };

    return body;
  }

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object> {
    const data = await resolveValue(value);

    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(new Uint8Array(data));
    const hash = hasher.digest("hex");

    const blobPath = this.getBlobPath(hash);
    await atomicWriteBlob(blobPath, data);

    const etag = hash.slice(0, 32);
    const version = crypto.randomUUID().replace(/-/g, "");
    const now = Math.floor(Date.now() / 1000);

    const httpMeta = resolveHttpMetadata(options?.httpMetadata);
    const contentType = httpMeta.contentType ?? "application/octet-stream";

    this.db.run(
      `INSERT OR REPLACE INTO objects (key, blob_hash, size, etag, version, uploaded, content_type, custom_metadata, http_metadata, storage_class)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        key, hash, data.byteLength, etag, version, now,
        contentType,
        JSON.stringify(options?.customMetadata ?? {}),
        JSON.stringify(httpMeta),
        options?.storageClass ?? "Standard",
      ],
    );

    const row = this.db.query("SELECT * FROM objects WHERE key = ?").get(key) as ObjectRow;
    return new R2ObjectImpl(row);
  }

  async delete(keys: string | string[]): Promise<void> {
    const keyList = Array.isArray(keys) ? keys : [keys];
    if (keyList.length === 0) return;
    const placeholders = keyList.map(() => "?").join(",");
    this.db.run(`DELETE FROM objects WHERE key IN (${placeholders})`, keyList);
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    const limit = options?.limit ?? 1000;
    const prefix = options?.prefix ?? "";
    const delimiter = options?.delimiter;
    const cursor = options?.cursor;
    const startAfter = options?.startAfter;

    let sql = "SELECT * FROM objects WHERE 1=1";
    const params: unknown[] = [];

    if (prefix) {
      sql += " AND key LIKE ?";
      params.push(prefix + "%");
    }
    if (cursor) {
      const decodedCursor = Buffer.from(cursor, "base64").toString("utf-8");
      sql += " AND key > ?";
      params.push(decodedCursor);
    }
    if (startAfter) {
      sql += " AND key > ?";
      params.push(startAfter);
    }

    sql += " ORDER BY key ASC LIMIT ?";
    params.push(limit + 1);

    const rows = this.db.query(sql).all(...params) as ObjectRow[];
    const truncated = rows.length > limit;
    const resultRows = truncated ? rows.slice(0, limit) : rows;

    let objects = resultRows.map(row => new R2ObjectImpl(row) as R2Object);
    let delimitedPrefixes: string[] = [];

    if (delimiter) {
      const prefixSet = new Set<string>();
      const filteredObjects: R2Object[] = [];

      for (const obj of objects) {
        const rest = obj.key.slice(prefix.length);
        const delimIdx = rest.indexOf(delimiter);
        if (delimIdx >= 0) {
          prefixSet.add(prefix + rest.slice(0, delimIdx + delimiter.length));
        } else {
          filteredObjects.push(obj);
        }
      }

      objects = filteredObjects;
      delimitedPrefixes = Array.from(prefixSet).sort();
    }

    if (truncated) {
      const lastKey = resultRows[resultRows.length - 1]!.key;
      return {
        objects,
        delimitedPrefixes,
        truncated: true,
        cursor: Buffer.from(lastKey, "utf-8").toString("base64"),
      };
    }

    return { objects, delimitedPrefixes, truncated: false };
  }

  async createMultipartUpload(key: string, options?: R2MultipartOptions): Promise<R2MultipartUpload> {
    const uploadId = crypto.randomUUID();
    const normalizedHttpMeta = resolveHttpMetadata(options?.httpMetadata);

    this.db.run(
      "INSERT INTO multipart_uploads (upload_id, key, http_metadata, custom_metadata) VALUES (?, ?, ?, ?)",
      [uploadId, key, JSON.stringify(normalizedHttpMeta), JSON.stringify(options?.customMetadata ?? {})],
    );
    return this.createMultipartHandle(key, uploadId);
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload {
    return this.createMultipartHandle(key, uploadId);
  }

  /**
   * Garbage collect orphan blob files that are not referenced by any object
   * or any in-progress multipart upload.
   *
   * Safe to run while the bucket is in use. Also cleans up stale temp files
   * older than 1 hour and removes empty prefix directories.
   */
  async gc(): Promise<R2GcResult> {
    const liveHashes = new Set<string>();

    const objectHashes = this.db.query("SELECT DISTINCT blob_hash FROM objects").all() as Array<{ blob_hash: string }>;
    for (const row of objectHashes) liveHashes.add(row.blob_hash);

    const partHashes = this.db.query("SELECT DISTINCT blob_hash FROM multipart_parts").all() as Array<{ blob_hash: string }>;
    for (const row of partHashes) liveHashes.add(row.blob_hash);

    let blobsDeleted = 0;
    let bytesReclaimed = 0;
    let blobsScanned = 0;
    const deletedHashes: string[] = [];

    if (!fs.existsSync(this.blobDir)) {
      return { blobsDeleted, bytesReclaimed, blobsScanned, deletedHashes };
    }

    const prefixDirs = fs.readdirSync(this.blobDir);

    for (const entry of prefixDirs) {
      const entryPath = path.join(this.blobDir, entry);
      let entryStat: fs.Stats;
      try {
        entryStat = fs.statSync(entryPath);
      } catch {
        continue;
      }

      if (!entryStat.isFile()) continue;

      const isStaleTemp =
        entry.startsWith("_assembling.") || entry.includes(".tmp.");

      if (!isStaleTemp) continue;

      const ageMs = Date.now() - entryStat.mtimeMs;
      if (ageMs > 3600 * 1000) {
        try {
          fs.unlinkSync(entryPath);
          blobsDeleted += 1;
          bytesReclaimed += entryStat.size;
        } catch { /* ignore */ }
      }
    }

    for (const prefix of prefixDirs) {
      const prefixPath = path.join(this.blobDir, prefix);

      let stat: fs.Stats;
      try {
        stat = fs.statSync(prefixPath);
      } catch {
        continue;
      }

      if (!stat.isDirectory()) continue;

      const entries = fs.readdirSync(prefixPath);
      for (const entry of entries) {
        if (entry.includes(".tmp.")) {
          // Stale temp files older than 1 hour are removed
          try {
            const tempPath = path.join(prefixPath, entry);
            const tempStat = fs.statSync(tempPath);
            const ageMs = Date.now() - tempStat.mtimeMs;
            if (ageMs > 3600 * 1000) {
              fs.unlinkSync(tempPath);
              blobsDeleted += 1;
              bytesReclaimed += tempStat.size;
            }
          } catch { /* ignore */ }
          continue;
        }

        blobsScanned += 1;

        if (liveHashes.has(entry)) continue;

        const blobPath = path.join(prefixPath, entry);
        try {
          const blobStat = fs.statSync(blobPath);
          fs.unlinkSync(blobPath);
          blobsDeleted += 1;
          bytesReclaimed += blobStat.size;
          deletedHashes.push(entry);
        } catch {
          // File may have been deleted concurrently
        }
      }

      try {
        const remaining = fs.readdirSync(prefixPath);
        if (remaining.length === 0) {
          fs.rmdirSync(prefixPath);
        }
      } catch { /* ignore */ }
    }

    return { blobsDeleted, bytesReclaimed, blobsScanned, deletedHashes };
  }

  private createMultipartHandle(key: string, uploadId: string): R2MultipartUpload {
    const bucket = this;
    return {
      key,
      uploadId,

      async uploadPart(partNumber: number, value: ReadableStream | ArrayBuffer | string | Blob): Promise<R2UploadedPart> {
        const data = await resolveValue(value);

        const hasher = new Bun.CryptoHasher("sha256");
        hasher.update(new Uint8Array(data));
        const hash = hasher.digest("hex");
        const etag = hash.slice(0, 32);

        const blobPath = bucket.getBlobPath(hash);
        await atomicWriteBlob(blobPath, data);

        bucket.db.run(
          "INSERT OR REPLACE INTO multipart_parts (upload_id, part_number, blob_hash, size, etag) VALUES (?, ?, ?, ?, ?)",
          [uploadId, partNumber, hash, data.byteLength, etag],
        );

        return { partNumber, etag };
      },

      async abort(): Promise<void> {
        const partHashes = bucket.db.query(
          "SELECT DISTINCT blob_hash FROM multipart_parts WHERE upload_id = ?"
        ).all(uploadId) as Array<{ blob_hash: string }>;

        const tx = bucket.db.transaction(() => {
          bucket.db.run("DELETE FROM multipart_parts WHERE upload_id = ?", [uploadId]);
          bucket.db.run("DELETE FROM multipart_uploads WHERE upload_id = ?", [uploadId]);
        });
        tx();

        for (const { blob_hash } of partHashes) {
          const objectRef = bucket.db.query(
            "SELECT 1 FROM objects WHERE blob_hash = ? LIMIT 1"
          ).get(blob_hash);

          if (objectRef) continue;

          const partRef = bucket.db.query(
            "SELECT 1 FROM multipart_parts WHERE blob_hash = ? LIMIT 1"
          ).get(blob_hash);

          if (partRef) continue;

          const blobPath = bucket.getBlobPath(blob_hash);
          try {
            fs.unlinkSync(blobPath);
          } catch {
            // File may have been deleted concurrently or never existed
          }
        }
      },

      async complete(uploadedParts: R2UploadedPart[]): Promise<R2Object> {
        const storedParts = bucket.db.query(
          "SELECT part_number, blob_hash, size, etag FROM multipart_parts WHERE upload_id = ? ORDER BY part_number ASC"
        ).all(uploadId) as Array<{ part_number: number; blob_hash: string; size: number; etag: string }>;

        const storedMap = new Map<number, { blob_hash: string; size: number; etag: string }>();
        for (const sp of storedParts) {
          storedMap.set(sp.part_number, sp);
        }

        const providedMap = new Map<number, R2UploadedPart>();
        for (const p of uploadedParts) {
          providedMap.set(p.partNumber, p);
        }

        for (const [partNumber, provided] of providedMap) {
          const stored = storedMap.get(partNumber);
          if (!stored) {
            throw new Error(`Part ${partNumber} not found for upload ${uploadId}`);
          }
          if (stored.etag !== provided.etag) {
            throw new Error(
              `ETag mismatch for part ${partNumber}: provided "${provided.etag}", stored "${stored.etag}"`
            );
          }
        }

        for (const [partNumber] of storedMap) {
          if (!providedMap.has(partNumber)) {
            throw new Error(
              `Stored part ${partNumber} for upload ${uploadId} was not included in the completion request`
            );
          }
        }

        const sortedPartNumbers = Array.from(providedMap.keys()).sort((a, b) => a - b);
        const partPaths = sortedPartNumbers.map((partNumber) => {
          const stored = storedMap.get(partNumber)!;
          return bucket.getBlobPath(stored.blob_hash);
        });

        // Stream-assemble parts to a temp file in the blobs dir.
        // We don't know the final hash yet, so write to a unique temp path
        // then move it into place once we know the hash.
        const tempBlobPath = path.join(
          bucket.blobDir,
          `_assembling.${uploadId}.${process.pid}.${Date.now()}`
        );

        let assembledHash: string;
        let assembledSize: number;

        try {
          const result = await atomicAssembleMultipart(tempBlobPath, partPaths);
          assembledHash = result.sha256;
          assembledSize = result.size;
        } catch (error) {
          try { fs.unlinkSync(tempBlobPath); } catch { /* ignore */ }
          throw error;
        }

        const finalBlobPath = bucket.getBlobPath(assembledHash);

        try {
          fs.mkdirSync(path.dirname(finalBlobPath), { recursive: true });
          if (fs.existsSync(finalBlobPath)) {
            fs.unlinkSync(tempBlobPath);
          } else {
            fs.renameSync(tempBlobPath, finalBlobPath);
          }
        } catch (error) {
          try { fs.unlinkSync(tempBlobPath); } catch { /* ignore */ }
          throw error;
        }

        const upload = bucket.db.query(
          "SELECT http_metadata, custom_metadata FROM multipart_uploads WHERE upload_id = ?"
        ).get(uploadId) as { http_metadata: string; custom_metadata: string } | null;

        const httpMeta = upload ? safeJsonParse<R2HTTPMetadata>(upload.http_metadata) : undefined;
        const customMeta = upload ? safeJsonParse<Record<string, string>>(upload.custom_metadata) : undefined;

        const etag = assembledHash.slice(0, 32);
        const version = crypto.randomUUID().replace(/-/g, "");
        const now = Math.floor(Date.now() / 1000);
        const resolvedHttpMeta = resolveHttpMetadata(httpMeta);
        const contentType = resolvedHttpMeta.contentType ?? "application/octet-stream";

        bucket.db.run(
          `INSERT OR REPLACE INTO objects (key, blob_hash, size, etag, version, uploaded, content_type, custom_metadata, http_metadata, storage_class)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            key, assembledHash, assembledSize, etag, version, now,
            contentType,
            JSON.stringify(customMeta ?? {}),
            JSON.stringify(resolvedHttpMeta),
            "Standard",
          ],
        );

        bucket.db.run("DELETE FROM multipart_parts WHERE upload_id = ?", [uploadId]);
        bucket.db.run("DELETE FROM multipart_uploads WHERE upload_id = ?", [uploadId]);

        const row = bucket.db.query("SELECT * FROM objects WHERE key = ?").get(key) as ObjectRow;
        return new R2ObjectImpl(row);
      },
    };
  }

  getBlobPath(hash: string): string {
    const prefix = hash.slice(0, 2);
    return path.join(this.blobDir, prefix, hash);
  }

  close(): void {
    this.db.close();
  }
}

export function createR2Bucket(dataDir: string, bucketName: string): R2BucketImpl {
  const safeBucketName = assertSafeResourceId(bucketName, "R2 bucket ID");
  const bucketDir = path.join(dataDir, "r2", safeBucketName);
  return new R2BucketImpl(bucketDir);
}
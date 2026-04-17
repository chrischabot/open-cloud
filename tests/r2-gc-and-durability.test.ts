import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createR2Bucket, R2BucketImpl } from "../src/services/r2.ts";
import * as fs from "fs";
import * as path from "path";

const TEST_DIR = "/tmp/platform-test-r2-gc";

let bucket: R2BucketImpl;
let bucketDir: string;
let blobsDir: string;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  bucket = createR2Bucket(TEST_DIR, "test-gc-bucket");
  bucketDir = path.join(TEST_DIR, "r2", "test-gc-bucket");
  blobsDir = path.join(bucketDir, "blobs");
});

afterEach(() => {
  bucket.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

function countBlobFiles(): number {
  if (!fs.existsSync(blobsDir)) return 0;
  let count = 0;
  for (const prefix of fs.readdirSync(blobsDir)) {
    const prefixPath = path.join(blobsDir, prefix);
    let stat: fs.Stats;
    try { stat = fs.statSync(prefixPath); } catch { continue; }
    if (!stat.isDirectory()) continue;
    for (const entry of fs.readdirSync(prefixPath)) {
      if (!entry.includes(".tmp.")) count += 1;
    }
  }
  return count;
}

function countTempFiles(): number {
  if (!fs.existsSync(blobsDir)) return 0;
  let count = 0;
  for (const prefix of fs.readdirSync(blobsDir)) {
    const prefixPath = path.join(blobsDir, prefix);
    let stat: fs.Stats;
    try { stat = fs.statSync(prefixPath); } catch { continue; }
    if (!stat.isDirectory()) continue;
    for (const entry of fs.readdirSync(prefixPath)) {
      if (entry.includes(".tmp.")) count += 1;
    }
  }
  // Also check blobsDir root for assembling files
  for (const entry of fs.readdirSync(blobsDir)) {
    const entryPath = path.join(blobsDir, entry);
    try {
      if (fs.statSync(entryPath).isFile() && entry.startsWith("_assembling.")) {
        count += 1;
      }
    } catch { /* ignore */ }
  }
  return count;
}

describe("R2 Atomic Writes", () => {
  test("put leaves no temp files behind", async () => {
    await bucket.put("file1.txt", "hello world");
    await bucket.put("file2.txt", "another value");
    expect(countTempFiles()).toBe(0);
    expect(countBlobFiles()).toBe(2);
  });

  test("content-addressed deduplication shares blobs", async () => {
    await bucket.put("file1.txt", "same content");
    await bucket.put("file2.txt", "same content");
    await bucket.put("file3.txt", "same content");

    // Three keys, but only one underlying blob
    expect(countBlobFiles()).toBe(1);

    // All three keys still resolve to the same content
    const obj1 = await bucket.get("file1.txt");
    const obj2 = await bucket.get("file2.txt");
    const obj3 = await bucket.get("file3.txt");
    expect(await obj1!.text()).toBe("same content");
    expect(await obj2!.text()).toBe("same content");
    expect(await obj3!.text()).toBe("same content");
  });

  test("put with large value stores correctly", async () => {
    const data = new Uint8Array(1024 * 1024); // 1 MB
    for (let i = 0; i < data.length; i++) data[i] = i % 256;

    const obj = await bucket.put("large.bin", data.buffer as ArrayBuffer);
    expect(obj.size).toBe(data.length);

    const body = await bucket.get("large.bin");
    const retrieved = await body!.arrayBuffer();
    expect(retrieved.byteLength).toBe(data.length);

    const retrievedView = new Uint8Array(retrieved);
    expect(retrievedView[0]).toBe(0);
    expect(retrievedView[255]).toBe(255);
    expect(retrievedView[256]).toBe(0);
  });
});

describe("R2 Garbage Collection", () => {
  test("gc returns zero when all blobs are referenced", async () => {
    await bucket.put("file1.txt", "content1");
    await bucket.put("file2.txt", "content2");

    const result = await bucket.gc();
    expect(result.blobsDeleted).toBe(0);
    expect(result.bytesReclaimed).toBe(0);
    expect(result.blobsScanned).toBe(2);
  });

  test("gc reclaims orphan blobs after delete", async () => {
    await bucket.put("file1.txt", "content1");
    await bucket.put("file2.txt", "content2");
    await bucket.put("file3.txt", "content3");

    expect(countBlobFiles()).toBe(3);

    // Delete two keys - their blobs become orphans
    await bucket.delete(["file1.txt", "file2.txt"]);

    // Without GC, blobs remain
    expect(countBlobFiles()).toBe(3);

    const result = await bucket.gc();
    expect(result.blobsDeleted).toBe(2);
    expect(result.bytesReclaimed).toBeGreaterThan(0);
    expect(result.deletedHashes).toHaveLength(2);
    expect(countBlobFiles()).toBe(1);

    // Remaining file is still readable
    const obj = await bucket.get("file3.txt");
    expect(await obj!.text()).toBe("content3");
  });

  test("gc preserves shared blobs (deduplication safety)", async () => {
    await bucket.put("file1.txt", "shared content");
    await bucket.put("file2.txt", "shared content");

    expect(countBlobFiles()).toBe(1);

    // Delete one of the two keys sharing the blob
    await bucket.delete("file1.txt");

    // GC must preserve the blob since file2 still references it
    const result = await bucket.gc();
    expect(result.blobsDeleted).toBe(0);
    expect(countBlobFiles()).toBe(1);

    // file2 must still be readable
    const obj = await bucket.get("file2.txt");
    expect(await obj!.text()).toBe("shared content");
  });

  test("gc preserves blobs referenced by in-progress multipart uploads", async () => {
    const upload = await bucket.createMultipartUpload("multipart.bin");
    await upload.uploadPart(1, "part1-data");
    await upload.uploadPart(2, "part2-data");

    // Two blobs from the in-progress upload
    expect(countBlobFiles()).toBe(2);

    // GC should not delete them
    const result = await bucket.gc();
    expect(result.blobsDeleted).toBe(0);
    expect(countBlobFiles()).toBe(2);
  });

  test("gc cleans up stale temp files older than 1 hour", async () => {
    // Create a fake stale temp file
    const prefixDir = path.join(blobsDir, "ab");
    fs.mkdirSync(prefixDir, { recursive: true });
    const staleTempPath = path.join(prefixDir, "abc123.tmp.99999.0.stale");
    fs.writeFileSync(staleTempPath, "stale temp data");

    // Backdate it to 2 hours ago
    const twoHoursAgo = Date.now() - 2 * 3600 * 1000;
    fs.utimesSync(staleTempPath, twoHoursAgo / 1000, twoHoursAgo / 1000);

    const result = await bucket.gc();
    expect(fs.existsSync(staleTempPath)).toBe(false);
    expect(result.blobsDeleted).toBe(1);
  });

  test("gc keeps recent temp files (under 1 hour)", async () => {
    const prefixDir = path.join(blobsDir, "cd");
    fs.mkdirSync(prefixDir, { recursive: true });
    const recentTempPath = path.join(prefixDir, "def456.tmp.99999.0.recent");
    fs.writeFileSync(recentTempPath, "recent temp data");

    await bucket.gc();
    expect(fs.existsSync(recentTempPath)).toBe(true);
  });

  test("gc removes empty prefix directories", async () => {
    await bucket.put("file.txt", "content");
    await bucket.delete("file.txt");
    await bucket.gc();

    // After gc, no prefix dirs should remain (all empty)
    const remaining = fs.readdirSync(blobsDir);
    expect(remaining).toHaveLength(0);
  });
});

describe("R2 Multipart Abort Cleanup", () => {
  test("abort cleans up part blobs immediately", async () => {
    const upload = await bucket.createMultipartUpload("aborted.bin");
    await upload.uploadPart(1, "part1");
    await upload.uploadPart(2, "part2");
    await upload.uploadPart(3, "part3");

    expect(countBlobFiles()).toBe(3);

    await upload.abort();

    // abort() must clean up the part blobs immediately - no gc needed
    expect(countBlobFiles()).toBe(0);
  });

  test("abort preserves blobs still referenced by other objects", async () => {
    // Pre-existing object with the same content as a part we will upload
    await bucket.put("existing.txt", "shared-bytes");
    expect(countBlobFiles()).toBe(1);

    const upload = await bucket.createMultipartUpload("aborted2.bin");
    await upload.uploadPart(1, "shared-bytes"); // same content as existing.txt
    await upload.uploadPart(2, "unique-part-content");

    // Two distinct blobs total: one shared, one unique to part 2
    expect(countBlobFiles()).toBe(2);

    await upload.abort();

    // Shared blob must remain (still referenced by existing.txt).
    // Unique blob must be deleted.
    expect(countBlobFiles()).toBe(1);

    // existing.txt is still readable
    const obj = await bucket.get("existing.txt");
    expect(await obj!.text()).toBe("shared-bytes");
  });

  test("abort preserves blobs still referenced by another in-progress upload", async () => {
    const upload1 = await bucket.createMultipartUpload("upload1.bin");
    const upload2 = await bucket.createMultipartUpload("upload2.bin");

    // Both uploads use a part with the same content
    await upload1.uploadPart(1, "shared-part-content");
    await upload2.uploadPart(1, "shared-part-content");

    // Single blob due to dedup
    expect(countBlobFiles()).toBe(1);

    await upload1.abort();

    // Blob must remain because upload2 still references it
    expect(countBlobFiles()).toBe(1);

    // upload2 must still be completable
    const part = await upload2.uploadPart(2, "second-bytes");
    const completed = await upload2.complete([
      { partNumber: 1, etag: (await (async () => {
        // The first part's etag is the sha256-truncated hash of "shared-part-content"
        const hasher = new Bun.CryptoHasher("sha256");
        hasher.update(new TextEncoder().encode("shared-part-content"));
        return hasher.digest("hex").slice(0, 32);
      })()) },
      { partNumber: 2, etag: part.etag },
    ]);
    expect(completed.size).toBe("shared-part-content".length + "second-bytes".length);
  });
});

describe("R2 Streaming Multipart", () => {
  test("multipart complete handles many parts without OOM", async () => {
    const upload = await bucket.createMultipartUpload("streamed.bin");
    const PART_COUNT = 20;
    const PART_SIZE = 64 * 1024; // 64KB per part

    const parts = [];
    let expectedSize = 0;

    for (let i = 1; i <= PART_COUNT; i++) {
      const data = new Uint8Array(PART_SIZE);
      for (let j = 0; j < PART_SIZE; j++) data[j] = (i + j) % 256;

      const part = await upload.uploadPart(i, data.buffer as ArrayBuffer);
      parts.push(part);
      expectedSize += PART_SIZE;
    }

    const obj = await upload.complete(parts);
    expect(obj.size).toBe(expectedSize);

    // Verify the assembled content matches
    const body = await bucket.get("streamed.bin");
    const retrieved = await body!.arrayBuffer();
    expect(retrieved.byteLength).toBe(expectedSize);

    // Spot-check first byte of each part
    const view = new Uint8Array(retrieved);
    for (let i = 1; i <= PART_COUNT; i++) {
      const offset = (i - 1) * PART_SIZE;
      expect(view[offset]).toBe((i + 0) % 256);
    }
  });

  test("multipart leaves no temp files after complete", async () => {
    const upload = await bucket.createMultipartUpload("clean.bin");
    const p1 = await upload.uploadPart(1, "first part data");
    const p2 = await upload.uploadPart(2, "second part data");
    await upload.complete([p1, p2]);

    expect(countTempFiles()).toBe(0);
  });

  test("multipart complete leaves no _assembling temp files", async () => {
    const upload = await bucket.createMultipartUpload("simple.bin");
    const p1 = await upload.uploadPart(1, "alpha");
    const p2 = await upload.uploadPart(2, "beta");
    const p3 = await upload.uploadPart(3, "gamma");

    await upload.complete([p1, p2, p3]);

    const body = await bucket.get("simple.bin");
    expect(await body!.text()).toBe("alphabetagamma");

    // No _assembling temp file should remain
    const rootEntries = fs.readdirSync(blobsDir);
    for (const entry of rootEntries) {
      const entryPath = path.join(blobsDir, entry);
      try {
        if (fs.statSync(entryPath).isFile()) {
          expect(entry.startsWith("_assembling.")).toBe(false);
          expect(entry.includes(".tmp.")).toBe(false);
        }
      } catch { /* ignore */ }
    }
  });

  test("multipart with deduplicated parts shares blobs", async () => {
    const upload = await bucket.createMultipartUpload("dedup.bin");
    const p1 = await upload.uploadPart(1, "same-data");
    const p2 = await upload.uploadPart(2, "same-data"); // identical content

    // Both parts share the same content-addressed blob
    expect(countBlobFiles()).toBe(1);

    const obj = await upload.complete([p1, p2]);
    expect(obj.size).toBe(18); // "same-datasame-data" = 18 chars

    const body = await bucket.get("dedup.bin");
    expect(await body!.text()).toBe("same-datasame-data");
  });
});
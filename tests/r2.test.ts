import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createR2Bucket, R2BucketImpl } from "../src/services/r2.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-r2";

let bucket: R2BucketImpl;

function arrayBufferFromString(value: string): ArrayBuffer {
  return new TextEncoder().encode(value).buffer as ArrayBuffer;
}

function streamFromString(value: string): ReadableStream {
  const bytes = new TextEncoder().encode(value);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function sha256Hex(value: string | Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(typeof value === "string" ? new TextEncoder().encode(value) : value);
  return hasher.digest("hex");
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  bucket = createR2Bucket(TEST_DIR, "test-bucket");
});

afterEach(() => {
  bucket?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("R2 Bucket", () => {
  test("put and get string", async () => {
    const obj = await bucket.put("hello.txt", "Hello, World!");
    expect(obj.key).toBe("hello.txt");
    expect(obj.size).toBe(13);
    expect(obj.etag).toBeTruthy();

    const body = await bucket.get("hello.txt");
    expect(body).not.toBeNull();
    expect(await body!.text()).toBe("Hello, World!");
  });

  test("put and get ArrayBuffer", async () => {
    const data = new TextEncoder().encode("binary content");
    await bucket.put("data.bin", data.buffer as ArrayBuffer);

    const body = await bucket.get("data.bin");
    expect(new TextDecoder().decode(await body!.arrayBuffer())).toBe("binary content");
  });

  test("put and get ArrayBufferView", async () => {
    const source = Uint8Array.from([0, 65, 66, 67, 0]);
    const view = source.subarray(1, 4);

    await bucket.put("view.bin", view);
    const body = await bucket.get("view.bin");
    expect(Array.from(new Uint8Array(await body!.arrayBuffer()))).toEqual([65, 66, 67]);
  });

  test("put and get Blob", async () => {
    const blob = new Blob([new TextEncoder().encode("blob content")], { type: "text/plain" });

    await bucket.put("blob.txt", blob, {
      httpMetadata: { contentType: "text/plain" },
    });

    const body = await bucket.get("blob.txt");
    const returnedBlob = await body!.blob();

    expect(returnedBlob.type).toContain("text/plain");
    expect(await returnedBlob.text()).toBe("blob content");
  });

  test("put and get ReadableStream", async () => {
    await bucket.put("stream.txt", streamFromString("stream body"));

    const body = await bucket.get("stream.txt");
    expect(await body!.text()).toBe("stream body");
  });

  test("put accepts null and stores an empty object", async () => {
    const obj = await bucket.put("empty.bin", null);

    expect(obj.size).toBe(0);

    const body = await bucket.get("empty.bin");
    expect(await body!.text()).toBe("");
  });

  test("get returns null for missing key", async () => {
    const body = await bucket.get("nonexistent");
    expect(body).toBeNull();
  });

  test("head returns metadata without body methods", async () => {
    await bucket.put("file.txt", "content", {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { author: "test" },
    });

    const obj = await bucket.head("file.txt");
    expect(obj).not.toBeNull();
    expect(obj!.key).toBe("file.txt");
    expect(obj!.size).toBe(7);
    expect(obj!.httpMetadata?.contentType).toBe("text/plain");
    expect(obj!.customMetadata?.author).toBe("test");
    expect("body" in (obj as any)).toBe(false);
    expect("text" in (obj as any)).toBe(false);
  });

  test("head returns null for missing key", async () => {
    const obj = await bucket.head("nonexistent");
    expect(obj).toBeNull();
  });

  test("put round-trips full httpMetadata object", async () => {
    await bucket.put("meta.txt", "content", {
      httpMetadata: {
        contentType: "text/plain",
        cacheControl: "public, max-age=60",
        contentDisposition: 'attachment; filename="meta.txt"',
        contentEncoding: "gzip",
        contentLanguage: "en",
      },
    });

    const obj = await bucket.head("meta.txt");
    expect(obj!.httpMetadata).toEqual({
      contentType: "text/plain",
      cacheControl: "public, max-age=60",
      contentDisposition: 'attachment; filename="meta.txt"',
      contentEncoding: "gzip",
      contentLanguage: "en",
    });
  });

  test("put accepts httpMetadata as Headers", async () => {
    const headers = new Headers({
      "content-type": "application/json",
      "cache-control": "max-age=30",
      "content-disposition": 'inline; filename="data.json"',
      "content-encoding": "br",
      "content-language": "fr",
    });

    await bucket.put("headers.json", '{"ok":true}', { httpMetadata: headers });

    const obj = await bucket.head("headers.json");
    expect(obj!.httpMetadata).toEqual({
      contentType: "application/json",
      cacheControl: "max-age=30",
      contentDisposition: 'inline; filename="data.json"',
      contentEncoding: "br",
      contentLanguage: "fr",
    });
  });

  test("put stores customMetadata and storageClass", async () => {
    await bucket.put("custom.txt", "value", {
      customMetadata: { owner: "platform", purpose: "test" },
      storageClass: "InfrequentAccess",
    });

    const obj = await bucket.head("custom.txt");
    expect(obj!.customMetadata).toEqual({ owner: "platform", purpose: "test" });
    expect(obj!.storageClass).toBe("InfrequentAccess");
  });

  test("get returns R2ObjectBody methods and body stream", async () => {
    const jsonText = JSON.stringify({ ok: true, count: 1 });
    await bucket.put("methods.json", jsonText, {
      httpMetadata: { contentType: "application/json" },
    });

    const textBody = await bucket.get("methods.json");
    expect(textBody!.bodyUsed).toBe(false);
    expect(await textBody!.text()).toBe(jsonText);
    expect(textBody!.bodyUsed).toBe(true);

    const bufferBody = await bucket.get("methods.json");
    expect(new TextDecoder().decode(await bufferBody!.arrayBuffer())).toBe(jsonText);

    const jsonBody = await bucket.get("methods.json");
    expect(await jsonBody!.json<{ ok: boolean; count: number }>()).toEqual({ ok: true, count: 1 });

    const blobBody = await bucket.get("methods.json");
    const blob = await blobBody!.blob();
    expect(blob.type).toContain("application/json");
    expect(await blob.text()).toBe(jsonText);

    const streamBody = await bucket.get("methods.json");
    expect(await new Response(streamBody!.body).text()).toBe(jsonText);
  });

  test("get with conditional etagMatches", async () => {
    const obj = await bucket.put("cond.txt", "v1");
    const etag = obj.etag;

    const match = await bucket.get("cond.txt", { onlyIf: { etagMatches: etag } });
    expect(match).not.toBeNull();

    const mismatch = await bucket.get("cond.txt", { onlyIf: { etagMatches: "wrong-etag" } });
    expect(mismatch).toBeNull();
  });

  test("get with conditional etagDoesNotMatch", async () => {
    const obj = await bucket.put("etag-not-match.txt", "value");

    const allowed = await bucket.get("etag-not-match.txt", {
      onlyIf: { etagDoesNotMatch: "different-etag" },
    });
    expect(allowed).not.toBeNull();

    const blocked = await bucket.get("etag-not-match.txt", {
      onlyIf: { etagDoesNotMatch: obj.etag },
    });
    expect(blocked).toBeNull();
  });

  test("get with conditional uploadedBefore and uploadedAfter", async () => {
    const obj = await bucket.put("timed.txt", "value");
    const uploadedMs = obj.uploaded.getTime();

    const beforeFuture = await bucket.get("timed.txt", {
      onlyIf: { uploadedBefore: new Date(uploadedMs + 2000) },
    });
    expect(beforeFuture).not.toBeNull();

    const beforePast = await bucket.get("timed.txt", {
      onlyIf: { uploadedBefore: new Date(uploadedMs - 2000) },
    });
    expect(beforePast).toBeNull();

    const afterPast = await bucket.get("timed.txt", {
      onlyIf: { uploadedAfter: new Date(uploadedMs - 2000) },
    });
    expect(afterPast).not.toBeNull();

    const afterFuture = await bucket.get("timed.txt", {
      onlyIf: { uploadedAfter: new Date(uploadedMs + 2000) },
    });
    expect(afterFuture).toBeNull();
  });

  test("delete single key", async () => {
    await bucket.put("to-delete.txt", "content");
    await bucket.delete("to-delete.txt");

    const obj = await bucket.head("to-delete.txt");
    expect(obj).toBeNull();
  });

  test("delete multiple keys", async () => {
    await bucket.put("a.txt", "a");
    await bucket.put("b.txt", "b");

    await bucket.delete(["a.txt", "b.txt"]);

    expect(await bucket.head("a.txt")).toBeNull();
    expect(await bucket.head("b.txt")).toBeNull();
  });

  test("delete empty array is a no-op", async () => {
    await expect(bucket.delete([])).resolves.toBeUndefined();
  });

  test("list objects", async () => {
    await bucket.put("file1.txt", "content1");
    await bucket.put("file2.txt", "content2");
    await bucket.put("dir/file3.txt", "content3");

    const result = await bucket.list();
    expect(result.objects.length).toBe(3);
    expect(result.truncated).toBe(false);
  });

  test("list with prefix", async () => {
    await bucket.put("photos/a.jpg", "a");
    await bucket.put("photos/b.jpg", "b");
    await bucket.put("docs/c.pdf", "c");

    const result = await bucket.list({ prefix: "photos/" });
    expect(result.objects.length).toBe(2);
    expect(result.objects.map((o) => o.key)).toEqual(["photos/a.jpg", "photos/b.jpg"]);
  });

  test("list with delimiter creates delimitedPrefixes", async () => {
    await bucket.put("photos/vacation/a.jpg", "a");
    await bucket.put("photos/vacation/b.jpg", "b");
    await bucket.put("photos/weekend/c.jpg", "c");
    await bucket.put("photos/root.jpg", "d");

    const result = await bucket.list({ prefix: "photos/", delimiter: "/" });
    expect(result.objects.map((o) => o.key)).toEqual(["photos/root.jpg"]);
    expect(result.delimitedPrefixes).toEqual(["photos/vacation/", "photos/weekend/"]);
  });

  test("list with startAfter", async () => {
    await bucket.put("a.txt", "a");
    await bucket.put("b.txt", "b");
    await bucket.put("c.txt", "c");

    const result = await bucket.list({ startAfter: "a.txt" });
    expect(result.objects.map((obj) => obj.key)).toEqual(["b.txt", "c.txt"]);
  });

  test("list with cursor pagination", async () => {
    for (let i = 0; i < 5; i++) {
      await bucket.put(`file${i}.txt`, `content${i}`);
    }

    const page1 = await bucket.list({ limit: 2 });
    expect(page1.objects.length).toBe(2);
    expect(page1.truncated).toBe(true);
    if (!page1.truncated) throw new Error("Expected first page to be truncated");

    const page2 = await bucket.list({ limit: 2, cursor: page1.cursor });
    expect(page2.objects.length).toBe(2);
    expect(page2.truncated).toBe(true);
    if (!page2.truncated) throw new Error("Expected second page to be truncated");

    const page3 = await bucket.list({ limit: 2, cursor: page2.cursor });
    expect(page3.objects.length).toBe(1);
    expect(page3.truncated).toBe(false);
  });

  test("list pagination can exhaustively walk large result sets", async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `item-${String(i).padStart(2, "0")}.txt`);
    for (const key of keys) {
      await bucket.put(key, key);
    }

    const seen: string[] = [];
    let cursor: string | undefined;

    do {
      const page = await bucket.list({ limit: 7, cursor });
      seen.push(...page.objects.map((obj) => obj.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);

    expect(seen).toEqual(keys);
  });

  test("content-addressed deduplication gives identical content the same etag", async () => {
    await bucket.put("copy1.txt", "same content");
    await bucket.put("copy2.txt", "same content");

    const obj1 = await bucket.head("copy1.txt");
    const obj2 = await bucket.head("copy2.txt");

    expect(obj1!.etag).toBe(obj2!.etag);
  });

  test("version is unique per put even when content is the same", async () => {
    const first = await bucket.put("versioned.txt", "same content");
    const second = await bucket.put("versioned.txt", "same content");

    expect(second.version).not.toBe(first.version);
    expect(second.etag).toBe(first.etag);
  });

  test("R2Object.httpEtag is quoted", async () => {
    const obj = await bucket.put("etag.txt", "content");
    expect(obj.httpEtag).toBe(`"${obj.etag}"`);
  });

  test("R2Object.writeHttpMetadata sets all headers", async () => {
    await bucket.put("http-meta.txt", "content", {
      httpMetadata: {
        contentType: "text/plain",
        cacheControl: "max-age=3600",
        contentDisposition: 'attachment; filename="http-meta.txt"',
        contentEncoding: "gzip",
        contentLanguage: "en",
      },
    });

    const obj = await bucket.head("http-meta.txt");
    const headers = new Headers();
    obj!.writeHttpMetadata(headers);

    expect(headers.get("content-type")).toBe("text/plain");
    expect(headers.get("cache-control")).toBe("max-age=3600");
    expect(headers.get("content-disposition")).toBe('attachment; filename="http-meta.txt"');
    expect(headers.get("content-encoding")).toBe("gzip");
    expect(headers.get("content-language")).toBe("en");
    expect(headers.get("etag")).toBe(obj!.httpEtag);
    expect(headers.get("last-modified")).toBeTruthy();
  });

  test("R2Checksums.toJSON returns sha256 checksum", async () => {
    const data = "checksum me";
    const obj = await bucket.put("checksum.txt", data);

    expect(obj.checksums.sha256).toBeInstanceOf(ArrayBuffer);
    expect(obj.checksums.toJSON()).toEqual({
      sha256: sha256Hex(data),
    });
  });

  test("multipart upload supports string, ArrayBuffer, and Blob parts", async () => {
    const upload = await bucket.createMultipartUpload("large.txt", {
      httpMetadata: { contentType: "text/plain" },
    });

    const part1 = await upload.uploadPart(1, "Hello, ");
    const part2 = await upload.uploadPart(2, arrayBufferFromString("World"));
    const part3 = await upload.uploadPart(3, new Blob(["!"], { type: "text/plain" }));

    const obj = await upload.complete([part1, part2, part3]);
    expect(obj.key).toBe("large.txt");
    expect(obj.size).toBe(13);

    const body = await bucket.get("large.txt");
    expect(await body!.text()).toBe("Hello, World!");
  });

  test("createMultipartUpload preserves metadata on completion", async () => {
    const upload = await bucket.createMultipartUpload("meta-large.txt", {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { source: "multipart" },
    });

    const part = await upload.uploadPart(1, "metadata");
    await upload.complete([part]);

    const obj = await bucket.head("meta-large.txt");
    expect(obj!.httpMetadata?.contentType).toBe("text/plain");
    expect(obj!.customMetadata).toEqual({ source: "multipart" });
  });

  test("multipart abort cleans up uploaded parts and upload metadata", async () => {
    const upload = await bucket.createMultipartUpload("aborted.txt");
    await upload.uploadPart(1, "data");
    await upload.abort();

    const internalDb = (bucket as any).db;
    const uploadCount = (internalDb.query(
      "SELECT COUNT(*) as count FROM multipart_uploads WHERE upload_id = ?",
    ).get(upload.uploadId) as { count: number }).count;
    const partCount = (internalDb.query(
      "SELECT COUNT(*) as count FROM multipart_parts WHERE upload_id = ?",
    ).get(upload.uploadId) as { count: number }).count;

    expect(uploadCount).toBe(0);
    expect(partCount).toBe(0);
    expect(await bucket.head("aborted.txt")).toBeNull();
  });

  test("resumeMultipartUpload can continue and complete an upload", async () => {
    const upload = await bucket.createMultipartUpload("resumed.txt", {
      customMetadata: { resumed: "true" },
    });

    const part1 = await upload.uploadPart(1, "Hello");
    const resumed = bucket.resumeMultipartUpload("resumed.txt", upload.uploadId);
    const part2 = await resumed.uploadPart(2, " again");

    await resumed.complete([part1, part2]);

    const obj = await bucket.head("resumed.txt");
    expect(obj!.customMetadata).toEqual({ resumed: "true" });

    const body = await bucket.get("resumed.txt");
    expect(await body!.text()).toBe("Hello again");
  });

  test("multipart complete validates wrong etags", async () => {
    const upload = await bucket.createMultipartUpload("strict-wrong-etag.txt");
    const part1 = await upload.uploadPart(1, "part1");
    const part2 = await upload.uploadPart(2, "part2");

    await expect(
      upload.complete([
        { partNumber: part1.partNumber, etag: "wrong" },
        part2,
      ]),
    ).rejects.toThrow();
  });

  test("multipart complete rejects missing parts", async () => {
    const upload = await bucket.createMultipartUpload("strict-missing.txt");
    const part1 = await upload.uploadPart(1, "part1");
    await upload.uploadPart(2, "part2");

    await expect(upload.complete([part1])).rejects.toThrow();
  });

  test("multipart complete rejects extra parts", async () => {
    const upload = await bucket.createMultipartUpload("strict-extra.txt");
    const part1 = await upload.uploadPart(1, "part1");

    await expect(
      upload.complete([
        part1,
        { partNumber: 99, etag: part1.etag },
      ]),
    ).rejects.toThrow();
  });
});
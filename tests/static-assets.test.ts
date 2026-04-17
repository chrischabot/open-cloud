import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createStaticAssetServer, StaticAssetServer } from "../src/services/static-assets.ts";
import * as fs from "fs";
import * as path from "path";

const TEST_DIR = "/tmp/platform-test-static";
const ASSETS_DIR = path.join(TEST_DIR, "assets");
const SOURCE_DIR = path.join(TEST_DIR, "source");

let server: StaticAssetServer;

function writeAsset(relPath: string, content: string | Uint8Array): void {
  const filePath = path.join(ASSETS_DIR, relPath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.mkdirSync(SOURCE_DIR, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Static Asset Server", () => {
  test("serves HTML file with correct Content-Type", async () => {
    writeAsset("index.html", "<h1>Hello</h1>");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/index.html"));
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(res!.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await res!.text()).toBe("<h1>Hello</h1>");
  });

  test("serves CSS file", async () => {
    writeAsset("style.css", "body { color: red; }");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/style.css"));
    expect(res).not.toBeNull();
    expect(res!.headers.get("content-type")).toBe("text/css; charset=utf-8");
  });

  test("serves JS file", async () => {
    writeAsset("app.js", "console.log('hi')");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/app.js"));
    expect(res).not.toBeNull();
    expect(res!.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
  });

  test("serves JSON file", async () => {
    writeAsset("data.json", '{"ok":true}');
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/data.json"));
    expect(res).not.toBeNull();
    expect(res!.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res!.text()).toBe('{"ok":true}');
  });

  test("serves SVG file", async () => {
    writeAsset("image.svg", '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/image.svg"));
    expect(res).not.toBeNull();
    expect(res!.headers.get("content-type")).toBe("image/svg+xml");
  });

  test("serves PNG file", async () => {
    writeAsset("image.png", Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]));
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/image.png"));
    expect(res).not.toBeNull();
    expect(res!.headers.get("content-type")).toBe("image/png");
  });

  test("returns null for missing files (forward to Worker)", async () => {
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/nonexistent.html"));
    expect(res).toBeNull();
  });

  test("serves .html extension fallback", async () => {
    writeAsset("about.html", "<h1>About</h1>");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/about"));
    expect(res).not.toBeNull();
    expect(await res!.text()).toBe("<h1>About</h1>");
  });

  test("serves directory index.html", async () => {
    writeAsset(path.join("about", "index.html"), "<h1>About</h1>");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/about"));
    expect(res).not.toBeNull();
    expect(await res!.text()).toBe("<h1>About</h1>");
  });

  test("serves nested directory index.html", async () => {
    writeAsset(path.join("docs", "guide", "index.html"), "<h1>Guide</h1>");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/docs/guide"));
    expect(res).not.toBeNull();
    expect(await res!.text()).toBe("<h1>Guide</h1>");
  });

  test("sets ETag header", async () => {
    writeAsset("file.txt", "content");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/file.txt"));
    expect(res).not.toBeNull();
    expect(res!.headers.get("etag")).toBeTruthy();
  });

  test("returns 304 for matching If-None-Match", async () => {
    writeAsset("file.txt", "content");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res1 = await server.serve(new Request("http://localhost/file.txt"));
    const etag = res1!.headers.get("etag")!;

    const res2 = await server.serve(new Request("http://localhost/file.txt", {
      headers: { "if-none-match": etag },
    }));

    expect(res2).not.toBeNull();
    expect(res2!.status).toBe(304);
  });

  test("sets immutable Cache-Control for hashed filenames", async () => {
    writeAsset("main.abc12345.js", "code");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/main.abc12345.js"));
    expect(res!.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  test("sets must-revalidate Cache-Control for non-hashed files", async () => {
    writeAsset("index.html", "<h1>Hello</h1>");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/index.html"));
    expect(res!.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  });

  test("sets Last-Modified header", async () => {
    writeAsset("file.txt", "content");
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/file.txt"));
    const lastModified = res!.headers.get("last-modified");

    expect(lastModified).toBeTruthy();
    expect(new Date(lastModified!).toString()).not.toBe("Invalid Date");
  });

  test("sets Content-Length header", async () => {
    const content = "hello length";
    writeAsset("length.txt", content);
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/length.txt"));
    expect(res!.headers.get("content-length")).toBe(String(new TextEncoder().encode(content).byteLength));
  });

  test("serves gzip precompressed assets when Accept-Encoding includes gzip", async () => {
    const css = "body { margin: 0; padding: 0; }";
    writeAsset("style.css", css);
    const gzipped = Bun.gzipSync(new TextEncoder().encode(css));
    writeAsset("style.css.gz", gzipped);

    server = createStaticAssetServer({ assetsDir: ASSETS_DIR, enableGzip: true });

    const res = await server.serve(new Request("http://localhost/style.css", {
      headers: { "accept-encoding": "br, gzip" },
    }));

    expect(res).not.toBeNull();
    expect(res!.headers.get("content-encoding")).toBe("gzip");
    expect(res!.headers.get("vary")).toBe("Accept-Encoding");
    expect(res!.headers.get("content-length")).toBe(String(gzipped.byteLength));

    const body = new Uint8Array(await res!.arrayBuffer());
    const uncompressed = Bun.gunzipSync(body);
    expect(new TextDecoder().decode(uncompressed)).toBe(css);
  });

  test("blocks directory traversal", async () => {
    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res1 = await server.serve(new Request("http://localhost/../../../etc/passwd"));
    expect(res1).toBeNull();

    let nullByteStatus: number | null = null;
    try {
      const res = await server.serve(new Request("http://localhost/file%00.txt"));
      nullByteStatus = res?.status ?? null;
    } catch {
      nullByteStatus = 400;
    }
    expect(nullByteStatus === null || nullByteStatus >= 400).toBe(true);
  });

  test("does not serve files outside assets directory via path resolution", async () => {
    const outsideFile = path.join(TEST_DIR, "secret.txt");
    fs.writeFileSync(outsideFile, "secret data");

    server = createStaticAssetServer({ assetsDir: ASSETS_DIR });

    const res = await server.serve(new Request("http://localhost/secret.txt"));
    expect(res).toBeNull();
  });

  test("deploy copies files and builds manifest", async () => {
    fs.writeFileSync(path.join(SOURCE_DIR, "index.html"), "<h1>Deployed</h1>");
    fs.writeFileSync(path.join(SOURCE_DIR, "app.js"), "console.log('deployed')");

    const deployDir = path.join(TEST_DIR, "deployed");
    server = createStaticAssetServer({ assetsDir: deployDir });
    const result = await server.deploy(SOURCE_DIR);

    expect(result.fileCount).toBe(2);

    const res = await server.serve(new Request("http://localhost/index.html"));
    expect(res).not.toBeNull();
    expect(await res!.text()).toBe("<h1>Deployed</h1>");
  });

  test("deploy with pre-compression creates .gz files", async () => {
    fs.writeFileSync(path.join(SOURCE_DIR, "style.css"), "body { margin: 0; padding: 0; }");

    const deployDir = path.join(TEST_DIR, "deployed-gz");
    server = createStaticAssetServer({ assetsDir: deployDir });
    const result = await server.deploy(SOURCE_DIR, { preCompress: true });

    expect(result.fileCount).toBe(1);
    expect(fs.existsSync(path.join(deployDir, "style.css.gz"))).toBe(true);
  });

  test("deploy with pre-compression serves gzip responses", async () => {
    const content = "body { color: blue; }";
    fs.writeFileSync(path.join(SOURCE_DIR, "style.css"), content);

    const deployDir = path.join(TEST_DIR, "deployed-gzip-serve");
    server = createStaticAssetServer({ assetsDir: deployDir });
    await server.deploy(SOURCE_DIR, { preCompress: true });

    const res = await server.serve(new Request("http://localhost/style.css", {
      headers: { "accept-encoding": "gzip" },
    }));

    expect(res).not.toBeNull();
    expect(res!.headers.get("content-encoding")).toBe("gzip");

    const body = new Uint8Array(await res!.arrayBuffer());
    const uncompressed = Bun.gunzipSync(body);
    expect(new TextDecoder().decode(uncompressed)).toBe(content);
  });
});
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createStaticAssetServer, type StaticAssetServer } from "../../src/services/static-assets.ts";

const GROUP = "StaticAssets";

interface StaticCtx {
  server: StaticAssetServer;
  dir: string;
  assetsDir: string;
  etag: string;
}

async function setupStatic(): Promise<StaticCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-static-"));
  const assetsDir = path.join(dir, "assets");
  fs.mkdirSync(assetsDir, { recursive: true });

  // Create various assets
  fs.writeFileSync(path.join(assetsDir, "index.html"), "<h1>Hello</h1><p>" + "x".repeat(1000) + "</p>");
  fs.writeFileSync(path.join(assetsDir, "app.js"), "console.log('app');\n" + "// pad\n".repeat(500));
  fs.writeFileSync(path.join(assetsDir, "style.css"), "body { color: red; }\n" + "/* pad */\n".repeat(500));

  // Hashed filename for immutable caching
  fs.writeFileSync(path.join(assetsDir, "main.abc12345.js"), "module.exports = {};\n" + "// pad\n".repeat(500));

  // Pre-compressed
  const cssContent = "body { color: blue; padding: 10px; }\n" + "/* longer comment to compress */\n".repeat(200);
  fs.writeFileSync(path.join(assetsDir, "compressed.css"), cssContent);
  const compressed = Bun.gzipSync(new TextEncoder().encode(cssContent));
  fs.writeFileSync(path.join(assetsDir, "compressed.css.gz"), compressed);

  const server = createStaticAssetServer({ assetsDir, enableGzip: true });

  // Get ETag for the 304 test
  const res = await server.serve(new Request("http://x/index.html"));
  const etag = res?.headers.get("etag") ?? "";

  return { server, dir, assetsDir, etag };
}

async function teardownStatic(ctx: unknown): Promise<void> {
  const { dir } = ctx as StaticCtx;
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runStaticAssetBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  results.push(await bench({
    group: GROUP,
    name: "serve",
    tag: "html",
    setup: setupStatic,
    teardown: teardownStatic,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as StaticCtx;
      const res = await c.server.serve(new Request("http://x/index.html"));
      if (res) await res.arrayBuffer();
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "serve",
    tag: "js",
    setup: setupStatic,
    teardown: teardownStatic,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as StaticCtx;
      const res = await c.server.serve(new Request("http://x/app.js"));
      if (res) await res.arrayBuffer();
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "serve",
    tag: "304 If-None-Match",
    setup: setupStatic,
    teardown: teardownStatic,
    iterations: 10000,
    fn: async (ctx) => {
      const c = ctx as StaticCtx;
      const res = await c.server.serve(
        new Request("http://x/index.html", {
          headers: { "if-none-match": c.etag },
        }),
      );
      if (res) await res.arrayBuffer();
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "serve",
    tag: "gzipped",
    setup: setupStatic,
    teardown: teardownStatic,
    iterations: 5000,
    fn: async (ctx) => {
      const c = ctx as StaticCtx;
      const res = await c.server.serve(
        new Request("http://x/compressed.css", {
          headers: { "accept-encoding": "gzip" },
        }),
      );
      if (res) await res.arrayBuffer();
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "serve",
    tag: "404 miss",
    setup: setupStatic,
    teardown: teardownStatic,
    iterations: 10000,
    fn: async (ctx, i) => {
      const c = ctx as StaticCtx;
      await c.server.serve(new Request(`http://x/missing-${i}.html`));
    },
  }));

  return results;
}
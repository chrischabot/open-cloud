import * as fs from "fs";
import * as path from "path";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".wasm": "application/wasm",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
};

const COMPRESSIBLE_EXTENSIONS = new Set([
  ".html", ".htm", ".css", ".js", ".mjs", ".json", ".xml", ".svg",
  ".txt", ".md", ".csv", ".map", ".wasm",
]);

interface AssetManifest {
  [filepath: string]: string;
}

export interface StaticAssetsConfig {
  assetsDir: string;
  enableGzip?: boolean;
  immutableCacheControl?: string;
  mutableCacheControl?: string;
}

export class StaticAssetServer {
  private resolvedAssetsDir: string;
  private manifest: AssetManifest = {};
  private enableGzip: boolean;
  private immutableCacheControl: string;
  private mutableCacheControl: string;

  constructor(config: StaticAssetsConfig) {
    this.resolvedAssetsDir = this.resolveAssetsRoot(config.assetsDir);
    this.enableGzip = config.enableGzip ?? true;
    this.immutableCacheControl = config.immutableCacheControl ?? "public, max-age=31536000, immutable";
    this.mutableCacheControl = config.mutableCacheControl ?? "public, max-age=0, must-revalidate";

    if (fs.existsSync(this.resolvedAssetsDir)) {
      this.loadManifest();
    }
  }

  async serve(request: Request): Promise<Response | null> {
    const url = new URL(request.url);

    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (pathname.includes("\0")) {
      return new Response("Bad Request", { status: 400 });
    }

    if (pathname.startsWith("/")) {
      pathname = pathname.slice(1);
    }

    const candidate = path.resolve(this.resolvedAssetsDir, pathname);

    if (!this.isWithinAssetsDir(candidate)) {
      return new Response("Bad Request", { status: 400 });
    }

    const filePath = this.resolveFilePath(candidate);
    if (!filePath) {
      return null;
    }

    const resolvedFile = this.realpathOrNull(filePath);
    if (!resolvedFile) {
      return null;
    }

    if (!this.isWithinAssetsDir(resolvedFile)) {
      return new Response("Bad Request", { status: 400 });
    }

    const resolvedRelative = path.relative(this.resolvedAssetsDir, resolvedFile);
    const etag = this.manifest[resolvedRelative];
    const ifNoneMatch = request.headers.get("if-none-match");

    if (etag && ifNoneMatch && (ifNoneMatch === `"${etag}"` || ifNoneMatch === etag)) {
      return new Response(null, { status: 304 });
    }

    const ext = path.extname(resolvedFile).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";

    const headers = new Headers();
    headers.set("content-type", contentType);

    if (etag) {
      headers.set("etag", `"${etag}"`);
    }

    const isHashed = this.isHashedFilename(resolvedRelative);
    headers.set("cache-control", isHashed ? this.immutableCacheControl : this.mutableCacheControl);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedFile);
    } catch {
      return null;
    }

    headers.set("last-modified", new Date(stat.mtimeMs).toUTCString());

    const acceptEncoding = request.headers.get("accept-encoding") ?? "";

    if (this.enableGzip && acceptEncoding.includes("gzip") && COMPRESSIBLE_EXTENSIONS.has(ext)) {
      const gzPath = resolvedFile + ".gz";
      if (fs.existsSync(gzPath)) {
        const resolvedGz = this.realpathOrNull(gzPath);

        if (resolvedGz && this.isWithinAssetsDir(resolvedGz)) {
          headers.set("content-encoding", "gzip");
          headers.set("vary", "Accept-Encoding");

          const gzFile = Bun.file(resolvedGz);
          headers.set("content-length", String(gzFile.size));

          return new Response(gzFile.stream(), { status: 200, headers });
        }
      }
    }

    const file = Bun.file(resolvedFile);
    headers.set("content-length", String(file.size));

    return new Response(file.stream(), { status: 200, headers });
  }

  async deploy(sourceDir: string, options?: { preCompress?: boolean }): Promise<{ fileCount: number }> {
    fs.mkdirSync(this.resolvedAssetsDir, { recursive: true });

    let fileCount = 0;

    const walkDir = (dir: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      for (const entry of entries) {
        const srcPath = path.join(dir, entry.name);
        const relPath = path.relative(sourceDir, srcPath);
        const dstPath = path.join(this.resolvedAssetsDir, relPath);

        if (entry.isDirectory()) {
          fs.mkdirSync(dstPath, { recursive: true });
          walkDir(srcPath);
        } else if (entry.isFile()) {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(srcPath, dstPath);
          fileCount += 1;

          const ext = path.extname(entry.name).toLowerCase();
          if (options?.preCompress && COMPRESSIBLE_EXTENSIONS.has(ext)) {
            const content = fs.readFileSync(srcPath);
            const compressed = Bun.gzipSync(new Uint8Array(content));
            fs.writeFileSync(dstPath + ".gz", compressed);
          }
        }
      }
    };

    walkDir(sourceDir);

    this.resolvedAssetsDir = this.resolveAssetsRoot(this.resolvedAssetsDir);
    this.buildManifest();

    return { fileCount };
  }

  private resolveFilePath(candidate: string): string | null {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }

    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      const indexPath = path.join(candidate, "index.html");
      if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
        return indexPath;
      }
    }

    const htmlPath = candidate + ".html";
    if (fs.existsSync(htmlPath) && fs.statSync(htmlPath).isFile()) {
      return htmlPath;
    }

    return null;
  }

  private buildManifest(): void {
    this.manifest = {};

    if (!fs.existsSync(this.resolvedAssetsDir)) {
      return;
    }

    const walkDir = (dir: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          walkDir(fullPath);
        } else if (entry.isFile() && !entry.name.endsWith(".gz")) {
          const relPath = path.relative(this.resolvedAssetsDir, fullPath);
          const content = fs.readFileSync(fullPath);
          const hasher = new Bun.CryptoHasher("sha256");
          hasher.update(new Uint8Array(content));
          this.manifest[relPath] = hasher.digest("hex").slice(0, 16);
        }
      }
    };

    walkDir(this.resolvedAssetsDir);
  }

  private loadManifest(): void {
    const manifestPath = path.join(this.resolvedAssetsDir, "_manifest.json");

    if (fs.existsSync(manifestPath)) {
      try {
        this.manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
        return;
      } catch {
        // Fall through to rebuilding the manifest from disk
      }
    }

    this.buildManifest();
  }

  private isHashedFilename(filename: string): boolean {
    const base = path.basename(filename);
    return /\.[a-f0-9]{8,}\.\w+$/i.test(base);
  }

  private resolveAssetsRoot(assetsDir: string): string {
    const resolved = path.resolve(assetsDir);

    if (!fs.existsSync(resolved)) {
      return resolved;
    }

    return fs.realpathSync.native(resolved);
  }

  private realpathOrNull(filePath: string): string | null {
    try {
      return fs.realpathSync.native(filePath);
    } catch {
      return null;
    }
  }

  private isWithinAssetsDir(targetPath: string): boolean {
    const relative = path.relative(this.resolvedAssetsDir, targetPath);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  }
}

export function createStaticAssetServer(config: StaticAssetsConfig): StaticAssetServer {
  return new StaticAssetServer(config);
}
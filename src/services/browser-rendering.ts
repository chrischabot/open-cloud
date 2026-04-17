/**
 * Browser Rendering Service
 *
 * Provides headless Chrome browser automation matching Cloudflare's
 * Browser Rendering Quick Actions API:
 * - /screenshot — Capture page screenshots
 * - /pdf — Generate PDF documents
 * - /content — Get rendered HTML after JS execution
 * - /scrape — Extract data via CSS selectors
 * - /markdown — Extract page text content
 *
 * Requires Chrome/Chromium to be installed on the system.
 * Uses puppeteer-core for browser automation via CDP.
 */

export interface BrowserRenderingConfig {
  chromePath?: string;
  maxBrowsers: number;
  pageTimeoutMs: number;
}

export interface ScreenshotOptions {
  url: string;
  viewport?: { width: number; height: number };
  fullPage?: boolean;
  type?: "png" | "jpeg" | "webp";
  quality?: number;
}

export interface PDFOptions {
  url: string;
  format?: string;
  printBackground?: boolean;
  landscape?: boolean;
}

export interface ScrapeOptions {
  url: string;
  selectors: Record<string, string>;
}

/**
 * BrowserBinding provides the Worker-facing API for browser automation.
 * If Chrome/puppeteer are not available, methods throw descriptive errors.
 */
export class BrowserBinding {
  private serviceUrl: string;

  constructor(serviceUrl: string = "http://localhost:8787") {
    this.serviceUrl = serviceUrl;
  }

  async screenshot(url: string, options?: Partial<ScreenshotOptions>): Promise<ArrayBuffer> {
    const res = await fetch(`${this.serviceUrl}/screenshot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, ...options }),
    });
    if (!res.ok) throw new Error(`Screenshot failed: ${res.status} ${await res.text()}`);
    return res.arrayBuffer();
  }

  async pdf(url: string, options?: Partial<PDFOptions>): Promise<ArrayBuffer> {
    const res = await fetch(`${this.serviceUrl}/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, ...options }),
    });
    if (!res.ok) throw new Error(`PDF generation failed: ${res.status} ${await res.text()}`);
    return res.arrayBuffer();
  }

  async content(url: string): Promise<string> {
    const res = await fetch(`${this.serviceUrl}/content`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) throw new Error(`Content fetch failed: ${res.status} ${await res.text()}`);
    return res.text();
  }

  async scrape(url: string, selectors: Record<string, string>): Promise<Record<string, string[]>> {
    const res = await fetch(`${this.serviceUrl}/scrape`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, selectors }),
    });
    if (!res.ok) throw new Error(`Scrape failed: ${res.status} ${await res.text()}`);
    return res.json() as Promise<Record<string, string[]>>;
  }

  async markdown(url: string): Promise<string> {
    const res = await fetch(`${this.serviceUrl}/markdown`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) throw new Error(`Markdown extraction failed: ${res.status} ${await res.text()}`);
    return res.text();
  }
}

/**
 * BrowserRenderingServer provides the HTTP Quick Actions endpoints.
 * It manages a pool of Chrome browser instances for concurrent requests.
 *
 * This server requires puppeteer-core and Chrome/Chromium to be installed.
 * If not available, it serves error responses explaining the requirement.
 */
export class BrowserRenderingServer {
  private config: BrowserRenderingConfig;
  private puppeteer: any = null;
  private browserPool: any[] = [];
  private available: any[] = [];
  private chromePath: string | null = null;

  constructor(config: BrowserRenderingConfig) {
    this.config = config;
    this.chromePath = config.chromePath ?? this.findChrome();
    this.tryLoadPuppeteer();
  }

  private findChrome(): string | null {
    const paths = [
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/snap/bin/chromium",
      "/usr/bin/google-chrome-stable",
    ];
    for (const p of paths) {
      try {
        if (require("fs").existsSync(p)) return p;
      } catch {
        continue;
      }
    }
    return null;
  }

  private tryLoadPuppeteer(): void {
    try {
      this.puppeteer = require("puppeteer-core");
    } catch {
      // puppeteer-core not installed — service will return error responses
      this.puppeteer = null;
    }
  }

  private async acquireBrowser(): Promise<any> {
    if (!this.puppeteer || !this.chromePath) {
      throw new Error(
        "Browser Rendering requires Chrome/Chromium and puppeteer-core. " +
        "Install with: sudo dnf install chromium && bun add puppeteer-core"
      );
    }

    if (this.available.length > 0) {
      return this.available.pop();
    }

    if (this.browserPool.length < this.config.maxBrowsers) {
      const browser = await this.puppeteer.launch({
        executablePath: this.chromePath,
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
        ],
      });
      this.browserPool.push(browser);
      return browser;
    }

    // Wait for an available browser
    return new Promise((resolve) => {
      const check = setInterval(() => {
        if (this.available.length > 0) {
          clearInterval(check);
          resolve(this.available.pop());
        }
      }, 50);
    });
  }

  private releaseBrowser(browser: any): void {
    this.available.push(browser);
  }

  /** Handle an incoming Quick Action request */
  async handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.split("/").pop();

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json() as Record<string, unknown>;
    } catch {
      return new Response("Invalid JSON body", { status: 400 });
    }

    if (!body.url || typeof body.url !== "string") {
      return new Response("Missing required field: url", { status: 400 });
    }

    const targetUrl = body.url as string;
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return Response.json({ error: "Only http and https URLs are allowed" }, { status: 400 });
      }
    } catch {
      return Response.json({ error: "Invalid URL" }, { status: 400 });
    }

    let browser: any;
    try {
      browser = await this.acquireBrowser();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json({ error: msg }, { status: 503 });
    }

    let page: any = null;
    try {
      page = await browser.newPage();
      const timeout = this.config.pageTimeoutMs;

      if (body.viewport) {
        const vp = body.viewport as { width: number; height: number };
        await page.setViewport(vp);
      }

      await page.goto(targetUrl, { waitUntil: "networkidle0", timeout });

      switch (action) {
        case "screenshot": {
          const type = (body.type as string) ?? "png";
          const screenshot = await page.screenshot({
            fullPage: body.fullPage ?? false,
            type,
            quality: type === "png" ? undefined : (body.quality ?? 80),
          });
          return new Response(screenshot, {
            headers: { "content-type": `image/${type}` },
          });
        }
        case "pdf": {
          const pdf = await page.pdf({
            format: (body.format as string) ?? "A4",
            printBackground: body.printBackground ?? true,
            landscape: body.landscape ?? false,
          });
          return new Response(pdf, {
            headers: { "content-type": "application/pdf" },
          });
        }
        case "content": {
          const content = await page.content();
          return new Response(content, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        case "scrape": {
          const selectors = body.selectors as Record<string, string>;
          if (!selectors) {
            return Response.json({ error: "Missing selectors" }, { status: 400 });
          }
          const data: Record<string, string[]> = {};
          for (const [name, selector] of Object.entries(selectors)) {
            data[name] = await page.$$eval(
              selector,
              (els: Element[]) => els.map((el) => el.textContent?.trim() ?? ""),
            );
          }
          return Response.json(data);
        }
        case "markdown": {
          const text = await page.evaluate(() => document.body.innerText);
          return new Response(text, {
            headers: { "content-type": "text/markdown; charset=utf-8" },
          });
        }
        default:
          return new Response(`Unknown action: ${action}`, { status: 404 });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json({ error: msg }, { status: 500 });
    } finally {
      if (page) {
        try { await page.close(); } catch { /* ignore close errors */ }
      }
      this.releaseBrowser(browser);
    }
  }

  async shutdown(): Promise<void> {
    for (const browser of this.browserPool) {
      try { await browser.close(); } catch { /* ignore */ }
    }
    this.browserPool = [];
    this.available = [];
  }
}

export function createBrowserBinding(serviceUrl?: string): BrowserBinding {
  return new BrowserBinding(serviceUrl);
}

export function createBrowserRenderingServer(config: BrowserRenderingConfig): BrowserRenderingServer {
  return new BrowserRenderingServer(config);
}
# Browser Rendering

Headless Chrome driver via `puppeteer-core`, exposing the Cloudflare Browser Rendering Quick Actions (`/screenshot`, `/pdf`, `/content`, `/scrape`, `/snapshot`).

## What it is

Cloudflare Browser Rendering lets workers drive a real Chrome instance for screenshots, PDFs, HTML scraping, and full page scripting. `open-cloud` ships a local equivalent: the platform spawns/manages Chrome (or connects to your existing Chromium), and the `browser` binding calls Chrome via Puppeteer.

- Chrome/Chromium required on the host
- `puppeteer-core` as a peer dependency (`bun add puppeteer-core`)
- Page timeout: 30 s default
- Pool of concurrent browsers (default 4)

## How to use

Enable the service:

```typescript
new PlatformServer({
  services: {
    browserRendering: {
      routePrefix: "/__browser",
      executablePath: "/usr/bin/chromium",
      maxBrowsers: 4,
      pageTimeoutMs: 30_000,
    },
  },
});
```

Bind it:

```typescript
bindings: {
  BROWSER: { type: "browser", name: "BROWSER", resourceId: "default" },
}
```

Use it:

```typescript
const png = await env.BROWSER.screenshot({
  url: "https://example.com",
  viewport: { width: 1280, height: 720 },
  fullPage: true,
});

const pdf = await env.BROWSER.pdf({ url: "https://example.com", format: "A4" });

const html = await env.BROWSER.content({ url: "https://example.com" });

const data = await env.BROWSER.scrape({
  url: "https://example.com",
  elements: [{ selector: "h1" }, { selector: "p.lead" }],
});
```

## API

```typescript
interface BrowserBinding {
  screenshot(req: ScreenshotRequest): Promise<ArrayBuffer>;
  pdf(req: PdfRequest): Promise<ArrayBuffer>;
  content(req: ContentRequest): Promise<string>;
  scrape(req: ScrapeRequest): Promise<ScrapeResult>;
  snapshot(req: SnapshotRequest): Promise<SnapshotResult>;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/browser-rendering/
- **REST Quick Actions** — https://developers.cloudflare.com/browser-rendering/rest-api/
- **`@cloudflare/puppeteer`** — https://www.npmjs.com/package/@cloudflare/puppeteer (for advanced scripting; not required here)

## Our docs

- **Browser pool** — up to `maxBrowsers` concurrent Chromium processes. Each request claims one from the pool; pool contention blocks until a slot frees.
- **Page timeout** — navigation and default protocol timeout. Slow pages hard-fail at `pageTimeoutMs`.
- **Headers / cookies** — pass `headers`, `cookies` on each request. Requests to the same URL from the same worker do NOT share session state.
- **Scrape DSL** — `elements: [{ selector, attributes? }]` returns `{ results: [{ selector, results: [{ text, attributes }] }] }` matching Cloudflare's shape.

### Implementation file map

| File | Role |
|------|------|
| `src/services/browser-rendering.ts` | Browser pool, Puppeteer bindings, action handlers |
| `src/services/browser-rendering/` | Effect v4 wrapper |

### Performance notes

- First screenshot (cold browser launch): ~800 ms
- Warm screenshot: ~150 ms per page
- Warm PDF: ~200 ms per page
- Memory: ~150 MB per warm Chromium instance

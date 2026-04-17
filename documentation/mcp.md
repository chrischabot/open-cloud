# MCP

Model Context Protocol server — register tools and resources, expose them over Streamable HTTP.

## What it is

MCP (Model Context Protocol) is the protocol AI agents like Claude use to call tools and read resources. Cloudflare's Managed MCP lets you publish an MCP server behind a worker. `open-cloud` ships a self-contained MCP server you register tools with; it handles JSON-RPC framing, OAuth (via the [OAuth service](oauth.md)), and the Streamable HTTP transport.

- Route prefix `/__mcp` by default
- Supports `tools/list`, `tools/call`, `resources/list`, `resources/read`
- OAuth-protected optional

## How to use

Enable:

```typescript
new PlatformServer({
  services: {
    mcp: { routePrefix: "/__mcp", requireOAuth: false },
    oauth: { /* optional */ },
  },
});
```

Register tools and resources:

```typescript
import { createMcpServer } from "open-cloud";

const mcp = createMcpServer();
mcp.tool("echo", {
  description: "Echoes input",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
}, async ({ text }) => ({ content: [{ type: "text", text }] }));

mcp.resource("config://flags", {
  description: "Feature flags",
  mimeType: "application/json",
}, async () => JSON.stringify({ newUi: true }));
```

Point Claude Desktop / an MCP client at `http://localhost:8080/__mcp`.

## API

```typescript
interface McpServer {
  tool(name: string, spec: ToolSpec, handler: (input: unknown) => Promise<ToolResult>): void;
  resource(uri: string, spec: ResourceSpec, handler: () => Promise<string | Uint8Array>): void;
}
```

## Official Cloudflare and MCP docs

- **MCP spec** — https://modelcontextprotocol.io/
- **Cloudflare MCP docs** — https://developers.cloudflare.com/agents/guides/remote-mcp-server/

## Our docs

- **Transport** — Streamable HTTP (POST with SSE response). No stdio transport; that's local-only.
- **OAuth** — if `requireOAuth: true`, every request must carry a Bearer token issued by the OAuth service (see [oauth.md](oauth.md)).
- **Error shape** — JSON-RPC `error` object with `code` / `message` / `data`.

### Implementation file map

| File | Role |
|------|------|
| `src/services/mcp.ts` | `McpServer`, JSON-RPC routing, Streamable HTTP handler |
| `src/services/mcp/` | Effect v4 wrapper |
| `tests/mcp.test.ts` | Coverage |

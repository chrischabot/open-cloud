import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";

export interface McpServerConfig {
  name: string;
  version: string;
  port: number;
  oauthEnabled: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (params: Record<string, unknown>) => Promise<McpToolResult>;
}

export interface McpToolResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
}

export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  handler: () => Promise<McpToolResult>;
}

interface McpMessage {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

// ============================================================================
// MCP Server
// ============================================================================

export class McpServer {
  private tools = new Map<string, McpTool>();
  private resources = new Map<string, McpResource>();
  private config: McpServerConfig;

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  registerTool(tool: McpTool): void {
    this.tools.set(tool.name, tool);
  }

  registerResource(resource: McpResource): void {
    this.resources.set(resource.uri, resource);
  }

  async handleRequest(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return new Response("SSE not yet implemented", { status: 501 });
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    const message = await request.json() as McpMessage;

    switch (message.method) {
      case "initialize":
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
            },
            serverInfo: {
              name: this.config.name,
              version: this.config.version,
            },
          },
        });

      case "tools/list":
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: Array.from(this.tools.values()).map(t => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          },
        });

      case "tools/call": {
        const toolName = message.params?.name as string;
        const tool = this.tools.get(toolName);
        if (!tool) {
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: `Tool not found: ${toolName}` },
          });
        }

        try {
          const result = await tool.handler(message.params?.arguments as Record<string, unknown> ?? {});
          return Response.json({ jsonrpc: "2.0", id: message.id, result });
        } catch (err) {
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
              isError: true,
            },
          });
        }
      }

      case "resources/list":
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            resources: Array.from(this.resources.values()).map(r => ({
              uri: r.uri,
              name: r.name,
              description: r.description,
              mimeType: r.mimeType ?? "application/json",
            })),
          },
        });

      case "resources/read": {
        const uri = message.params?.uri as string;
        const resource = this.resources.get(uri);
        if (!resource) {
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: `Resource not found: ${uri}` },
          });
        }

        try {
          const result = await resource.handler();
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: { contents: result.content },
          });
        } catch (err) {
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      case "notifications/initialized":
        return new Response(null, { status: 204 });

      default:
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Unknown method: ${message.method}` },
        });
    }
  }

  getTools(): McpTool[] {
    return Array.from(this.tools.values());
  }

  getResources(): McpResource[] {
    return Array.from(this.resources.values());
  }
}

// ============================================================================
// OAuth 2.1 Provider
// ============================================================================

const OAUTH_INIT_SQL = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  scopes TEXT DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT,
  scopes TEXT DEFAULT '[]',
  expires_at INTEGER NOT NULL,
  token_type TEXT DEFAULT 'access'
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT DEFAULT '[]',
  expires_at INTEGER NOT NULL
);
`;

export class OAuthProvider {
  private db: Database;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(OAUTH_INIT_SQL);
  }

  registerClient(clientId: string, clientSecret: string, redirectUris: string[], scopes: string[] = []): void {
    this.db.run(
      "INSERT OR REPLACE INTO oauth_clients (client_id, client_secret, redirect_uris, scopes) VALUES (?, ?, ?, ?)",
      [clientId, clientSecret, JSON.stringify(redirectUris), JSON.stringify(scopes)],
    );
  }

  async authorize(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const clientId = url.searchParams.get("client_id");
    const redirectUri = url.searchParams.get("redirect_uri");
    const scope = url.searchParams.get("scope") ?? "";
    const state = url.searchParams.get("state");

    if (!clientId || !redirectUri) {
      return Response.json({ error: "invalid_request", error_description: "Missing client_id or redirect_uri" }, { status: 400 });
    }

    const client = this.db.query("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as { redirect_uris: string } | null;
    if (!client) {
      return Response.json({ error: "invalid_client" }, { status: 400 });
    }

    const allowedUris = JSON.parse(client.redirect_uris) as string[];
    if (!allowedUris.includes(redirectUri)) {
      return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
    }

    const code = crypto.randomUUID();
    const expiresAt = Date.now() + 600_000;

    this.db.run(
      "INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      [code, clientId, "default-user", redirectUri, scope, expiresAt],
    );

    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", code);
    if (state) redirect.searchParams.set("state", state);

    return Response.redirect(redirect.toString(), 302);
  }

  async token(request: Request): Promise<Response> {
    let grantType: string | null;
    let code: string | null;
    let clientId: string | null;
    let clientSecret: string | null;
    let refreshToken: string | null;
    let redirectUri: string | null;

    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const formData = await request.formData();
      grantType = formData.get("grant_type") as string | null;
      code = formData.get("code") as string | null;
      clientId = formData.get("client_id") as string | null;
      clientSecret = formData.get("client_secret") as string | null;
      refreshToken = formData.get("refresh_token") as string | null;
      redirectUri = formData.get("redirect_uri") as string | null;
    } else {
      const body = await request.json() as Record<string, string>;
      grantType = body.grant_type ?? null;
      code = body.code ?? null;
      clientId = body.client_id ?? null;
      clientSecret = body.client_secret ?? null;
      refreshToken = body.refresh_token ?? null;
      redirectUri = body.redirect_uri ?? null;
    }

    if (!clientId || !clientSecret) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }

    const client = this.db.query(
      "SELECT * FROM oauth_clients WHERE client_id = ? AND client_secret = ?"
    ).get(clientId, clientSecret);
    if (!client) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }

    if (grantType === "authorization_code") {
      if (!code) {
        return Response.json({ error: "invalid_grant", error_description: "Missing code" }, { status: 400 });
      }

      // redirect_uri is required for authorization_code grant per OAuth 2.1 spec
      if (!redirectUri) {
        return Response.json({ error: "invalid_request", error_description: "redirect_uri is required" }, { status: 400 });
      }

      const authCode = this.db.query(
        "SELECT * FROM oauth_codes WHERE code = ? AND client_id = ? AND expires_at > ?"
      ).get(code, clientId, Date.now()) as { user_id: string; scopes: string; redirect_uri: string } | null;

      if (!authCode) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }

      // Validate redirect_uri matches the one originally used in the authorization request.
      // This is required by OAuth 2.1 (RFC 6749 Section 4.1.3) to prevent code substitution.
      if (authCode.redirect_uri !== redirectUri) {
        // Clean up the code since it may be compromised
        this.db.run("DELETE FROM oauth_codes WHERE code = ?", [code]);
        return Response.json({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, { status: 400 });
      }

      const accessToken = crypto.randomUUID();
      const newRefreshToken = crypto.randomUUID();

      this.db.run(
        "INSERT INTO oauth_tokens (token, client_id, user_id, scopes, expires_at, token_type) VALUES (?, ?, ?, ?, ?, ?)",
        [accessToken, clientId, authCode.user_id, authCode.scopes, Date.now() + 3600_000, "access"],
      );
      this.db.run(
        "INSERT INTO oauth_tokens (token, client_id, user_id, scopes, expires_at, token_type) VALUES (?, ?, ?, ?, ?, ?)",
        [newRefreshToken, clientId, authCode.user_id, authCode.scopes, Date.now() + 86400_000 * 30, "refresh"],
      );

      this.db.run("DELETE FROM oauth_codes WHERE code = ?", [code]);

      return Response.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: newRefreshToken,
        scope: authCode.scopes,
      });
    }

    if (grantType === "refresh_token") {
      if (!refreshToken) {
        return Response.json({ error: "invalid_grant", error_description: "Missing refresh_token" }, { status: 400 });
      }

      const token = this.db.query(
        "SELECT * FROM oauth_tokens WHERE token = ? AND client_id = ? AND token_type = 'refresh' AND expires_at > ?"
      ).get(refreshToken, clientId, Date.now()) as { user_id: string; scopes: string } | null;

      if (!token) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }

      const newAccessToken = crypto.randomUUID();
      this.db.run(
        "INSERT INTO oauth_tokens (token, client_id, user_id, scopes, expires_at, token_type) VALUES (?, ?, ?, ?, ?, ?)",
        [newAccessToken, clientId, token.user_id, token.scopes, Date.now() + 3600_000, "access"],
      );

      return Response.json({
        access_token: newAccessToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: token.scopes,
      });
    }

    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  validateToken(token: string): { valid: boolean; userId?: string; scopes?: string[] } {
    const row = this.db.query(
      "SELECT user_id, scopes FROM oauth_tokens WHERE token = ? AND token_type = 'access' AND expires_at > ?"
    ).get(token, Date.now()) as { user_id: string; scopes: string } | null;

    if (!row) return { valid: false };

    let scopes: string[] = [];
    try { scopes = JSON.parse(row.scopes); } catch { scopes = []; }

    return { valid: true, userId: row.user_id, scopes };
  }

  cleanup(): void {
    this.db.run("DELETE FROM oauth_tokens WHERE expires_at <= ?", [Date.now()]);
    this.db.run("DELETE FROM oauth_codes WHERE expires_at <= ?", [Date.now()]);
  }

  close(): void {
    this.db.close();
  }
}

export function createMcpServer(config: McpServerConfig): McpServer {
  return new McpServer(config);
}

export function createOAuthProvider(dataDir: string): OAuthProvider {
  const dbPath = path.join(dataDir, "oauth.sqlite");
  return new OAuthProvider(dbPath);
}
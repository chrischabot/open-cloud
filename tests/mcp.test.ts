import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createMcpServer, createOAuthProvider, McpServer, OAuthProvider } from "../src/services/mcp.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-mcp";

async function postRpc(server: McpServer, body: Record<string, unknown>): Promise<Response> {
  return server.handleRequest(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

describe("MCP Server", () => {
  let server: McpServer;

  beforeEach(() => {
    server = createMcpServer({ name: "test-mcp", version: "1.0.0", port: 0, oauthEnabled: false });
  });

  test("initialize returns server info", async () => {
    const res = await postRpc(server, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.result.serverInfo.name).toBe("test-mcp");
    expect(data.result.serverInfo.version).toBe("1.0.0");
    expect(data.result.capabilities.tools).toBeDefined();
    expect(data.result.capabilities.resources).toBeDefined();
  });

  test("GET requests return 501", async () => {
    const res = await server.handleRequest(new Request("http://localhost/mcp"));
    expect(res.status).toBe(501);
  });

  test("non-POST non-GET requests return 405", async () => {
    const res = await server.handleRequest(new Request("http://localhost/mcp", { method: "PUT" }));
    expect(res.status).toBe(405);
  });

  test("tools/list returns registered tools", async () => {
    server.registerTool({
      name: "test_tool",
      description: "A test tool",
      inputSchema: { type: "object", properties: { input: { type: "string" } } },
      handler: async (params) => ({
        content: [{ type: "text", text: `Got: ${params.input}` }],
      }),
    });

    const res = await postRpc(server, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const data = await res.json() as any;

    expect(data.result.tools.length).toBe(1);
    expect(data.result.tools[0].name).toBe("test_tool");
    expect(data.result.tools[0].description).toBe("A test tool");
  });

  test("tools/list includes multiple registered tools", async () => {
    server.registerTool({
      name: "alpha",
      description: "Alpha tool",
      inputSchema: {},
      handler: async () => ({ content: [{ type: "text", text: "alpha" }] }),
    });
    server.registerTool({
      name: "beta",
      description: "Beta tool",
      inputSchema: {},
      handler: async () => ({ content: [{ type: "text", text: "beta" }] }),
    });

    const res = await postRpc(server, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    const data = await res.json() as any;
    const names = data.result.tools.map((tool: any) => tool.name).sort();

    expect(names).toEqual(["alpha", "beta"]);
  });

  test("getTools returns registered tools", () => {
    server.registerTool({
      name: "echo",
      description: "Echo tool",
      inputSchema: {},
      handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });

    expect(server.getTools().map((tool) => tool.name)).toEqual(["echo"]);
  });

  test("tools/call invokes tool handler", async () => {
    server.registerTool({
      name: "echo",
      description: "Echo input",
      inputSchema: { type: "object", properties: { message: { type: "string" } } },
      handler: async (params) => ({
        content: [{ type: "text", text: String(params.message) }],
      }),
    });

    const res = await postRpc(server, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "echo", arguments: { message: "hello" } },
    });

    const data = await res.json() as any;
    expect(data.result.content[0].text).toBe("hello");
  });

  test("tools/call returns error for unknown tool", async () => {
    const res = await postRpc(server, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "nonexistent", arguments: {} },
    });

    const data = await res.json() as any;
    expect(data.error.code).toBe(-32601);
  });

  test("tools/call handles handler errors gracefully", async () => {
    server.registerTool({
      name: "failing",
      description: "Always fails",
      inputSchema: {},
      handler: async () => {
        throw new Error("intentional failure");
      },
    });

    const res = await postRpc(server, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "failing", arguments: {} },
    });

    const data = await res.json() as any;
    expect(data.result.isError).toBe(true);
    expect(data.result.content[0].text).toContain("intentional failure");
  });

  test("resources/list returns registered resources", async () => {
    server.registerResource({
      uri: "config://test",
      name: "Test Config",
      description: "A test resource",
      handler: async () => ({
        content: [{ type: "text", text: JSON.stringify({ status: "ok" }) }],
      }),
    });

    const res = await postRpc(server, { jsonrpc: "2.0", id: 7, method: "resources/list" });
    const data = await res.json() as any;

    expect(data.result.resources.length).toBe(1);
    expect(data.result.resources[0].uri).toBe("config://test");
  });

  test("resources/list includes multiple resources", async () => {
    server.registerResource({
      uri: "config://one",
      name: "One",
      handler: async () => ({ content: [{ type: "text", text: "1" }] }),
    });
    server.registerResource({
      uri: "config://two",
      name: "Two",
      handler: async () => ({ content: [{ type: "text", text: "2" }] }),
    });

    const res = await postRpc(server, { jsonrpc: "2.0", id: 8, method: "resources/list" });
    const data = await res.json() as any;
    const uris = data.result.resources.map((resource: any) => resource.uri).sort();

    expect(uris).toEqual(["config://one", "config://two"]);
  });

  test("getResources returns registered resources", () => {
    server.registerResource({
      uri: "config://databases",
      name: "Databases",
      handler: async () => ({ content: [{ type: "text", text: "[]" }] }),
    });

    expect(server.getResources().map((resource) => resource.uri)).toEqual(["config://databases"]);
  });

  test("resources/read returns resource content", async () => {
    server.registerResource({
      uri: "config://databases",
      name: "Databases",
      handler: async () => ({
        content: [{ type: "text", text: JSON.stringify(["db1", "db2"]) }],
      }),
    });

    const res = await postRpc(server, {
      jsonrpc: "2.0",
      id: 9,
      method: "resources/read",
      params: { uri: "config://databases" },
    });

    const data = await res.json() as any;
    expect(data.result.contents[0].text).toBe('["db1","db2"]');
  });

  test("resources/read returns JSON-RPC error when handler throws", async () => {
    server.registerResource({
      uri: "config://broken",
      name: "Broken",
      handler: async () => {
        throw new Error("broken resource");
      },
    });

    const res = await postRpc(server, {
      jsonrpc: "2.0",
      id: 10,
      method: "resources/read",
      params: { uri: "config://broken" },
    });

    const data = await res.json() as any;
    expect(data.error.code).toBe(-32603);
    expect(data.error.message).toContain("broken resource");
  });

  test("notifications/initialized returns 204", async () => {
    const res = await postRpc(server, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(204);
  });

  test("unknown method returns error", async () => {
    const res = await postRpc(server, { jsonrpc: "2.0", id: 11, method: "unknown/method" });

    const data = await res.json() as any;
    expect(data.error.code).toBe(-32601);
  });
});

describe("OAuth Provider", () => {
  let oauth: OAuthProvider;

  beforeEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    oauth = createOAuthProvider(TEST_DIR);
  });

  afterEach(() => {
    oauth.close();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  test("authorization code flow", async () => {
    oauth.registerClient("test-client", "test-secret", ["http://localhost/callback"]);

    const authRes = await oauth.authorize(new Request(
      "http://localhost/authorize?client_id=test-client&redirect_uri=http://localhost/callback&state=xyz",
    ));
    expect(authRes.status).toBe(302);

    const location = authRes.headers.get("location")!;
    const redirectUrl = new URL(location);
    expect(redirectUrl.searchParams.get("code")).toBeTruthy();
    expect(redirectUrl.searchParams.get("state")).toBe("xyz");

    const code = redirectUrl.searchParams.get("code")!;

    const tokenRes = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id: "test-client",
        client_secret: "test-secret",
        redirect_uri: "http://localhost/callback",
      }),
    }));

    expect(tokenRes.status).toBe(200);
    const tokenData = await tokenRes.json() as any;
    expect(tokenData.access_token).toBeTruthy();
    expect(tokenData.refresh_token).toBeTruthy();
    expect(tokenData.token_type).toBe("Bearer");
    expect(tokenData.expires_in).toBe(3600);

    const validation = oauth.validateToken(tokenData.access_token);
    expect(validation.valid).toBe(true);
    expect(validation.userId).toBe("default-user");
  });

  test("authorization code flow works with application/x-www-form-urlencoded", async () => {
    oauth.registerClient("test-client", "test-secret", ["http://localhost/callback"]);

    const authRes = await oauth.authorize(new Request(
      "http://localhost/authorize?client_id=test-client&redirect_uri=http://localhost/callback",
    ));
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: "test-client",
      client_secret: "test-secret",
      redirect_uri: "http://localhost/callback",
    });

    const tokenRes = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    }));

    expect(tokenRes.status).toBe(200);
    const tokenData = await tokenRes.json() as any;
    expect(tokenData.access_token).toBeTruthy();
    expect(tokenData.refresh_token).toBeTruthy();
  });

  test("refresh token flow", async () => {
    oauth.registerClient("test-client", "test-secret", ["http://localhost/callback"]);

    const authRes = await oauth.authorize(new Request(
      "http://localhost/authorize?client_id=test-client&redirect_uri=http://localhost/callback",
    ));
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;

    const tokenRes = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id: "test-client",
        client_secret: "test-secret",
        redirect_uri: "http://localhost/callback",
      }),
    }));
    const tokens = await tokenRes.json() as any;

    const refreshRes = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: "test-client",
        client_secret: "test-secret",
      }),
    }));

    expect(refreshRes.status).toBe(200);
    const newTokens = await refreshRes.json() as any;
    expect(newTokens.access_token).toBeTruthy();
    expect(newTokens.access_token).not.toBe(tokens.access_token);
  });

  test("authorize rejects missing client_id or redirect_uri", async () => {
    const res = await oauth.authorize(new Request("http://localhost/authorize?client_id=test-client"));
    expect(res.status).toBe(400);

    const data = await res.json() as any;
    expect(data.error).toBe("invalid_request");
  });

  test("authorize rejects unknown clients", async () => {
    const res = await oauth.authorize(new Request(
      "http://localhost/authorize?client_id=missing&redirect_uri=http://localhost/callback",
    ));

    expect(res.status).toBe(400);
    const data = await res.json() as any;
    expect(data.error).toBe("invalid_client");
  });

  test("authorize rejects invalid redirect_uri", async () => {
    oauth.registerClient("test-client", "test-secret", ["http://localhost/callback"]);

    const res = await oauth.authorize(new Request(
      "http://localhost/authorize?client_id=test-client&redirect_uri=http://evil.example/callback",
    ));

    expect(res.status).toBe(400);
    const data = await res.json() as any;
    expect(data.error).toBe("invalid_redirect_uri");
  });

  test("rejects invalid client credentials", async () => {
    const res = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: "fake",
        client_id: "fake",
        client_secret: "fake",
      }),
    }));

    expect(res.status).toBe(401);
  });

  test("rejects missing client_id and client_secret", async () => {
    const res = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: "missing-creds",
      }),
    }));

    expect(res.status).toBe(401);
    const data = await res.json() as any;
    expect(data.error).toBe("invalid_client");
  });

  test("rejects expired code", async () => {
    oauth.registerClient("test-client", "test-secret", ["http://localhost/callback"]);

    const db = (oauth as any).db;
    db.run(
      "INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?)",
      ["expired-code", "test-client", "user", "http://localhost/callback", Date.now() - 1000],
    );

    const res = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: "expired-code",
        client_id: "test-client",
        client_secret: "test-secret",
        redirect_uri: "http://localhost/callback",
      }),
    }));

    expect(res.status).toBe(400);
    const data = await res.json() as any;
    expect(data.error).toBe("invalid_grant");
  });

  test("validateToken rejects invalid tokens", () => {
    const result = oauth.validateToken("nonexistent-token");
    expect(result.valid).toBe(false);
  });

  test("rejects mismatched redirect_uri on token exchange", async () => {
    oauth.registerClient("test-client", "test-secret", ["http://localhost/callback"]);

    const authRes = await oauth.authorize(new Request(
      "http://localhost/authorize?client_id=test-client&redirect_uri=http://localhost/callback",
    ));
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;

    const tokenRes = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id: "test-client",
        client_secret: "test-secret",
        redirect_uri: "http://evil.example.com/callback",
      }),
    }));

    expect(tokenRes.status).toBe(400);
    const data = await tokenRes.json() as any;
    expect(data.error).toBe("invalid_grant");
    expect(data.error_description).toContain("redirect_uri");
  });

  test("rejects missing redirect_uri on token exchange", async () => {
    oauth.registerClient("test-client", "test-secret", ["http://localhost/callback"]);

    const authRes = await oauth.authorize(new Request(
      "http://localhost/authorize?client_id=test-client&redirect_uri=http://localhost/callback",
    ));
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;

    const tokenRes = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id: "test-client",
        client_secret: "test-secret",
      }),
    }));

    expect(tokenRes.status).toBe(400);
    const data = await tokenRes.json() as any;
    expect(data.error).toBe("invalid_request");
  });

  test("unsupported_grant_type returns the correct error", async () => {
    oauth.registerClient("test-client", "test-secret", ["http://localhost/callback"]);

    const res = await oauth.token(new Request("http://localhost/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: "test-client",
        client_secret: "test-secret",
      }),
    }));

    expect(res.status).toBe(400);
    const data = await res.json() as any;
    expect(data.error).toBe("unsupported_grant_type");
  });

  test("cleanup removes expired tokens and codes", () => {
    const db = (oauth as any).db;

    db.run(
      "INSERT INTO oauth_tokens (token, client_id, user_id, scopes, expires_at, token_type) VALUES (?, ?, ?, ?, ?, ?)",
      ["expired-token", "client", "user", "[]", Date.now() - 1000, "access"],
    );
    db.run(
      "INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      ["expired-code", "client", "user", "http://localhost/callback", "[]", Date.now() - 1000],
    );

    oauth.cleanup();

    const tokenCount = (db.query(
      "SELECT COUNT(*) as count FROM oauth_tokens WHERE token = ?",
    ).get("expired-token") as { count: number }).count;
    const codeCount = (db.query(
      "SELECT COUNT(*) as count FROM oauth_codes WHERE code = ?",
    ).get("expired-code") as { count: number }).count;

    expect(tokenCount).toBe(0);
    expect(codeCount).toBe(0);
  });
});
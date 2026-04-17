import { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { createAIGateway, AIGateway, type AIGatewayConfig } from "../src/services/ai-gateway.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-ai-gateway";
const MOCK_PORT = 19876;

let gateway: AIGateway | undefined;
let mockServer: ReturnType<typeof Bun.serve>;
let mockCallCount: number;
let mockCallLog: string[];

// Start a mock OpenAI-compatible server for testing
beforeAll(() => {
  mockCallCount = 0;
  mockCallLog = [];

  mockServer = Bun.serve({
    port: MOCK_PORT,
    async fetch(request: Request): Promise<Response> {
      mockCallCount++;

      const body = await request.json() as Record<string, unknown>;
      const model = String(body.model ?? "unknown");
      mockCallLog.push(model);

      if (body.stream) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model, chunk: 1 })}\n\n`));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      return Response.json({
        choices: [{ message: { content: `Response for ${model}` } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    },
  });
});

afterAll(() => {
  mockServer.stop();
});

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  mockCallCount = 0;
  mockCallLog = [];
});

afterEach(() => {
  gateway?.close();
  gateway = undefined;
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

function makeGateway(overrides?: Partial<AIGatewayConfig>): AIGateway {
  const config: AIGatewayConfig = {
    providers: {
      primary: {
        baseUrl: `http://localhost:${MOCK_PORT}/v1`,
        models: { "test-model": "mapped-primary" },
      },
      secondary: {
        baseUrl: `http://localhost:${MOCK_PORT}/v1`,
        models: { "test-model": "mapped-secondary" },
      },
    },
    caching: { enabled: true, ttlSeconds: 60 },
    rateLimit: { requestsPerMinute: 100 },
    logging: { enabled: true },
    fallback: { enabled: false, providerOrder: ["primary", "secondary"] },
    ...overrides,
  };
  return createAIGateway(TEST_DIR, config);
}

function makeRequest(model: string = "test-model", extra?: Record<string, unknown>): Request {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Hello" }],
      ...extra,
    }),
  });
}

describe("AI Gateway", () => {
  test("proxies request to provider and returns response", async () => {
    gateway = makeGateway();

    const res = await gateway.proxy(makeRequest());
    expect(res.status).toBe(200);

    const data = await res.json() as any;
    expect(data.choices[0].message.content).toBe("Response for mapped-primary");
    expect(mockCallCount).toBe(1);
    expect(mockCallLog[0]).toBe("mapped-primary");
  });

  test("caches identical non-streaming requests", async () => {
    gateway = makeGateway();

    const res1 = await gateway.proxy(makeRequest());
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-ai-gateway-cache")).toBe("MISS");
    expect(mockCallCount).toBe(1);

    const res2 = await gateway.proxy(makeRequest());
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-ai-gateway-cache")).toBe("HIT");
    expect(mockCallCount).toBe(1);

    const data = await res2.json() as any;
    expect(data.choices[0].message.content).toBe("Response for mapped-primary");
  });

  test("cache distinguishes different prompts", async () => {
    gateway = makeGateway();

    await gateway.proxy(makeRequest("test-model", {
      messages: [{ role: "user", content: "Question A" }],
    }));
    expect(mockCallCount).toBe(1);

    await gateway.proxy(makeRequest("test-model", {
      messages: [{ role: "user", content: "Question B" }],
    }));
    expect(mockCallCount).toBe(2);
  });

  test("clearCache invalidates cached responses", async () => {
    gateway = makeGateway();

    await gateway.proxy(makeRequest());
    expect(mockCallCount).toBe(1);

    gateway.clearCache();

    await gateway.proxy(makeRequest());
    expect(mockCallCount).toBe(2);
  });

  test("streaming requests passthrough the upstream response and are not cached", async () => {
    gateway = makeGateway();

    const res1 = await gateway.proxy(makeRequest("test-model", { stream: true }));
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toContain("text/event-stream");
    expect(res1.headers.get("x-ai-gateway-provider")).toBe("primary");

    const body1 = await res1.text();
    expect(body1).toContain("mapped-primary");
    expect(body1).toContain("[DONE]");
    expect(mockCallCount).toBe(1);

    const res2 = await gateway.proxy(makeRequest("test-model", { stream: true }));
    expect(res2.status).toBe(200);
    expect(mockCallCount).toBe(2);
  });

  test("rate limiting rejects excess requests", async () => {
    gateway = makeGateway({ rateLimit: { requestsPerMinute: 3 } });

    for (let i = 0; i < 3; i++) {
      const res = await gateway.proxy(makeRequest());
      expect(res.status).not.toBe(429);
    }

    const res = await gateway.proxy(makeRequest());
    expect(res.status).toBe(429);

    const body = await res.json() as any;
    expect(body.error.type).toBe("rate_limit_error");
  });

  test("different API keys have separate rate limits", async () => {
    gateway = makeGateway({ rateLimit: { requestsPerMinute: 2 } });

    for (let i = 0; i < 3; i++) {
      await gateway.proxy(new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": "key-a" },
        body: JSON.stringify({ model: "test-model", messages: [] }),
      }));
    }

    const res = await gateway.proxy(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "key-b" },
      body: JSON.stringify({ model: "test-model", messages: [] }),
    }));

    expect(res.status).not.toBe(429);
  });

  test("logging records requests with analytics", async () => {
    gateway = makeGateway();
    await gateway.proxy(makeRequest());

    const logs = gateway.getAnalytics({ limit: 10 }) as any[];
    expect(logs.length).toBe(1);
    expect(logs[0].provider).toBe("primary");
    expect(logs[0].model).toBe("test-model");
    expect(logs[0].total_tokens).toBe(15);
    expect(logs[0].latency_ms).toBeGreaterThan(0);
  });

  test("analytics can be filtered by time range", async () => {
    gateway = makeGateway();
    await gateway.proxy(makeRequest());

    const db = (gateway as any).db;
    db.run(
      "INSERT INTO request_log (timestamp, provider, model, status, cached) VALUES (?, ?, ?, ?, ?)",
      [Math.floor(Date.now() / 1000) - 3600, "manual", "very-old-model", 200, 0],
    );

    const since = Math.floor(Date.now() / 1000) - 10;
    const logs = gateway.getAnalytics({ since, limit: 10 }) as any[];

    expect(logs.length).toBeGreaterThan(0);
    expect(logs.every((log) => log.timestamp >= since)).toBe(true);
    expect(logs.map((log) => log.model)).not.toContain("very-old-model");
  });

  test("getStats returns aggregate data", async () => {
    gateway = makeGateway();
    await gateway.proxy(makeRequest());
    await gateway.proxy(makeRequest());

    const stats = gateway.getStats() as any;
    expect(stats.totalRequests).toBe(2);
    expect(stats.cachedRequests).toBe(1);
    expect(stats.cacheHitRate).toBeCloseTo(0.5, 1);
    expect(stats.totalTokensUsed).toBe(15);
  });

  test("fallback tries providers in order", async () => {
    gateway = makeGateway({
      providers: {
        failing: {
          baseUrl: "http://localhost:19999/v1",
          models: { "test-model": "failing-model" },
        },
        working: {
          baseUrl: `http://localhost:${MOCK_PORT}/v1`,
          models: { "test-model": "working-model" },
        },
      },
      fallback: { enabled: true, providerOrder: ["failing", "working"] },
    });

    const res = await gateway.proxy(makeRequest());
    expect(res.status).toBe(200);

    const data = await res.json() as any;
    expect(data.choices[0].message.content).toBe("Response for working-model");
    expect(res.headers.get("x-ai-gateway-provider")).toBe("working");
  });

  test("fallback only tries providers with model mapping", async () => {
    gateway = makeGateway({
      providers: {
        providerA: {
          baseUrl: `http://localhost:${MOCK_PORT}/v1`,
          models: { "model-a": "mapped-a" },
        },
        providerB: {
          baseUrl: `http://localhost:${MOCK_PORT}/v1`,
          models: { "model-b": "mapped-b" },
        },
      },
      fallback: { enabled: true, providerOrder: ["providerA", "providerB"] },
    });

    mockCallLog = [];
    const res = await gateway.proxy(makeRequest("model-b"));
    expect(res.status).toBe(200);
    expect(mockCallLog).toEqual(["mapped-b"]);
  });

  test("non-fallback mode selects the provider with the matching model mapping", async () => {
    gateway = makeGateway({
      providers: {
        first: {
          baseUrl: `http://localhost:${MOCK_PORT}/v1`,
          models: { "model-a": "mapped-a" },
        },
        second: {
          baseUrl: `http://localhost:${MOCK_PORT}/v1`,
          models: { "model-b": "mapped-b" },
        },
      },
      fallback: { enabled: false, providerOrder: ["first", "second"] },
    });

    const res = await gateway.proxy(makeRequest("model-b"));
    expect(res.status).toBe(200);
    expect(mockCallLog).toEqual(["mapped-b"]);
  });
});
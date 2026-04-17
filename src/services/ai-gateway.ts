import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import type { AiProviderConfig } from "../types.ts";
import { createLogger } from "../logging.ts";

const GATEWAY_INIT_SQL = `
CREATE TABLE IF NOT EXISTS request_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp INTEGER DEFAULT (unixepoch()),
  provider TEXT,
  model TEXT,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  latency_ms REAL DEFAULT 0,
  status INTEGER DEFAULT 0,
  cached INTEGER DEFAULT 0,
  error TEXT
);
`;

const logger = createLogger("ai-gateway");

/** Default upstream fetch timeout in milliseconds */
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

/** Log retention: prune when table exceeds this many rows */
const LOG_RETENTION_MAX_ROWS = 10_000;

/** Log retention: delete entries older than this many seconds */
const LOG_RETENTION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days

/** How often to check log retention during proxy calls (every N calls) */
const LOG_PRUNE_INTERVAL = 100;

export interface AIGatewayConfig {
  providers: Record<string, AiProviderConfig>;
  caching: { enabled: boolean; ttlSeconds: number; maxCacheSize?: number };
  rateLimit: { requestsPerMinute: number };
  logging: { enabled: boolean };
  fallback: { enabled: boolean; providerOrder: string[] };
}

interface CacheEntry {
  response: unknown;
  expiresAt: number;
}

interface RateLimitWindow {
  count: number;
  windowStart: number;
}

export class AIGateway {
  private db: Database;
  private cache = new Map<string, CacheEntry>();
  private cacheSize = 0;
  private rateLimits = new Map<string, RateLimitWindow>();
  private config: AIGatewayConfig;
  private proxyCallCount = 0;

  constructor(dbPath: string, config: AIGatewayConfig) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(GATEWAY_INIT_SQL);

    this.config = {
      ...config,
      caching: {
        ...config.caching,
        maxCacheSize: config.caching.maxCacheSize ?? 1000,
      },
    };
  }

  async proxy(request: Request): Promise<Response> {
    this.pruneExpiredCache();

    // Periodically prune old logs during proxy calls
    this.proxyCallCount++;
    if (this.proxyCallCount % LOG_PRUNE_INTERVAL === 0) {
      this.pruneOldLogs();
    }

    const body = await request.json() as Record<string, unknown>;
    const model = String(body.model ?? "");

    const clientId =
      request.headers.get("x-api-key") ??
      request.headers.get("authorization") ??
      "anonymous";

    if (this.isRateLimited(clientId)) {
      return Response.json(
        { error: { message: "Rate limit exceeded", type: "rate_limit_error" } },
        { status: 429 },
      );
    }

    const cacheKey = this.config.caching.enabled && !body.stream
      ? this.computeCacheKey(body)
      : null;

    if (cacheKey) {
      const cached = this.getCacheEntry(cacheKey);

      if (cached) {
        this.logRequest(model, "cache", 0, 200, true);
        return Response.json(cached.response, {
          headers: { "x-ai-gateway-cache": "HIT" },
        });
      }
    }

    const candidates = this.resolveProviderCandidates(model);
    let lastError: string | undefined;

    for (const candidate of candidates) {
      const provider = this.config.providers[candidate.providerName];
      if (!provider) {
        continue;
      }

      const apiKey = provider.apiKeyEnvVar
        ? process.env[provider.apiKeyEnvVar]
        : undefined;

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };

      if (apiKey) {
        headers["Authorization"] = `Bearer ${apiKey}`;
      }

      const requestBody = {
        ...body,
        model: candidate.mappedModel,
      };

      // Timeout for upstream provider fetch
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), DEFAULT_FETCH_TIMEOUT_MS);

      try {
        const start = performance.now();
        const response = await fetch(`${provider.baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });

        const latency = performance.now() - start;

        if (!response.ok) {
          lastError = `Provider ${candidate.providerName} returned ${response.status}`;
          continue;
        }

        if (body.stream) {
          this.logRequest(model, candidate.providerName, latency, response.status, false);

          return new Response(response.body, {
            status: response.status,
            headers: {
              "content-type": response.headers.get("content-type") ?? "text/event-stream",
              "x-ai-gateway-provider": candidate.providerName,
            },
          });
        }

        const result = await response.json() as Record<string, unknown>;
        const usage = result.usage as {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        } | undefined;

        this.logRequest(model, candidate.providerName, latency, response.status, false, usage);

        if (cacheKey && response.ok) {
          this.putCacheEntry(cacheKey, result);
        }

        return Response.json(result, {
          status: response.status,
          headers: {
            "x-ai-gateway-provider": candidate.providerName,
            "x-ai-gateway-cache": "MISS",
            "x-ai-gateway-latency-ms": String(Math.round(latency)),
          },
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          lastError = `Provider ${candidate.providerName} timed out after ${DEFAULT_FETCH_TIMEOUT_MS}ms`;
        } else {
          lastError = error instanceof Error ? error.message : String(error);
        }
      } finally {
        clearTimeout(timeoutId);
      }
    }

    logger.warn("ai_gateway_all_providers_failed", {
      model,
      error: lastError,
    });

    this.logRequest(model, "none", 0, 502, false, undefined, lastError);

    return Response.json(
      { error: { message: `All providers failed: ${lastError}`, type: "server_error" } },
      { status: 502 },
    );
  }

  getAnalytics(options?: { since?: number; limit?: number }): unknown[] {
    let sql = "SELECT * FROM request_log";
    const params: unknown[] = [];

    if (options?.since) {
      sql += " WHERE timestamp >= ?";
      params.push(options.since);
    }

    sql += " ORDER BY id DESC";

    if (options?.limit) {
      sql += " LIMIT ?";
      params.push(options.limit);
    }

    return this.db.query(sql).all(...params) as unknown[];
  }

  getStats(): Record<string, unknown> {
    this.pruneExpiredCache();
    this.pruneOldLogs();

    const total = this.db.query("SELECT COUNT(*) as count FROM request_log").get() as { count: number };
    const cached = this.db.query("SELECT COUNT(*) as count FROM request_log WHERE cached = 1").get() as { count: number };
    const avgLatency = this.db.query(
      "SELECT AVG(latency_ms) as avg FROM request_log WHERE cached = 0"
    ).get() as { avg: number | null };
    const totalTokens = this.db.query(
      "SELECT SUM(total_tokens) as total FROM request_log"
    ).get() as { total: number | null };
    const byProvider = this.db.query(
      "SELECT provider, COUNT(*) as count, AVG(latency_ms) as avg_latency FROM request_log GROUP BY provider"
    ).all();

    return {
      totalRequests: total.count,
      cachedRequests: cached.count,
      cacheHitRate: total.count > 0 ? cached.count / total.count : 0,
      averageLatencyMs: avgLatency.avg ?? 0,
      totalTokensUsed: totalTokens.total ?? 0,
      byProvider,
      cacheSize: this.cacheSize,
      maxCacheSize: this.config.caching.maxCacheSize ?? 1000,
      rateLimitEntries: this.rateLimits.size,
    };
  }

  clearCache(): void {
    this.cache.clear();
    this.cacheSize = 0;
  }

  private resolveProviderCandidates(model: string): Array<{ providerName: string; mappedModel: string }> {
    if (this.config.fallback.enabled) {
      const candidates: Array<{ providerName: string; mappedModel: string }> = [];

      for (const providerName of this.config.fallback.providerOrder) {
        const provider = this.config.providers[providerName];
        if (!provider) {
          continue;
        }

        if (provider.models && model in provider.models) {
          candidates.push({
            providerName,
            mappedModel: provider.models[model]!,
          });
        }
      }

      if (candidates.length === 0 && this.config.fallback.providerOrder.length > 0) {
        candidates.push({
          providerName: this.config.fallback.providerOrder[0]!,
          mappedModel: model,
        });
      }

      return candidates;
    }

    for (const [providerName, provider] of Object.entries(this.config.providers)) {
      if (provider.models && model in provider.models) {
        return [{
          providerName,
          mappedModel: provider.models[model]!,
        }];
      }
    }

    const firstProvider = Object.keys(this.config.providers)[0];
    if (firstProvider) {
      return [{ providerName: firstProvider, mappedModel: model }];
    }

    return [];
  }

  private computeCacheKey(body: Record<string, unknown>): string {
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(JSON.stringify({
      model: body.model,
      messages: body.messages,
      temperature: body.temperature,
      max_tokens: body.max_tokens,
    }));
    return hasher.digest("hex");
  }

  private getCacheEntry(cacheKey: string): CacheEntry | null {
    const entry = this.cache.get(cacheKey);

    if (!entry) {
      return null;
    }

    if (entry.expiresAt <= Date.now()) {
      this.cache.delete(cacheKey);
      this.cacheSize = this.cache.size;
      return null;
    }

    return entry;
  }

  private putCacheEntry(cacheKey: string, response: unknown): void {
    if (this.cache.has(cacheKey)) {
      this.cache.delete(cacheKey);
    }

    this.cache.set(cacheKey, {
      response,
      expiresAt: Date.now() + (this.config.caching.ttlSeconds * 1000),
    });

    this.evictOverflowCache();
  }

  private evictOverflowCache(): void {
    const maxCacheSize = this.config.caching.maxCacheSize ?? 1000;

    while (this.cache.size > maxCacheSize) {
      const oldestKey = this.cache.keys().next().value as string | undefined;
      if (!oldestKey) {
        break;
      }

      this.cache.delete(oldestKey);

      logger.debug("ai_gateway_cache_entry_evicted", {
        cacheKey: oldestKey,
        cacheSize: this.cache.size,
        maxCacheSize,
      });
    }

    this.cacheSize = this.cache.size;
  }

  private pruneExpiredCache(): void {
    const now = Date.now();

    for (const [cacheKey, entry] of Array.from(this.cache.entries())) {
      if (entry.expiresAt <= now) {
        this.cache.delete(cacheKey);
      }
    }

    this.cacheSize = this.cache.size;
  }

  /** Remove request log entries older than 7 days when table exceeds 10k rows */
  private pruneOldLogs(): void {
    try {
      const count = this.db.query("SELECT COUNT(*) as c FROM request_log").get() as { c: number };
      if (count.c > LOG_RETENTION_MAX_ROWS) {
        const cutoff = Math.floor(Date.now() / 1000) - LOG_RETENTION_MAX_AGE_SECONDS;
        const result = this.db.run("DELETE FROM request_log WHERE timestamp < ?", [cutoff]);
        if (result.changes > 0) {
          logger.info("ai_gateway_logs_pruned", { deleted: result.changes, remaining: count.c - result.changes });
        }
      }
    } catch {
      // Non-critical: log pruning failure shouldn't break the gateway
    }
  }

  private isRateLimited(clientId: string): boolean {
    if (this.config.rateLimit.requestsPerMinute <= 0) {
      return false;
    }

    const now = Date.now();

    if (this.rateLimits.size > 10_000) {
      for (const [key, value] of Array.from(this.rateLimits.entries())) {
        if (now - value.windowStart > 60_000) {
          this.rateLimits.delete(key);
        }
      }
    }

    const window = this.rateLimits.get(clientId);

    if (!window || now - window.windowStart > 60_000) {
      this.rateLimits.set(clientId, {
        count: 1,
        windowStart: now,
      });
      return false;
    }

    window.count += 1;
    return window.count > this.config.rateLimit.requestsPerMinute;
  }

  private logRequest(
    model: string,
    provider: string,
    latency: number,
    status: number,
    cached: boolean,
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number },
    error?: string,
  ): void {
    if (!this.config.logging.enabled) {
      return;
    }

    this.db.run(
      `INSERT INTO request_log (
        provider,
        model,
        prompt_tokens,
        completion_tokens,
        total_tokens,
        latency_ms,
        status,
        cached,
        error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        provider,
        model,
        usage?.prompt_tokens ?? 0,
        usage?.completion_tokens ?? 0,
        usage?.total_tokens ?? 0,
        latency,
        status,
        cached ? 1 : 0,
        error ?? null,
      ],
    );
  }

  close(): void {
    this.clearCache();
    this.rateLimits.clear();
    this.db.close();
  }
}

export function createAIGateway(dataDir: string, config: AIGatewayConfig): AIGateway {
  const dbPath = path.join(dataDir, "ai-gateway.sqlite");
  return new AIGateway(dbPath, config);
}
import { Database } from "bun:sqlite";
import * as path from "path";
import type { PlatformConfig, WorkerConfig } from "./types.ts";
import { WorkerRuntime } from "./runtime.ts";
import { createDurableObjectCoordinator } from "./services/durable-objects.ts";
import { createQueueBroker } from "./services/queues.ts";
import { createAIGateway } from "./services/ai-gateway.ts";
import { createStaticAssetServer } from "./services/static-assets.ts";
import { createBrowserRenderingServer } from "./services/browser-rendering.ts";
import { createMcpServer, createOAuthProvider } from "./services/mcp.ts";
import { createCronScheduler, type CronScheduler } from "./services/cron-scheduler.ts";
import { loadConfig, ensureDataDirs } from "./config.ts";
import { createLogger } from "./logging.ts";
import { renderMetrics } from "./services/metrics.ts";

interface AdminRequestServer {
  requestIP(request: Request): { address: string } | null;
}

interface ReadinessResult {
  status: "ok" | "error";
  ready: boolean;
  checks: Record<string, boolean>;
  errors: Record<string, string | null>;
  workers: number;
  runtime: ReturnType<WorkerRuntime["getStats"]>;
  queues: ReturnType<ReturnType<typeof createQueueBroker>["getStats"]>;
  durableObjects: ReturnType<ReturnType<typeof createDurableObjectCoordinator>["getStats"]>;
}

interface PersistedWorkerRow {
  id: string;
  name: string;
  script_path: string;
  bindings: string;
  routes: string | null;
  cron_triggers: string | null;
  durable_object_classes: string | null;
}

function withResponseHeader(response: Response, name: string, value: string): Response {
  const headers = new Headers(response.headers);
  headers.set(name, value);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function safePathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function isLoopbackAddress(address: string): boolean {
  return (
    address === "::1" ||
    address === "127.0.0.1" ||
    address.startsWith("127.") ||
    address === "::ffff:127.0.0.1" ||
    address.startsWith("::ffff:127.")
  );
}

/** Default maximum request body size: 10 MB */
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, X-Request-ID, X-Api-Key, X-Admin-Token",
  "access-control-max-age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class PlatformServer {
  private config: PlatformConfig;
  private runtime: WorkerRuntime;
  private doCoordinator: ReturnType<typeof createDurableObjectCoordinator>;
  private queueBroker: ReturnType<typeof createQueueBroker>;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private platformDb: Database;
  private platformDbPath: string;
  private staticAssets: ReturnType<typeof createStaticAssetServer> | null = null;
  private aiGateway: ReturnType<typeof createAIGateway> | null = null;
  private browserRendering: ReturnType<typeof createBrowserRenderingServer> | null = null;
  private mcpServer: ReturnType<typeof createMcpServer> | null = null;
  private oauthProvider: ReturnType<typeof createOAuthProvider> | null = null;
  private cronScheduler: CronScheduler;
  private inFlightRequests = 0;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private logger = createLogger("server");

  constructor(configOverrides?: Partial<PlatformConfig>) {
    this.config = loadConfig(configOverrides);
    ensureDataDirs(this.config.storage.dataDir);

    this.platformDbPath = path.join(this.config.storage.dataDir, "platform.sqlite");
    this.platformDb = new Database(this.platformDbPath);
    this.platformDb.run("PRAGMA journal_mode=WAL");
    this.platformDb.run("PRAGMA synchronous=NORMAL");
    this.platformDb.run("PRAGMA busy_timeout=5000");
    this.platformDb.run("CREATE TABLE IF NOT EXISTS platform_state (key TEXT PRIMARY KEY, value TEXT)");
    this.platformDb.run(`
      CREATE TABLE IF NOT EXISTS workers (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        script_path TEXT NOT NULL,
        bindings TEXT NOT NULL DEFAULT '{}',
        routes TEXT DEFAULT '[]',
        cron_triggers TEXT DEFAULT '[]',
        durable_object_classes TEXT DEFAULT '[]',
        created_at INTEGER DEFAULT (unixepoch()),
        updated_at INTEGER DEFAULT (unixepoch())
      );
    `);

    this.cronScheduler = createCronScheduler(
      this.config.storage.dataDir,
      this.config.cron?.pollIntervalMs ?? 1000,
    );

    this.doCoordinator = createDurableObjectCoordinator(this.config.storage.dataDir);
    this.queueBroker = createQueueBroker(this.config.storage.dataDir);
    this.runtime = new WorkerRuntime(this.config, this.doCoordinator, this.queueBroker);

    if (this.config.services?.staticAssets) {
      this.staticAssets = createStaticAssetServer(this.config.services.staticAssets);
    }

    if (this.config.services?.aiGateway) {
      const aiGatewayConfig = this.config.services.aiGateway;
      const providers = aiGatewayConfig.providers ?? this.config.ai.providers;

      this.aiGateway = createAIGateway(this.config.storage.dataDir, {
        providers,
        caching: {
          enabled: aiGatewayConfig.caching?.enabled ?? true,
          ttlSeconds: aiGatewayConfig.caching?.ttlSeconds ?? 60,
          maxCacheSize: aiGatewayConfig.caching?.maxCacheSize ?? 1000,
        },
        rateLimit: {
          requestsPerMinute: aiGatewayConfig.rateLimit?.requestsPerMinute ?? 60,
        },
        logging: {
          enabled: aiGatewayConfig.logging?.enabled ?? true,
        },
        fallback: {
          enabled: aiGatewayConfig.fallback?.enabled ?? true,
          providerOrder: aiGatewayConfig.fallback?.providerOrder ?? Object.keys(providers),
        },
      });
    }

    if (this.config.services?.browserRendering) {
      this.browserRendering = createBrowserRenderingServer(this.config.browser);
    }

    if (this.config.services?.mcp) {
      this.mcpServer = createMcpServer({
        name: this.config.services.mcp.name ?? "platform-mcp",
        version: this.config.services.mcp.version ?? "0.1.0",
        port: this.config.gateway.port,
        oauthEnabled: this.config.services.mcp.oauthEnabled ?? false,
      });
    }

    if (this.config.services?.oauth || this.config.services?.mcp?.oauthEnabled) {
      this.oauthProvider = createOAuthProvider(this.config.storage.dataDir);
    }
  }

  async deployWorker(config: WorkerConfig): Promise<void> {
    const previousCronTriggers = this.getPersistedCronTriggers(config.id);

    if (config.durableObjectClasses) {
      const module = await import(config.scriptPath);
      const mod = module.default ?? module;

      for (const className of config.durableObjectClasses) {
        const ctor = mod[className] ?? module[className];
        if (ctor) {
          this.doCoordinator.registerClass(className, ctor);
        }
      }
    }

    await this.runtime.deployWorker(config);

    this.platformDb.run(
      `INSERT OR REPLACE INTO workers (id, name, script_path, bindings, routes, cron_triggers, durable_object_classes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())`,
      [
        config.id,
        config.name,
        config.scriptPath,
        JSON.stringify(config.bindings),
        JSON.stringify(config.routes ?? []),
        JSON.stringify(config.cronTriggers ?? []),
        JSON.stringify(config.durableObjectClasses ?? []),
      ],
    );

    const nextCronTriggers = config.cronTriggers ?? [];
    const nextCronSet = new Set(nextCronTriggers);

    for (const cron of previousCronTriggers) {
      if (!nextCronSet.has(cron)) {
        this.cronScheduler.unregister(config.id, cron);
      }
    }

    for (const cron of nextCronTriggers) {
      this.cronScheduler.register(config.id, cron);
    }

    this.logger.info("platform_worker_deployed", {
      workerId: config.id,
      name: config.name,
      routes: config.routes ?? [],
      cronTriggers: nextCronTriggers,
      durableObjectClasses: config.durableObjectClasses ?? [],
    });
  }

  async removeWorker(workerId: string): Promise<void> {
    await this.runtime.removeWorker(workerId);
    this.platformDb.run("DELETE FROM workers WHERE id = ?", [workerId]);
    this.cronScheduler.unregisterAll(workerId);
    this.logger.info("platform_worker_removed", { workerId });
  }

  async start(): Promise<void> {
    if (this.server) {
      return;
    }

    // Phase 1: Reload persisted workers (no background loops running yet).
    // Individual worker failures are logged but don't block startup.
    await this.reloadWorkers();

    // Phase 2: Start background loops and HTTP server atomically.
    // If any step fails, clean up everything that was already started.
    let backgroundStarted = false;

    try {
      this.doCoordinator.startEvictionLoop();
      this.queueBroker.startPolling();
      this.cronScheduler.startPolling(
        (workerId, cron) => this.runtime.dispatchScheduled(workerId, cron),
        { loadPersistedEntries: false },
      );
      backgroundStarted = true;

      this.server = Bun.serve({
        port: this.config.gateway.port,
        hostname: this.config.gateway.listenAddress,

        fetch: async (request: Request, server: AdminRequestServer): Promise<Response> => {
          if (this.shuttingDown) {
            return withCors(new Response("Server shutting down", { status: 503 }));
          }

          if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
          }

          const contentLength = request.headers.get("content-length");
          if (contentLength && parseInt(contentLength, 10) > DEFAULT_MAX_BODY_BYTES) {
            return withCors(new Response("Request body too large", { status: 413 }));
          }

          const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
          const startedAt = performance.now();
          this.inFlightRequests += 1;

          let target = "unknown";

          try {
            const routed = await this.routeRequest(request, server);
            target = routed.target;

            const response = withCors(withResponseHeader(routed.response, "x-request-id", requestId));

            this.logger.info("request_completed", {
              requestId,
              method: request.method,
              pathname: safePathname(request.url),
              target,
              status: response.status,
              durationMs: Math.round(performance.now() - startedAt),
            });

            return response;
          } catch (error) {
            this.logger.error("request_failed", {
              requestId,
              method: request.method,
              pathname: safePathname(request.url),
              target,
              durationMs: Math.round(performance.now() - startedAt),
              error,
            });

            return withCors(new Response("Internal Server Error", {
              status: 500,
              headers: { "x-request-id": requestId },
            }));
          } finally {
            this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
          }
        },
      });

      this.logger.info("server_started", {
        listenAddress: this.config.gateway.listenAddress,
        port: this.server.port,
        services: {
          staticAssets: Boolean(this.staticAssets),
          aiGateway: Boolean(this.aiGateway),
          browserRendering: Boolean(this.browserRendering),
          mcp: Boolean(this.mcpServer),
          oauth: Boolean(this.oauthProvider),
        },
      });
    } catch (error) {
      // Clean up any background services that were started before the failure
      if (backgroundStarted) {
        this.cronScheduler.stopPolling();
        this.queueBroker.stopPolling();
        this.doCoordinator.stopEvictionLoop();
      }

      if (this.server) {
        this.server.stop();
        this.server = null;
      }

      throw error;
    }
  }

  stop(): void {
    if (this.shutdownPromise) {
      return;
    }

    if (this.canCloseImmediately()) {
      this.closeNow();
      this.shutdownPromise = Promise.resolve();
      return;
    }

    void this.shutdown();
  }

  async shutdown(gracePeriodMs: number = 10_000): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async () => {
      this.shuttingDown = true;

      this.logger.info("shutdown_started", {
        gracePeriodMs,
      });

      this.server?.stop();
      this.cronScheduler.stopPolling();
      this.queueBroker.stopPolling();
      this.doCoordinator.stopEvictionLoop();

      const startedAt = Date.now();
      const remainingTime = (): number => Math.max(0, gracePeriodMs - (Date.now() - startedAt));

      await this.waitForInFlightToDrain(remainingTime());

      try {
        await this.runtime.drain(remainingTime());
      } catch (error) {
        this.logger.error("runtime_drain_failed", { error });
      }

      try {
        await this.queueBroker.close(remainingTime());
      } catch (error) {
        this.logger.error("queue_broker_close_failed", { error });
      }

      try {
        await this.doCoordinator.close(remainingTime());
      } catch (error) {
        this.logger.error("durable_object_coordinator_close_failed", { error });
      }

      try {
        await this.runtime.close(remainingTime());
      } catch (error) {
        this.logger.error("runtime_close_failed", { error });
      }

      try {
        this.aiGateway?.close();
      } catch (error) {
        this.logger.error("ai_gateway_close_failed", { error });
      }

      if (this.browserRendering) {
        try {
          await this.browserRendering.shutdown();
        } catch (error) {
          this.logger.error("browser_rendering_close_failed", { error });
        }
      }

      try {
        this.oauthProvider?.close();
      } catch (error) {
        this.logger.error("oauth_provider_close_failed", { error });
      }

      try {
        this.cronScheduler.close();
      } catch (error) {
        this.logger.error("cron_scheduler_close_failed", { error });
      }

      try {
        this.platformDb.close();
      } catch (error) {
        this.logger.error("platform_db_close_failed", { error });
      }

      this.server = null;

      this.logger.info("shutdown_complete");
    })();

    return this.shutdownPromise;
  }

  getRuntime(): WorkerRuntime {
    return this.runtime;
  }

  getDoCoordinator() {
    return this.doCoordinator;
  }

  getQueueBroker() {
    return this.queueBroker;
  }

  getConfig(): PlatformConfig {
    return this.config;
  }

  private getPersistedCronTriggers(workerId: string): string[] {
    const row = this.platformDb.query("SELECT cron_triggers FROM workers WHERE id = ?").get(workerId) as {
      cron_triggers: string | null;
    } | null;

    if (!row?.cron_triggers) return [];

    try {
      const parsed = JSON.parse(row.cron_triggers);
      return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === "string") : [];
    } catch {
      return [];
    }
  }

  private async reloadWorkers(): Promise<void> {
    const rows = this.platformDb.query(`
      SELECT id, name, script_path, bindings, routes, cron_triggers, durable_object_classes
      FROM workers ORDER BY created_at ASC
    `).all() as PersistedWorkerRow[];

    if (rows.length === 0) return;

    this.logger.info("reloading_persisted_workers", { count: rows.length });

    for (const row of rows) {
      try {
        await this.deployWorker({
          id: row.id,
          name: row.name,
          scriptPath: row.script_path,
          bindings: JSON.parse(row.bindings ?? "{}"),
          routes: JSON.parse(row.routes ?? "[]"),
          cronTriggers: JSON.parse(row.cron_triggers ?? "[]"),
          durableObjectClasses: JSON.parse(row.durable_object_classes ?? "[]"),
        });
      } catch (error) {
        this.logger.error("persisted_worker_reload_failed", {
          workerId: row.id,
          name: row.name,
          scriptPath: row.script_path,
          error,
        });
      }
    }
  }

  private async routeRequest(
    request: Request,
    server: AdminRequestServer,
  ): Promise<{ response: Response; target: string }> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === "/__admin" || pathname.startsWith("/__admin/")) {
      return {
        response: await this.handleAdminRequest(url, request, server),
        target: "admin",
      };
    }

    const aiGatewayPrefix = this.config.services?.aiGateway?.routePrefix ?? "/__ai";
    if (this.aiGateway && this.matchesRoutePrefix(pathname, aiGatewayPrefix)) {
      return {
        response: await this.aiGateway.proxy(this.stripRoutePrefix(request, aiGatewayPrefix)),
        target: "ai_gateway",
      };
    }

    const browserPrefix = this.config.services?.browserRendering?.routePrefix ?? "/__browser";
    if (this.browserRendering && this.matchesRoutePrefix(pathname, browserPrefix)) {
      return {
        response: await this.browserRendering.handleRequest(this.stripRoutePrefix(request, browserPrefix)),
        target: "browser_rendering",
      };
    }

    const oauthPrefix = this.config.services?.oauth?.routePrefix ?? "/__oauth";
    if (this.oauthProvider && this.matchesRoutePrefix(pathname, oauthPrefix)) {
      return {
        response: await this.handleOAuthRequest(request, oauthPrefix),
        target: "oauth",
      };
    }

    const mcpPrefix = this.config.services?.mcp?.routePrefix ?? "/__mcp";
    if (this.mcpServer && this.matchesRoutePrefix(pathname, mcpPrefix)) {
      return {
        response: await this.mcpServer.handleRequest(this.stripRoutePrefix(request, mcpPrefix)),
        target: "mcp",
      };
    }

    if (this.staticAssets) {
      const staticAssetsPrefix = this.config.services?.staticAssets?.routePrefix;

      if (!staticAssetsPrefix) {
        const assetResponse = await this.staticAssets.serve(request);
        if (assetResponse) {
          return {
            response: assetResponse,
            target: "static_assets",
          };
        }
      } else if (this.matchesRoutePrefix(pathname, staticAssetsPrefix)) {
        const assetResponse = await this.staticAssets.serve(this.stripRoutePrefix(request, staticAssetsPrefix));
        return {
          response: assetResponse ?? new Response("Not found", { status: 404 }),
          target: "static_assets",
        };
      }
    }

    return {
      response: await this.runtime.dispatchFetch(request),
      target: "runtime",
    };
  }

  private async handleAdminRequest(
    url: URL,
    request: Request,
    server: AdminRequestServer,
  ): Promise<Response> {
    if (!this.isAdminRequestAuthorized(request, server)) {
      this.logger.warn("admin_request_denied", {
        pathname: url.pathname,
      });

      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const path = url.pathname.slice("/__admin".length) || "/";

    if (path === "/workers" && request.method === "GET") {
      return Response.json({ workers: this.runtime.getWorkerIds() });
    }

    if ((path === "/health" || path === "/readyz") && request.method === "GET") {
      const readiness = this.checkReadiness();
      return Response.json(readiness, {
        status: readiness.ready ? 200 : 503,
      });
    }

    if (path === "/livez" && request.method === "GET") {
      return Response.json({ status: "ok" });
    }

    if (path === "/metrics" && request.method === "GET") {
      const runtimeStats = this.runtime.getStats();
      const queueStats = this.queueBroker.getStats();
      const durableObjectStats = this.doCoordinator.getStats();

      const body = renderMetrics({
        runtime: runtimeStats,
        queues: queueStats,
        durableObjects: durableObjectStats,
        server: {
          inFlightRequests: this.inFlightRequests,
          shuttingDown: this.shuttingDown,
        },
      });

      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  }

  private async handleOAuthRequest(request: Request, routePrefix: string): Promise<Response> {
    const routedRequest = this.stripRoutePrefix(request, routePrefix);
    const url = new URL(routedRequest.url);

    if (url.pathname === "/authorize" && routedRequest.method === "GET") {
      return this.oauthProvider!.authorize(routedRequest);
    }

    if (url.pathname === "/token" && routedRequest.method === "POST") {
      return this.oauthProvider!.token(routedRequest);
    }

    return new Response("Not found", { status: 404 });
  }

  private checkReadiness(): ReadinessResult {
    let platformSqlite = false;
    let queueSqlite = false;
    let platformSqliteError: string | null = null;
    let queueSqliteError: string | null = null;

    try {
      const row = this.platformDb.query("SELECT 1 as ok").get() as { ok: number } | null;
      platformSqlite = row?.ok === 1;
    } catch (error) {
      platformSqliteError = error instanceof Error ? error.message : String(error);
      this.logger.error("platform_db_readiness_failed", { error });
    }

    try {
      const row = this.queueBroker.getDatabase().query("SELECT 1 as ok").get() as { ok: number } | null;
      queueSqlite = row?.ok === 1;
    } catch (error) {
      queueSqliteError = error instanceof Error ? error.message : String(error);
      this.logger.error("queue_db_readiness_failed", { error });
    }

    const runtimeStats = this.runtime.getStats();
    const queueStats = this.queueBroker.getStats();
    const durableObjectStats = this.doCoordinator.getStats();
    const ready = platformSqlite && queueSqlite && !this.shuttingDown;

    return {
      status: ready ? "ok" : "error",
      ready,
      checks: {
        platformSqlite,
        queueSqlite,
      },
      errors: {
        platformSqlite: platformSqliteError,
        queueSqlite: queueSqliteError,
      },
      workers: this.runtime.getWorkerIds().length,
      runtime: runtimeStats,
      queues: queueStats,
      durableObjects: durableObjectStats,
    };
  }

  private async waitForInFlightToDrain(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (this.inFlightRequests > 0 && Date.now() < deadline) {
      await Bun.sleep(25);
    }

    if (this.inFlightRequests > 0) {
      this.logger.warn("server_inflight_drain_timeout", {
        inFlightRequests: this.inFlightRequests,
      });
    }
  }

  private canCloseImmediately(): boolean {
    const runtimeStats = this.runtime.getStats();
    const queueStats = this.queueBroker.getStats();
    const durableObjectStats = this.doCoordinator.getStats();

    return (
      this.inFlightRequests === 0 &&
      runtimeStats.activeInvocations === 0 &&
      runtimeStats.pendingWaitUntil === 0 &&
      queueStats.activeDeliveries === 0 &&
      !queueStats.pollInProgress &&
      durableObjectStats.busyInstances === 0
    );
  }

  private closeNow(): void {
    this.shuttingDown = true;
    this.server?.stop();
    this.cronScheduler.stopPolling();
    this.queueBroker.stopPolling();
    this.doCoordinator.stopEvictionLoop();
    this.queueBroker.shutdown();
    this.doCoordinator.shutdown();
    this.runtime.shutdown();

    try {
      this.aiGateway?.close();
    } catch (error) {
      this.logger.error("ai_gateway_close_failed", { error });
    }

    if (this.browserRendering) {
      void this.browserRendering.shutdown();
    }

    try {
      this.oauthProvider?.close();
    } catch (error) {
      this.logger.error("oauth_provider_close_failed", { error });
    }

    try {
      this.cronScheduler.close();
    } catch (error) {
      this.logger.error("cron_scheduler_close_failed", { error });
    }

    try {
      this.platformDb.close();
    } catch (error) {
      this.logger.error("platform_db_close_failed", { error });
    }

    this.server = null;
    this.logger.info("shutdown_complete");
  }

  private matchesRoutePrefix(pathname: string, prefix: string): boolean {
    if (prefix === "/") {
      return true;
    }

    return pathname === prefix || pathname.startsWith(`${prefix}/`);
  }

  private stripRoutePrefix(request: Request, prefix: string): Request {
    if (prefix === "/") {
      return request;
    }

    const url = new URL(request.url);
    let newPath = url.pathname.slice(prefix.length);

    if (newPath.length === 0) {
      newPath = "/";
    } else if (!newPath.startsWith("/")) {
      newPath = `/${newPath}`;
    }

    url.pathname = newPath;

    return new Request(url, request);
  }

  private isAdminRequestAuthorized(request: Request, server: AdminRequestServer): boolean {
    const configuredToken = process.env.PLATFORM_ADMIN_TOKEN;
    const bearerHeader = request.headers.get("authorization");
    const bearerToken = bearerHeader?.startsWith("Bearer ")
      ? bearerHeader.slice("Bearer ".length)
      : null;
    const headerToken = request.headers.get("x-admin-token");

    if (configuredToken && (bearerToken === configuredToken || headerToken === configuredToken)) {
      return true;
    }

    const requestIp = server.requestIP(request);
    return requestIp ? isLoopbackAddress(requestIp.address) : false;
  }
}

if (import.meta.main) {
  const logger = createLogger("server");
  const server = new PlatformServer();
  server.start();

  const handleSignal = async (signal: string): Promise<void> => {
    logger.info("shutdown_signal_received", { signal });
    await server.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void handleSignal("SIGINT");
  });

  process.on("SIGTERM", () => {
    void handleSignal("SIGTERM");
  });
}
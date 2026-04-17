# Technical Design Document: Cloudflare Replica Stack

## Built with Zig + Bun

**Version:** 0.2.0
**Status:** Implemented — Bun services complete, Zig gateway deferred
**Last Updated:** 2026-04-14

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Design Philosophy](#2-design-philosophy)
3. [Architecture Overview](#3-architecture-overview)
4. [Zig / Bun Division of Labor](#4-zig--bun-division-of-labor)
5. [Service-by-Service Design](#5-service-by-service-design)
   - 5.1 [Workers Runtime (Core Compute)](#51-workers-runtime-core-compute)
   - 5.2 [Durable Objects (Stateful Actors)](#52-durable-objects-stateful-actors)
   - 5.3 [R2 (Object Storage)](#53-r2-object-storage)
   - 5.4 [D1 (Relational Database)](#54-d1-relational-database)
   - 5.5 [KV (Key-Value Store)](#55-kv-key-value-store)
   - 5.6 [Queues (Async Messaging)](#56-queues-async-messaging)
   - 5.7 [Workers AI (Inference)](#57-workers-ai-inference)
   - 5.8 [Vectorize (Vector Database)](#58-vectorize-vector-database)
   - 5.9 [AI Gateway (Proxy Layer)](#59-ai-gateway-proxy-layer)
   - 5.10 [Browser Rendering](#510-browser-rendering)
   - 5.11 [Pages / Workers Assets (Static Frontend)](#511-pages--workers-assets-static-frontend)
   - 5.12 [MCP (Model Context Protocol)](#512-mcp-model-context-protocol)
6. [Cross-Cutting Concerns](#6-cross-cutting-concerns)
7. [Implementation Roadmap](#7-implementation-roadmap)
8. [Appendix: Build vs. Buy Matrix](#8-appendix-build-vs-buy-matrix)

---

## 1. Executive Summary

This document defines the architecture for a self-hosted replica of the Cloudflare developer platform, built primarily with **Zig** (systems-level services, high-performance data plane) and **Bun** (application runtime, JavaScript/TypeScript execution, developer-facing APIs). The stack replicates the functionality of 12 Cloudflare services spanning compute, storage, messaging, AI, browser automation, and platform networking.

**Core thesis:** Cloudflare's services are, at their foundation, well-orchestrated compositions of open-source primitives — V8/JavaScriptCore for JS execution, SQLite for relational data, S3-compatible object storage protocols, Puppeteer/CDP for browser automation, and standard HTTP/WebSocket networking. By building the orchestration and API layers ourselves in Zig and Bun, we can replicate the functional surface without reinventing the underlying engines.

**What we build:**
- Service orchestration, routing, and lifecycle management (Zig)
- API layers, bindings, and developer ergonomics (Bun/TypeScript)
- Storage engines and data plane services (Zig)
- Application runtime and scripting environment (Bun)

**What we leverage (not reinvent):**
- JavaScriptCore (via Bun) for JS/TS execution — replaces V8 isolates
- SQLite (via Bun's `bun:sqlite` and Zig bindings) for relational and KV storage
- Chromium/Chrome for browser rendering (via CDP)
- Upstream AI model providers for inference
- Existing vector math libraries for similarity search

---

## 2. Design Philosophy

### 2.1 Build Ourselves, Don't Reinvent the Universe

Every decision is evaluated against this matrix:

| Question | If Yes → | If No → |
|----------|----------|---------|
| Is there a mature, embeddable open-source engine for this? | Embed it, build API layer on top | Build the engine |
| Does the API surface require sub-millisecond latency? | Implement in Zig | Implement in Bun |
| Is this a developer-facing API with JS/TS ergonomics? | Expose via Bun | Expose via HTTP/gRPC from Zig |
| Does this need to handle untrusted user code? | Sandbox via Bun workers or process isolation | Direct execution |

### 2.2 Single-Node First, Distribute Later

Cloudflare's architecture is inherently distributed across 300+ edge locations. Our replica targets **single-node deployment** first (all services on one machine), with distribution points clearly marked for future scale-out. This dramatically simplifies the initial build while preserving architectural extension points.

### 2.3 API Compatibility Targets

We target **functional API compatibility**, not wire-level compatibility with Cloudflare's proprietary protocols. Specifically:

- **Workers Runtime:** Compatible with the `fetch()` handler, `Request`/`Response` objects, and binding APIs
- **R2:** S3-compatible HTTP API (AWS SDK compatible)
- **D1:** Same `prepare/bind/run/all/first/raw/batch` API
- **KV:** Same `get/put/delete/list/getWithMetadata` API
- **Queues:** Same producer `send/sendBatch` and consumer `MessageBatch` API
- **Durable Objects:** Same stub/namespace/storage API pattern
- **MCP:** Standard MCP protocol (Streamable HTTP transport)

---

## 3. Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────┐
│                        GATEWAY LAYER (Zig)                         │
│   HTTP Server · TLS Termination · Request Routing · Rate Limiting  │
├──────────┬──────────┬──────────┬──────────┬──────────┬─────────────┤
│  Workers │ Durable  │  Static  │    AI    │ Browser  │     MCP     │
│ Runtime  │ Objects  │  Assets  │ Gateway  │ Render   │   Server    │
│  (Bun)   │  (Bun)   │  (Zig)   │  (Bun)   │  (Bun)   │   (Bun)    │
├──────────┴──────────┴──────────┴──────────┴──────────┴─────────────┤
│                     BINDING LAYER (Bun + Zig FFI)                  │
│        Unified interface for Workers to access all services        │
├──────────┬──────────┬──────────┬──────────┬──────────┬─────────────┤
│    R2    │    D1    │    KV    │  Queues  │ Workers  │  Vectorize  │
│  (Zig)   │(Zig+Bun) │  (Zig)   │  (Zig)   │   AI     │  (Zig+Bun) │
│          │          │          │          │  (Bun)   │             │
├──────────┴──────────┴──────────┴──────────┴──────────┴─────────────┤
│                     STORAGE LAYER (Zig)                            │
│   Filesystem · SQLite · WAL · Memory-mapped I/O · io_uring        │
└─────────────────────────────────────────────────────────────────────┘
```

### Key Architectural Decisions

1. **Zig owns the network edge.** The outermost HTTP server, TLS termination, and request routing are implemented in Zig for maximum throughput and minimal latency. Zig's `std.http.Server` or a library like Dusty provides the foundation, with `io_uring` on Linux for async I/O.

2. **Bun owns the application layer.** All JavaScript/TypeScript execution happens in Bun, which provides JavaScriptCore (the same engine Safari uses) instead of V8. Bun's native HTTP server, SQLite, WebSocket, and FFI capabilities make it a complete application runtime.

3. **Zig and Bun communicate via FFI and Unix sockets.** For tight integration (KV lookups, R2 reads during request handling), Bun's `bun:ffi` calls into Zig shared libraries directly. For service-level communication (queue processing, cron triggers), Unix domain sockets with a lightweight binary protocol provide the transport.

4. **SQLite is the universal storage substrate.** Following Cloudflare's own architecture (D1 is SQLite, Durable Objects use SQLite, KV can be backed by SQLite), we use SQLite as the primary storage engine across services: D1 for relational data, KV for key-value pairs, Durable Objects for actor state, and Vectorize for vector metadata.

---

## 4. Zig / Bun Division of Labor

### 4.1 Why Two Languages?

Neither Zig nor Bun alone covers the full requirements:

| Requirement | Zig | Bun |
|------------|-----|-----|
| High-performance HTTP gateway | ✅ io_uring, zero-alloc parsing | ❌ Good but not optimal for pure proxy |
| JavaScript/TypeScript execution | ❌ No JS engine | ✅ JavaScriptCore built-in |
| SQLite integration | ✅ C interop, comptime bindings | ✅ Native `bun:sqlite` module |
| Object storage data plane | ✅ Zero-copy I/O, mmap | ❌ GC pauses on large transfers |
| WebSocket handling | ✅ Low-level control | ✅ 7x faster than Node.js `ws` |
| Developer API ergonomics | ❌ No TS/JS types | ✅ Native TypeScript |
| Process/memory isolation | ✅ Direct OS primitives | ✅ Worker threads |
| AI/LLM API integration | ❌ No HTTP client ecosystem | ✅ fetch(), streaming, JSON |

### 4.2 Responsibility Matrix

| Component | Zig Responsibility | Bun Responsibility |
|-----------|-------------------|-------------------|
| **Gateway** | HTTP server, TLS, routing, rate limiting | — |
| **Workers Runtime** | — | JS/TS execution, Request/Response, bindings |
| **Durable Objects** | — | Actor lifecycle, storage API, WebSocket, alarms |
| **R2** | Storage engine, S3 API, multipart, streaming | Worker binding API (`env.BUCKET`) |
| **D1** | — | SQLite execution, query API, sessions |
| **KV** | Storage engine, TTL expiry, cache layer | Worker binding API (`env.KV`) |
| **Queues** | Message broker, persistence, delivery guarantees | Producer/consumer Worker APIs |
| **Workers AI** | — | Provider routing, streaming, model registry |
| **Vectorize** | HNSW index, similarity search (via FFI lib) | Insert/query API, embedding integration |
| **AI Gateway** | — | Proxy, caching, rate limiting, logging |
| **Browser Rendering** | — | CDP client, Puppeteer compatibility, session pool |
| **Static Assets** | File serving, cache headers, content negotiation | Build pipeline, deployment API |
| **MCP** | — | MCP server, OAuth provider, tool registry |

### 4.3 FFI Bridge Design

The Zig ↔ Bun boundary is a critical interface. We define a shared library (`libplatform.so`) compiled from Zig that Bun loads via `bun:ffi`:

```zig
// platform/src/exports.zig — C ABI exports for Bun FFI

// KV operations
export fn kv_get(ns: [*]const u8, ns_len: usize, key: [*]const u8, key_len: usize, 
                 out_buf: [*]u8, out_cap: usize, out_len: *usize) callconv(.C) i32;
export fn kv_put(ns: [*]const u8, ns_len: usize, key: [*]const u8, key_len: usize,
                 val: [*]const u8, val_len: usize, ttl_secs: i64) callconv(.C) i32;
export fn kv_delete(ns: [*]const u8, ns_len: usize, 
                    key: [*]const u8, key_len: usize) callconv(.C) i32;

// R2 operations  
export fn r2_head(bucket: [*]const u8, b_len: usize, 
                  key: [*]const u8, k_len: usize, out_meta: *R2ObjectMeta) callconv(.C) i32;
export fn r2_get(bucket: [*]const u8, b_len: usize, key: [*]const u8, k_len: usize,
                 out_fd: *i32) callconv(.C) i32; // Returns fd for zero-copy streaming
export fn r2_put(bucket: [*]const u8, b_len: usize, key: [*]const u8, k_len: usize,
                 in_fd: i32, content_length: u64, content_type: [*]const u8, ct_len: usize) callconv(.C) i32;

// Vectorize operations
export fn vec_query(index: [*]const u8, i_len: usize, vector: [*]const f32, dims: u32,
                    top_k: u32, out_ids: [*]u64, out_scores: [*]f32, out_count: *u32) callconv(.C) i32;
export fn vec_upsert(index: [*]const u8, i_len: usize, id: u64,
                     vector: [*]const f32, dims: u32) callconv(.C) i32;

// Queue operations
export fn queue_send(queue: [*]const u8, q_len: usize, 
                     msg: [*]const u8, msg_len: usize) callconv(.C) i32;
```

```typescript
// platform/src/bindings/ffi.ts — Bun-side FFI wrapper

import { dlopen, FFIType, suffix } from "bun:ffi";

const lib = dlopen(`./libplatform.${suffix}`, {
  kv_get: {
    args: [FFIType.ptr, FFIType.usize, FFIType.ptr, FFIType.usize,
           FFIType.ptr, FFIType.usize, FFIType.ptr],
    returns: FFIType.i32,
  },
  kv_put: {
    args: [FFIType.ptr, FFIType.usize, FFIType.ptr, FFIType.usize,
           FFIType.ptr, FFIType.usize, FFIType.i64],
    returns: FFIType.i32,
  },
  // ... additional symbols
});

export const platform = lib.symbols;
```

---

## 5. Service-by-Service Design

---

### 5.1 Workers Runtime (Core Compute)

#### What Cloudflare Does

Cloudflare Workers executes JavaScript/TypeScript in V8 isolates — lightweight sandboxed environments that share a process but isolate memory. Each Worker handles HTTP requests via a `fetch()` event handler, with access to platform services through "bindings" (KV, R2, D1, Durable Objects, etc.). The open-source `workerd` runtime implements this with V8, Cap'n Proto configuration, and a JSG (JavaScript Glue) layer for native API implementation.

Key characteristics:
- **Isolation model:** V8 isolates (not containers or VMs) — ~5ms cold start
- **Execution model:** Event-driven, request/response based
- **API surface:** Service Worker API (`fetch` handler), Web APIs (`Request`, `Response`, `Headers`, `URL`, `crypto`, `TextEncoder`, etc.)
- **Limits:** 10ms-30s CPU time (plan dependent), 128MB memory
- **Module system:** ES modules, CommonJS
- **Bindings:** Named references to platform services, injected via `env` parameter

#### Replica Strategy

**Use Bun as the Workers runtime.** Bun already provides:
- JavaScriptCore engine (comparable to V8 for our purposes)
- Full Web API compatibility (`Request`, `Response`, `Headers`, `URL`, `fetch`, `crypto`, `TextEncoder/Decoder`, `ReadableStream`, `WritableStream`)
- ES module and CommonJS support
- Native HTTP server via `Bun.serve()` with 110K req/s throughput
- Worker threads for isolation between tenants

**Isolation approach:** Instead of V8 isolates (which require embedding V8), we use **Bun Worker threads** — each deployed Worker script runs in a separate Worker thread with its own event loop and memory space. This provides process-level memory isolation without the complexity of managing V8 isolates directly.

#### Implementation

```typescript
// runtime/src/worker-host.ts — Worker execution host

import { Worker } from "worker_threads"; // Bun's worker_threads

interface WorkerDeployment {
  id: string;
  scriptPath: string;
  bindings: Record<string, BindingConfig>;
  limits: { cpuMs: number; memoryMb: number };
}

interface BindingConfig {
  type: "kv" | "r2" | "d1" | "durable_object" | "queue" | "ai" | "vectorize" | "browser";
  name: string;       // binding name in env
  resourceId: string; // underlying resource identifier
}

class WorkerHost {
  private workers = new Map<string, Worker>();

  async dispatch(deployment: WorkerDeployment, request: Request): Promise<Response> {
    let worker = this.workers.get(deployment.id);
    
    if (!worker) {
      worker = new Worker(new URL("./worker-sandbox.ts", import.meta.url), {
        workerData: {
          scriptPath: deployment.scriptPath,
          bindings: deployment.bindings,
        },
      });
      this.workers.set(deployment.id, worker);
    }

    // Serialize request across thread boundary
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      worker.postMessage({
        type: "fetch",
        requestId,
        url: request.url,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body: request.body ? await Bun.readableStreamToArrayBuffer(request.body) : null,
      });

      // Listen for response
      const handler = (msg: any) => {
        if (msg.requestId === requestId) {
          worker.off("message", handler);
          resolve(new Response(msg.body, {
            status: msg.status,
            headers: msg.headers,
          }));
        }
      };
      worker.on("message", handler);
    });
  }
}
```

```typescript
// runtime/src/worker-sandbox.ts — Sandboxed Worker execution environment

import { parentPort, workerData } from "worker_threads";
import { createBindings } from "./bindings/index.ts";

const { scriptPath, bindings: bindingConfigs } = workerData;

// Create the env object with all bindings
const env = createBindings(bindingConfigs);

// Import the user's Worker script
const userModule = await import(scriptPath);
const fetchHandler = userModule.default?.fetch ?? userModule.fetch;

if (!fetchHandler) {
  throw new Error("Worker must export a fetch handler");
}

// Listen for incoming requests from the host
parentPort?.on("message", async (msg) => {
  if (msg.type === "fetch") {
    const request = new Request(msg.url, {
      method: msg.method,
      headers: msg.headers,
      body: msg.body,
    });

    try {
      const response = await fetchHandler(request, env, {
        waitUntil: (promise: Promise<any>) => { /* track background tasks */ },
        passThroughOnException: () => { /* fallback behavior */ },
      });

      parentPort?.postMessage({
        requestId: msg.requestId,
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.arrayBuffer(),
      });
    } catch (error) {
      parentPort?.postMessage({
        requestId: msg.requestId,
        status: 500,
        headers: { "content-type": "text/plain" },
        body: new TextEncoder().encode(`Worker error: ${error.message}`),
      });
    }
  }
});
```

#### Binding System

The binding system is the critical bridge between the runtime and platform services. Each binding type creates a JavaScript object injected into `env`:

```typescript
// runtime/src/bindings/index.ts

import { createKVBinding } from "./kv.ts";
import { createR2Binding } from "./r2.ts";
import { createD1Binding } from "./d1.ts";
import { createDOBinding } from "./durable-objects.ts";
import { createQueueBinding } from "./queue.ts";
import { createAIBinding } from "./ai.ts";
import { createVectorizeBinding } from "./vectorize.ts";

export function createBindings(configs: Record<string, BindingConfig>): Record<string, any> {
  const env: Record<string, any> = {};
  
  for (const [name, config] of Object.entries(configs)) {
    switch (config.type) {
      case "kv":        env[name] = createKVBinding(config.resourceId); break;
      case "r2":        env[name] = createR2Binding(config.resourceId); break;
      case "d1":        env[name] = createD1Binding(config.resourceId); break;
      case "durable_object": env[name] = createDOBinding(config.resourceId); break;
      case "queue":     env[name] = createQueueBinding(config.resourceId); break;
      case "ai":        env[name] = createAIBinding(); break;
      case "vectorize": env[name] = createVectorizeBinding(config.resourceId); break;
    }
  }
  
  return env;
}
```

#### API Compatibility Target

| Cloudflare API | Replica Support | Notes |
|----------------|----------------|-------|
| `export default { fetch() }` | ✅ Full | Primary handler pattern |
| `export default { scheduled() }` | ✅ Full | Via internal cron scheduler |
| `Request` / `Response` | ✅ Full | Native Bun Web API |
| `Headers` / `URL` | ✅ Full | Native Bun Web API |
| `fetch()` (outbound) | ✅ Full | Native Bun fetch |
| `crypto` | ✅ Full | Bun's node:crypto + Web Crypto |
| `ReadableStream` / `WritableStream` | ✅ Full | Native Bun Streams API |
| `TextEncoder` / `TextDecoder` | ✅ Full | Native Bun |
| `WebSocketPair` | ✅ Full | Custom impl using Bun WebSocket |
| `waitUntil()` | ✅ Full | Background task tracking |
| `Service Bindings` (Worker-to-Worker) | ✅ Full | In-process dispatch |
| `caches` API | 🔶 Partial | Single-node cache, no tiered CDN |
| `HTMLRewriter` | 🔶 Partial | Use `lol-html` or similar parser |

---

### 5.2 Durable Objects (Stateful Actors)

#### What Cloudflare Does

Durable Objects implement the **Actor model** on top of Workers. Each Durable Object instance:
- Has a globally unique ID
- Processes requests **sequentially in a single thread** (no concurrent access)
- Maintains **in-memory state** that persists across requests (until evicted)
- Has a **durable storage API** (KV or SQLite backend) for persistent state
- Supports **WebSocket connections** with hibernation (release memory while connections idle)
- Supports **Alarms** for scheduled future execution (cron-like)
- Is guaranteed to exist as **exactly one instance worldwide** at any time

The programming model: a JavaScript class with a `constructor(state, env)`, a `fetch(request)` method for HTTP, and optional `alarm()`, `webSocketMessage()`, `webSocketClose()` methods.

#### Replica Strategy

**Implement Durable Objects as Bun class instances managed by a coordinator.** Each DO class is instantiated as a JavaScript object within a Bun process, with single-threaded access enforced by a request queue. Storage is backed by a per-object SQLite database file.

#### Implementation

```typescript
// durable-objects/src/coordinator.ts — Durable Object lifecycle manager

import { Database } from "bun:sqlite";

interface DOInstance {
  id: string;
  className: string;
  instance: any;          // The user's DO class instance
  storage: DOStorage;
  requestQueue: Array<{ resolve: Function; reject: Function; handler: () => Promise<any> }>;
  processing: boolean;
  lastAccessed: number;
  alarmTime: number | null;
  websockets: Map<string, WebSocket>;
}

class DurableObjectCoordinator {
  private instances = new Map<string, DOInstance>();
  private classRegistry = new Map<string, any>(); // className -> class constructor
  private storageDir: string;

  constructor(storageDir: string) {
    this.storageDir = storageDir;
  }

  registerClass(name: string, constructor: any) {
    this.classRegistry.set(name, constructor);
  }

  // Get or create a stub for communicating with a DO
  getNamespace(className: string): DurableObjectNamespace {
    return {
      idFromName: (name: string) => this.idFromName(className, name),
      newUniqueId: () => this.newUniqueId(className),
      get: (id: DurableObjectId) => this.getStub(className, id),
    };
  }

  private idFromName(className: string, name: string): DurableObjectId {
    // Deterministic ID from class + name (matches Cloudflare behavior)
    const hash = new Bun.CryptoHasher("sha256")
      .update(`${className}:${name}`)
      .digest("hex");
    return { toString: () => hash, name, className };
  }

  private newUniqueId(className: string): DurableObjectId {
    const id = crypto.randomUUID().replace(/-/g, "");
    return { toString: () => id, className };
  }

  private getStub(className: string, id: DurableObjectId): DurableObjectStub {
    return {
      fetch: async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        return this.dispatch(className, id.toString(), request);
      },
      // RPC support could be added here
    };
  }

  private async dispatch(className: string, id: string, request: Request): Promise<Response> {
    const instance = await this.getOrCreate(className, id);
    
    // Enqueue request for sequential processing (actor model guarantee)
    return new Promise((resolve, reject) => {
      instance.requestQueue.push({
        resolve,
        reject,
        handler: () => instance.instance.fetch(request),
      });
      this.processQueue(instance);
    });
  }

  private async processQueue(instance: DOInstance) {
    if (instance.processing) return;
    instance.processing = true;

    while (instance.requestQueue.length > 0) {
      const { resolve, reject, handler } = instance.requestQueue.shift()!;
      try {
        const result = await handler();
        resolve(result);
      } catch (error) {
        reject(error);
      }
    }

    instance.processing = false;
    instance.lastAccessed = Date.now();
  }

  private async getOrCreate(className: string, id: string): Promise<DOInstance> {
    let instance = this.instances.get(id);
    if (instance) return instance;

    const Constructor = this.classRegistry.get(className);
    if (!Constructor) throw new Error(`Unknown DO class: ${className}`);

    // Each DO gets its own SQLite database file
    const dbPath = `${this.storageDir}/${className}/${id}.sqlite`;
    const storage = new DOStorage(dbPath);
    
    const state = {
      id: { toString: () => id, name: id },
      storage: storage,
      blockConcurrencyWhile: async (fn: () => Promise<void>) => { await fn(); },
      acceptWebSocket: (ws: WebSocket) => { /* register WS */ },
      getWebSockets: () => [] as WebSocket[],
      setAlarm: (time: number | Date) => { /* schedule alarm */ },
      deleteAlarm: () => { /* cancel alarm */ },
    };

    const obj = new Constructor(state, {}); // env populated with bindings
    
    instance = {
      id,
      className,
      instance: obj,
      storage,
      requestQueue: [],
      processing: false,
      lastAccessed: Date.now(),
      alarmTime: null,
      websockets: new Map(),
    };

    this.instances.set(id, instance);
    return instance;
  }

  // Evict idle instances to free memory
  evictIdle(maxIdleMs: number = 300_000) {
    const now = Date.now();
    for (const [id, instance] of this.instances) {
      if (now - instance.lastAccessed > maxIdleMs && 
          instance.requestQueue.length === 0 &&
          instance.websockets.size === 0) {
        instance.storage.close();
        this.instances.delete(id);
      }
    }
  }
}
```

```typescript
// durable-objects/src/storage.ts — Per-object durable storage (SQLite-backed)

import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";

class DOStorage {
  private db: Database;

  constructor(dbPath: string) {
    // Ensure directory exists
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value BLOB NOT NULL,
        created_at INTEGER DEFAULT (unixepoch())
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS alarms (
        id INTEGER PRIMARY KEY,
        scheduled_at INTEGER NOT NULL
      )
    `);
  }

  // KV-style operations (compatible with Cloudflare DO storage API)
  async get<T = unknown>(key: string): Promise<T | undefined> {
    const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(key) as any;
    return row ? JSON.parse(row.value) : undefined;
  }

  async get<T = unknown>(keys: string[]): Promise<Map<string, T>> {
    const result = new Map<string, T>();
    const placeholders = keys.map(() => "?").join(",");
    const rows = this.db.query(`SELECT key, value FROM kv WHERE key IN (${placeholders})`).all(...keys) as any[];
    for (const row of rows) {
      result.set(row.key, JSON.parse(row.value));
    }
    return result;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.db.run("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", [key, JSON.stringify(value)]);
  }

  async put<T>(entries: Record<string, T>): Promise<void> {
    const stmt = this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)");
    const tx = this.db.transaction(() => {
      for (const [key, value] of Object.entries(entries)) {
        stmt.run(key, JSON.stringify(value));
      }
    });
    tx();
  }

  async delete(key: string): Promise<boolean> {
    const result = this.db.run("DELETE FROM kv WHERE key = ?", [key]);
    return result.changes > 0;
  }

  async deleteAll(): Promise<void> {
    this.db.run("DELETE FROM kv");
  }

  async list(options?: { prefix?: string; limit?: number; start?: string; end?: string }): Promise<Map<string, any>> {
    let sql = "SELECT key, value FROM kv WHERE 1=1";
    const params: any[] = [];

    if (options?.prefix) {
      sql += " AND key LIKE ?";
      params.push(options.prefix + "%");
    }
    if (options?.start) {
      sql += " AND key >= ?";
      params.push(options.start);
    }
    if (options?.end) {
      sql += " AND key < ?";
      params.push(options.end);
    }
    sql += " ORDER BY key ASC";
    if (options?.limit) {
      sql += " LIMIT ?";
      params.push(options.limit);
    }

    const rows = this.db.query(sql).all(...params) as any[];
    const result = new Map();
    for (const row of rows) {
      result.set(row.key, JSON.parse(row.value));
    }
    return result;
  }

  async transaction<T>(fn: (txn: DOStorage) => Promise<T>): Promise<T> {
    // SQLite transactions via Bun
    return this.db.transaction(() => fn(this))();
  }

  // SQL API (for SQLite-backed DOs)
  sql = {
    exec: (query: string, ...params: any[]) => {
      return this.db.query(query).all(...params);
    },
  };

  close() {
    this.db.close();
  }
}
```

#### Alarm System

```typescript
// durable-objects/src/alarm-scheduler.ts

class AlarmScheduler {
  private timers = new Map<string, Timer>();
  private coordinator: DurableObjectCoordinator;
  private db: Database; // Persistent alarm storage

  constructor(coordinator: DurableObjectCoordinator, dbPath: string) {
    this.coordinator = coordinator;
    this.db = new Database(dbPath);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS alarms (
        object_id TEXT PRIMARY KEY,
        class_name TEXT NOT NULL,
        scheduled_at INTEGER NOT NULL
      )
    `);
    this.restoreAlarms(); // Restore persisted alarms on startup
  }

  schedule(className: string, objectId: string, time: Date | number) {
    const ms = typeof time === "number" ? time : time.getTime();
    const delay = Math.max(0, ms - Date.now());

    // Cancel existing alarm for this object
    this.cancel(objectId);

    // Persist
    this.db.run(
      "INSERT OR REPLACE INTO alarms (object_id, class_name, scheduled_at) VALUES (?, ?, ?)",
      [objectId, className, ms]
    );

    // Schedule in-memory timer
    const timer = setTimeout(async () => {
      this.timers.delete(objectId);
      this.db.run("DELETE FROM alarms WHERE object_id = ?", [objectId]);
      
      // Dispatch alarm to the DO instance
      const stub = this.coordinator.getNamespace(className)
        .get({ toString: () => objectId, className });
      
      // Alarms are delivered as a special internal request
      await stub.fetch(new Request("http://internal/alarm", { method: "POST" }));
    }, delay);

    this.timers.set(objectId, timer);
  }

  cancel(objectId: string) {
    const timer = this.timers.get(objectId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(objectId);
    }
    this.db.run("DELETE FROM alarms WHERE object_id = ?", [objectId]);
  }

  private restoreAlarms() {
    const rows = this.db.query("SELECT object_id, class_name, scheduled_at FROM alarms").all() as any[];
    for (const row of rows) {
      this.schedule(row.class_name, row.object_id, row.scheduled_at);
    }
  }
}
```

#### WebSocket Hibernation

Cloudflare's WebSocket Hibernation allows DOs to release memory while maintaining WebSocket connections. Our replica implements this by:
1. Storing WebSocket state (connected, last message) in SQLite
2. Closing the in-memory DO instance after idle timeout
3. Re-instantiating the DO when a new WebSocket message arrives
4. Re-attaching the WebSocket connection to the fresh instance

```typescript
// Simplified hibernation lifecycle:
// 1. Client connects via WebSocket → DO instance handles acceptWebSocket()
// 2. Idle period (no messages) → coordinator evicts DO from memory
// 3. WebSocket message arrives → coordinator re-creates DO instance
// 4. Message delivered to webSocketMessage() handler on fresh instance
// 5. DO reads persisted state from storage, processes message
```

---

### 5.3 R2 (Object Storage)

#### What Cloudflare Does

R2 is S3-compatible object storage with zero egress fees. It provides:
- **S3-compatible HTTP API** (`GET`, `PUT`, `DELETE`, `HEAD`, `LIST` objects)
- **Workers binding API** (`env.BUCKET.get()`, `.put()`, `.delete()`, `.list()`, `.head()`, `.createMultipartUpload()`)
- **Multipart upload** support for large objects
- **Conditional operations** (If-Match, If-None-Match, If-Modified-Since)
- **Custom metadata** on objects (Unicode-safe)
- **No egress fees** (key differentiator from AWS S3)

#### Replica Strategy

**Build the R2 storage engine in Zig** for maximum I/O performance. The storage engine uses the local filesystem as the backing store, with metadata in SQLite. Expose two interfaces:
1. **S3-compatible HTTP API** (Zig HTTP server) — for external tools, AWS SDKs
2. **Worker binding API** (Bun, via FFI to Zig) — for Worker scripts

#### Implementation

**Zig Storage Engine:**

```
storage/r2/
├── src/
│   ├── main.zig           # S3 HTTP API server
│   ├── engine.zig         # Core storage engine
│   ├── metadata.zig       # SQLite metadata store
│   ├── multipart.zig      # Multipart upload handling
│   ├── s3_compat.zig      # S3 XML response formatting
│   └── exports.zig        # C ABI exports for Bun FFI
├── build.zig
└── tests/
```

**Storage layout on disk:**

```
data/r2/
├── buckets.sqlite         # Bucket registry and metadata
└── {bucket-name}/
    ├── objects.sqlite      # Object metadata (key, size, etag, content-type, custom metadata)
    └── blobs/
        ├── {sha256-prefix}/
        │   └── {sha256-hash}   # Content-addressed blob storage
        └── multipart/
            └── {upload-id}/
                ├── parts.sqlite
                └── {part-number}
```

**Design decisions:**
- **Content-addressed storage:** Object data is stored by SHA-256 hash, enabling deduplication. The metadata SQLite database maps keys to blob hashes.
- **SQLite for metadata:** Each bucket has its own SQLite database for object metadata, enabling fast listing with prefix filtering and pagination.
- **mmap for reads:** Large blob reads use memory-mapped I/O for zero-copy streaming to clients.
- **io_uring for writes:** On Linux, writes use io_uring for async I/O without blocking the event loop.

**S3 API compatibility target:**

| S3 Operation | Support | Notes |
|-------------|---------|-------|
| GetObject | ✅ | Range requests, conditional gets |
| PutObject | ✅ | Up to 5GB single upload |
| DeleteObject | ✅ | |
| HeadObject | ✅ | |
| ListObjectsV2 | ✅ | Prefix, delimiter, continuation token |
| CreateMultipartUpload | ✅ | |
| UploadPart | ✅ | |
| CompleteMultipartUpload | ✅ | |
| AbortMultipartUpload | ✅ | |
| CopyObject | ✅ | Server-side copy |
| DeleteObjects | ✅ | Batch delete |
| GetBucketLocation | ✅ | Returns fixed region |
| ListBuckets | ✅ | |
| Object Tagging | ❌ | Not supported (same as CF R2) |

**Bun binding (Worker-facing API):**

```typescript
// runtime/src/bindings/r2.ts

import { platform } from "./ffi.ts";

export function createR2Binding(bucketName: string): R2Bucket {
  return {
    async head(key: string): Promise<R2Object | null> {
      // Call Zig via FFI for metadata lookup
      const meta = platform.r2_head(bucketName, key);
      return meta ? toR2Object(meta) : null;
    },

    async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
      // For small objects, read via FFI buffer
      // For large objects, get fd and create ReadableStream
      const result = platform.r2_get(bucketName, key);
      if (!result) return null;
      
      return {
        ...toR2Object(result.meta),
        body: result.stream, // ReadableStream backed by fd
        arrayBuffer: () => Bun.readableStreamToArrayBuffer(result.stream),
        text: () => Bun.readableStreamToText(result.stream),
        json: () => result.stream.then(t => JSON.parse(t)),
        blob: () => new Blob([result.stream]),
      };
    },

    async put(key: string, value: ReadableStream | ArrayBuffer | string | Blob, options?: R2PutOptions): Promise<R2Object> {
      const data = value instanceof ReadableStream 
        ? await Bun.readableStreamToArrayBuffer(value)
        : typeof value === "string" 
          ? new TextEncoder().encode(value)
          : value instanceof Blob
            ? await value.arrayBuffer()
            : value;

      const meta = platform.r2_put(bucketName, key, data, options?.httpMetadata, options?.customMetadata);
      return toR2Object(meta);
    },

    async delete(keys: string | string[]): Promise<void> {
      const keyList = Array.isArray(keys) ? keys : [keys];
      for (const key of keyList) {
        platform.r2_delete(bucketName, key);
      }
    },

    async list(options?: R2ListOptions): Promise<R2Objects> {
      const result = platform.r2_list(bucketName, options?.prefix, options?.cursor, options?.limit ?? 1000);
      return {
        objects: result.objects.map(toR2Object),
        truncated: result.truncated,
        cursor: result.cursor,
        delimitedPrefixes: result.prefixes,
      };
    },

    createMultipartUpload(key: string, options?: R2MultipartOptions): Promise<R2MultipartUpload> {
      const uploadId = platform.r2_create_multipart(bucketName, key, options);
      return {
        uploadId,
        key,
        uploadPart: (partNumber: number, value: ArrayBuffer) =>
          platform.r2_upload_part(bucketName, key, uploadId, partNumber, value),
        complete: (parts: R2UploadedPart[]) =>
          platform.r2_complete_multipart(bucketName, key, uploadId, parts),
        abort: () => platform.r2_abort_multipart(bucketName, key, uploadId),
      };
    },
  };
}
```

---

### 5.4 D1 (Relational Database)

#### What Cloudflare Does

D1 is a managed SQLite database service. Each D1 database is a SQLite file managed by Cloudflare, accessible from Workers via a binding API. Key characteristics:
- **SQLite engine** with full SQL dialect support
- **API:** `prepare(sql)` → `.bind(params)` → `.run()` / `.all()` / `.first()` / `.raw()`
- **`batch()`** for atomic multi-statement transactions
- **Read replicas** with eventual consistency and Sessions API for sequential consistency
- **10GB max database size**, 2MB max row size
- **Time Travel** for point-in-time recovery

#### Replica Strategy

**Use Bun's native `bun:sqlite` module directly.** Since D1 is literally SQLite, and Bun has the fastest SQLite bindings in the JS ecosystem (3-6x faster than better-sqlite3), this is the most natural mapping. We build the D1 binding API wrapper on top of `bun:sqlite`.

#### Implementation

```typescript
// storage/d1/src/binding.ts — D1 Worker binding implementation

import { Database } from "bun:sqlite";

interface D1Meta {
  duration: number;
  rows_read: number;
  rows_written: number;
  changes: number;
  last_row_id: number;
  changed_db: boolean;
  size_after: number;
}

export function createD1Binding(databaseId: string): D1Database {
  const dbPath = `data/d1/${databaseId}.sqlite`;
  const db = new Database(dbPath);
  
  // Match Cloudflare D1 pragmas
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA synchronous=NORMAL");
  db.run("PRAGMA foreign_keys=ON");
  db.run("PRAGMA busy_timeout=5000");

  return {
    prepare(sql: string): D1PreparedStatement {
      return new D1PreparedStatementImpl(db, sql);
    },

    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      const tx = db.transaction(() => {
        for (const stmt of statements) {
          results.push((stmt as D1PreparedStatementImpl).executeAll());
        }
      });
      tx();
      return results;
    },

    async exec(sql: string): Promise<D1ExecResult> {
      const start = performance.now();
      db.run(sql);
      return {
        count: 1,
        duration: performance.now() - start,
      };
    },

    dump(): Promise<ArrayBuffer> {
      return Bun.file(dbPath).arrayBuffer();
    },
  };
}

class D1PreparedStatementImpl implements D1PreparedStatement {
  private db: Database;
  private sql: string;
  private params: any[] = [];

  constructor(db: Database, sql: string) {
    this.db = db;
    this.sql = sql;
  }

  bind(...values: any[]): D1PreparedStatement {
    this.params = values;
    return this;
  }

  async run<T = unknown>(): Promise<D1Result<T>> {
    const start = performance.now();
    const stmt = this.db.prepare(this.sql);
    const result = stmt.run(...this.params);
    return {
      results: [] as T[],
      success: true,
      meta: {
        duration: performance.now() - start,
        changes: result.changes,
        last_row_id: result.lastInsertRowid as number,
        rows_read: 0,
        rows_written: result.changes,
        changed_db: result.changes > 0,
        size_after: 0,
      },
    };
  }

  async all<T = unknown>(): Promise<D1Result<T>> {
    const start = performance.now();
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...this.params) as T[];
    return {
      results: rows,
      success: true,
      meta: {
        duration: performance.now() - start,
        rows_read: rows.length,
        rows_written: 0,
        changes: 0,
        last_row_id: 0,
        changed_db: false,
        size_after: 0,
      },
    };
  }

  async first<T = unknown>(column?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.params) as any;
    if (!row) return null;
    return column ? row[column] : row;
  }

  async raw<T = unknown>(): Promise<T[][]> {
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.values(...this.params);
    return rows as T[][];
  }

  executeAll<T = unknown>(): D1Result<T> {
    const start = performance.now();
    const stmt = this.db.prepare(this.sql);
    
    // Detect if this is a read or write query
    const isWrite = /^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)/i.test(this.sql);
    
    if (isWrite) {
      const result = stmt.run(...this.params);
      return {
        results: [] as T[],
        success: true,
        meta: {
          duration: performance.now() - start,
          changes: result.changes,
          last_row_id: result.lastInsertRowid as number,
          rows_read: 0,
          rows_written: result.changes,
          changed_db: result.changes > 0,
          size_after: 0,
        },
      };
    } else {
      const rows = stmt.all(...this.params) as T[];
      return {
        results: rows,
        success: true,
        meta: {
          duration: performance.now() - start,
          rows_read: rows.length,
          rows_written: 0,
          changes: 0,
          last_row_id: 0,
          changed_db: false,
          size_after: 0,
        },
      };
    }
  }
}
```

---

### 5.5 KV (Key-Value Store)

#### What Cloudflare Does

Workers KV is an eventually-consistent, globally distributed key-value store optimized for **read-heavy workloads** with sub-5ms reads at the edge. Key characteristics:
- **Eventually consistent** (up to 60s propagation for global reads)
- **API:** `get()`, `put()`, `delete()`, `list()`, `getWithMetadata()`
- **Value size:** Up to 25MB per value
- **Key size:** Up to 512 bytes
- **Metadata:** Up to 1KB per key-value pair
- **TTL support** via `expirationTtl` parameter
- **Caching:** Hot reads in sub-5ms via edge caching

#### Replica Strategy

**Build the KV storage engine in Zig** with SQLite as the backing store. Since we're single-node, the "eventually consistent" model simplifies to **strongly consistent** (no replication lag). We still implement TTL expiry and the full API surface.

The Zig engine handles storage, TTL expiry (background sweep), and provides C ABI exports. The Bun binding layer wraps FFI calls into the familiar KV API.

#### Implementation

**Zig KV Engine (conceptual structure):**

```
storage/kv/
├── src/
│   ├── engine.zig        # Core KV operations backed by SQLite
│   ├── ttl.zig           # TTL expiry background thread
│   ├── exports.zig       # C ABI for Bun FFI
│   └── cache.zig         # In-memory LRU cache layer
├── build.zig
└── tests/
```

**SQLite schema per namespace:**

```sql
CREATE TABLE IF NOT EXISTS kv_entries (
    key       TEXT    PRIMARY KEY,
    value     BLOB    NOT NULL,
    metadata  TEXT,                        -- JSON metadata
    expires_at INTEGER,                    -- Unix timestamp, NULL = no expiry
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_kv_expires ON kv_entries(expires_at) 
    WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kv_key_prefix ON kv_entries(key);
```

**Bun binding:**

```typescript
// runtime/src/bindings/kv.ts

import { platform } from "./ffi.ts";

export function createKVBinding(namespaceId: string): KVNamespace {
  return {
    async get(key: string, options?: KVGetOptions): Promise<string | ArrayBuffer | ReadableStream | null> {
      const type = options?.type ?? (typeof options === "string" ? options : "text");
      const result = platform.kv_get(namespaceId, key);
      if (!result) return null;

      switch (type) {
        case "text":        return new TextDecoder().decode(result);
        case "json":        return JSON.parse(new TextDecoder().decode(result));
        case "arrayBuffer": return result;
        case "stream":      return new ReadableStream({ start(c) { c.enqueue(result); c.close(); } });
        default:            return new TextDecoder().decode(result);
      }
    },

    async getWithMetadata<T = unknown>(key: string, options?: KVGetOptions): Promise<KVGetWithMetadataResult<T>> {
      const result = platform.kv_get_with_metadata(namespaceId, key);
      if (!result) return { value: null, metadata: null };
      return {
        value: new TextDecoder().decode(result.value),
        metadata: result.metadata ? JSON.parse(result.metadata) : null,
      };
    },

    async put(key: string, value: string | ArrayBuffer | ReadableStream, options?: KVPutOptions): Promise<void> {
      const data = typeof value === "string" 
        ? new TextEncoder().encode(value) 
        : value instanceof ReadableStream 
          ? await Bun.readableStreamToArrayBuffer(value)
          : value;

      const ttl = options?.expirationTtl ?? 0;
      const expiration = options?.expiration ?? 0;
      const metadata = options?.metadata ? JSON.stringify(options.metadata) : null;

      platform.kv_put(namespaceId, key, data, ttl, expiration, metadata);
    },

    async delete(key: string): Promise<void> {
      platform.kv_delete(namespaceId, key);
    },

    async list(options?: KVListOptions): Promise<KVListResult> {
      const result = platform.kv_list(
        namespaceId,
        options?.prefix ?? "",
        options?.cursor ?? "",
        options?.limit ?? 1000
      );

      return {
        keys: result.keys.map((k: any) => ({
          name: k.key,
          expiration: k.expires_at,
          metadata: k.metadata ? JSON.parse(k.metadata) : undefined,
        })),
        list_complete: !result.has_more,
        cursor: result.cursor,
      };
    },
  };
}
```

**TTL Expiry (Zig background thread):**
- A dedicated thread runs every 30 seconds
- Executes: `DELETE FROM kv_entries WHERE expires_at IS NOT NULL AND expires_at <= unixepoch()`
- Batched deletes to avoid blocking writes (1000 rows per batch)

---

### 5.6 Queues (Async Messaging)

#### What Cloudflare Does

Cloudflare Queues provides a durable message queue with producer/consumer model:
- **Producers** send messages via `env.QUEUE.send()` or `env.QUEUE.sendBatch()`
- **Consumers** receive `MessageBatch` objects via a `queue()` handler
- **Push consumers** (Worker invoked by queue) or **Pull consumers** (HTTP polling)
- **Auto-scaling** concurrency based on backlog depth
- **At-least-once delivery** with retry logic
- **Batched delivery** (up to 10 messages per batch, 5-second delivery window)

#### Replica Strategy

**Build the queue broker in Zig** with SQLite for message persistence. The broker handles message storage, delivery scheduling, acknowledgment, retry, and dead-letter routing. Consumer dispatch is handled by Bun (since consumers are Worker scripts).

#### Implementation

**Zig Queue Broker schema:**

```sql
CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_name  TEXT    NOT NULL,
    body        BLOB   NOT NULL,
    content_type TEXT   DEFAULT 'application/json',
    enqueued_at INTEGER DEFAULT (unixepoch()),
    visible_at  INTEGER DEFAULT (unixepoch()),  -- For delayed delivery / retry backoff
    attempts    INTEGER DEFAULT 0,
    max_retries INTEGER DEFAULT 3,
    status      TEXT    DEFAULT 'pending',       -- pending, processing, acked, dead
    UNIQUE(id, queue_name)
);

CREATE INDEX idx_msg_delivery ON messages(queue_name, status, visible_at);

CREATE TABLE IF NOT EXISTS dead_letters (
    id            INTEGER PRIMARY KEY,
    queue_name    TEXT NOT NULL,
    body          BLOB NOT NULL,
    error_message TEXT,
    dead_at       INTEGER DEFAULT (unixepoch())
);
```

**Delivery loop (Zig, conceptual):**

```
Every 1 second (or when notified of new messages):
  1. SELECT up to {batch_size} messages WHERE status = 'pending' 
     AND visible_at <= now() ORDER BY id ASC
  2. Mark selected messages as status = 'processing'
  3. Deliver batch to consumer (via Unix socket to Bun process)
  4. On consumer ACK: DELETE messages
  5. On consumer NACK/timeout:
     - Increment attempts
     - If attempts >= max_retries: move to dead_letters, set status = 'dead'
     - Else: set status = 'pending', visible_at = now() + backoff(attempts)
```

**Bun producer binding:**

```typescript
// runtime/src/bindings/queue.ts

export function createQueueBinding(queueName: string): Queue {
  return {
    async send(message: any, options?: QueueSendOptions): Promise<void> {
      const body = typeof message === "string" 
        ? message 
        : JSON.stringify(message);
      
      platform.queue_send(queueName, body, options?.contentType ?? "application/json");
    },

    async sendBatch(messages: Iterable<MessageSendRequest>): Promise<void> {
      const batch = Array.from(messages).map(m => ({
        body: typeof m.body === "string" ? m.body : JSON.stringify(m.body),
        contentType: m.contentType ?? "application/json",
      }));
      
      platform.queue_send_batch(queueName, JSON.stringify(batch));
    },
  };
}
```

**Bun consumer handler (invoked by broker):**

```typescript
// runtime/src/queue-consumer.ts — Receives batches from Zig broker

import { createServer } from "net"; // Unix socket server

const consumer = createServer((socket) => {
  socket.on("data", async (data) => {
    const batch = JSON.parse(data.toString());
    
    // Find the Worker with a queue() handler for this queue
    const worker = findConsumerWorker(batch.queueName);
    
    const messageBatch = {
      queue: batch.queueName,
      messages: batch.messages.map((m: any) => ({
        id: m.id,
        timestamp: new Date(m.enqueued_at * 1000),
        body: JSON.parse(m.body),
        ack: () => { /* mark for ack */ },
        retry: () => { /* mark for retry */ },
      })),
      ackAll: () => { /* ack entire batch */ },
      retryAll: () => { /* retry entire batch */ },
    };

    try {
      await worker.queue(messageBatch);
      socket.write(JSON.stringify({ status: "acked", ids: batch.messages.map((m: any) => m.id) }));
    } catch (error) {
      socket.write(JSON.stringify({ status: "nacked", error: error.message }));
    }
  });
});

consumer.listen("/tmp/queue-consumer.sock");
```

---

### 5.7 Workers AI (Inference)

#### What Cloudflare Does

Workers AI provides inference access to 50+ AI models via:
- **Worker binding:** `env.AI.run(model, payload)` — runs models on Cloudflare's GPU fleet
- **REST API:** `POST /accounts/{id}/ai/run/{model}` — HTTP endpoint
- **Model types:** LLMs (Llama, Mistral), embeddings (BGE), image generation, speech, translation
- **Streaming:** Server-Sent Events for streamed LLM responses

#### Replica Strategy

**Workers AI is a proxy layer, not a model hosting layer.** We don't run GPU inference ourselves. Instead, we build a **model routing proxy in Bun** that:
1. Accepts the same `env.AI.run(model, payload)` API
2. Routes to upstream providers (OpenAI, Anthropic, Ollama, local models)
3. Maps Cloudflare model names to provider-specific endpoints
4. Supports streaming via SSE

This is the one service where "build ourselves" means building the **routing and API translation layer**, not the inference engine.

#### Implementation

```typescript
// ai/src/workers-ai.ts — Workers AI replica (model routing proxy)

interface ModelProvider {
  name: string;
  baseUrl: string;
  apiKeyEnvVar: string;
  models: Map<string, string>; // cf model name → provider model name
}

const providers: ModelProvider[] = [
  {
    name: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnvVar: "OPENAI_API_KEY",
    models: new Map([
      ["@cf/meta/llama-3.1-8b-instruct", "gpt-4o-mini"], // fallback mapping
    ]),
  },
  {
    name: "ollama",
    baseUrl: "http://localhost:11434",
    apiKeyEnvVar: "",
    models: new Map([
      ["@cf/meta/llama-3.1-8b-instruct", "llama3.1:8b"],
      ["@cf/meta/llama-4-scout-17b-16e-instruct", "llama4:scout"],
    ]),
  },
];

export function createAIBinding(): AI {
  return {
    async run(model: string, inputs: any, options?: AIOptions): Promise<any> {
      const provider = findProvider(model);
      
      if (isTextGenerationModel(model)) {
        return runTextGeneration(provider, model, inputs, options);
      } else if (isEmbeddingModel(model)) {
        return runEmbedding(provider, model, inputs);
      } else if (isImageModel(model)) {
        return runImageGeneration(provider, model, inputs);
      }
      
      throw new Error(`Unsupported model: ${model}`);
    },
  };
}

async function runTextGeneration(provider: ModelProvider, model: string, inputs: any, options?: AIOptions) {
  const providerModel = provider.models.get(model) ?? model;
  
  // Translate Cloudflare AI format to OpenAI-compatible format
  const messages = inputs.messages ?? [{ role: "user", content: inputs.prompt }];
  
  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(provider.apiKeyEnvVar ? { "Authorization": `Bearer ${process.env[provider.apiKeyEnvVar]}` } : {}),
    },
    body: JSON.stringify({
      model: providerModel,
      messages,
      stream: options?.stream ?? false,
      max_tokens: inputs.max_tokens,
      temperature: inputs.temperature,
    }),
  });

  if (options?.stream) {
    // Return SSE stream (compatible with Cloudflare AI streaming format)
    return response.body;
  }

  const result = await response.json();
  return {
    response: result.choices?.[0]?.message?.content ?? "",
    usage: result.usage,
  };
}

async function runEmbedding(provider: ModelProvider, model: string, inputs: any) {
  const providerModel = provider.models.get(model) ?? model;
  const text = Array.isArray(inputs.text) ? inputs.text : [inputs.text];

  const response = await fetch(`${provider.baseUrl}/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(provider.apiKeyEnvVar ? { "Authorization": `Bearer ${process.env[provider.apiKeyEnvVar]}` } : {}),
    },
    body: JSON.stringify({ model: providerModel, input: text }),
  });

  const result = await response.json() as any;
  return {
    data: result.data.map((d: any) => d.embedding),
    shape: [result.data.length, result.data[0]?.embedding?.length ?? 0],
  };
}
```

---

### 5.8 Vectorize (Vector Database)

#### What Cloudflare Does

Vectorize is a globally distributed vector database for storing embeddings and performing similarity search:
- **API:** insert, query (similarity search), upsert, delete by ID
- **Metadata:** string, number, boolean types on each vector
- **Distance metrics:** cosine, euclidean, dot product
- **Integration:** Direct pipeline from Workers AI embeddings → Vectorize storage

#### Replica Strategy

**Build the HNSW (Hierarchical Navigable Small World) index in Zig** for high-performance approximate nearest neighbor (ANN) search. Metadata is stored in SQLite. The Bun binding provides the developer-facing API.

**Why build the index in Zig:** Vector similarity search is CPU-bound, SIMD-optimized math. Zig provides:
- Direct SIMD intrinsics (`@Vector` types)
- No GC pauses during search
- Memory-mapped index files for fast loading
- C ABI export for Bun FFI

We use an existing open-source HNSW implementation in C (e.g., `hnswlib`) linked via Zig's C interop, or implement a simplified HNSW directly in Zig.

#### Implementation

**Zig Vector Index (conceptual):**

```
storage/vectorize/
├── src/
│   ├── hnsw.zig          # HNSW graph construction and search
│   ├── distance.zig      # SIMD-optimized distance functions (cosine, L2, dot)
│   ├── index.zig         # Index lifecycle (create, load, save, compact)
│   ├── metadata.zig      # SQLite metadata storage
│   └── exports.zig       # C ABI for Bun FFI
├── build.zig
└── tests/
```

**SQLite metadata schema:**

```sql
CREATE TABLE IF NOT EXISTS vectors (
    id        INTEGER PRIMARY KEY,
    external_id TEXT UNIQUE,         -- User-provided ID
    namespace TEXT DEFAULT '',
    metadata  TEXT,                   -- JSON metadata
    created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS index_config (
    name       TEXT PRIMARY KEY,
    dimensions INTEGER NOT NULL,
    metric     TEXT NOT NULL DEFAULT 'cosine',  -- cosine | euclidean | dot
    ef_construction INTEGER DEFAULT 200,
    m          INTEGER DEFAULT 16               -- HNSW parameter
);
```

**Bun binding:**

```typescript
// runtime/src/bindings/vectorize.ts

export function createVectorizeBinding(indexName: string): VectorizeIndex {
  return {
    async insert(vectors: VectorizeVector[]): Promise<VectorizeMutationResult> {
      for (const vec of vectors) {
        platform.vec_upsert(indexName, vec.id, vec.values, vec.metadata);
      }
      return { count: vectors.length, ids: vectors.map(v => v.id) };
    },

    async upsert(vectors: VectorizeVector[]): Promise<VectorizeMutationResult> {
      return this.insert(vectors); // Upsert = insert with overwrite
    },

    async query(vector: number[], options?: VectorizeQueryOptions): Promise<VectorizeMatches> {
      const topK = options?.topK ?? 10;
      const results = platform.vec_query(indexName, new Float32Array(vector), topK);
      
      return {
        count: results.length,
        matches: results.map((r: any) => ({
          id: r.id,
          score: r.score,
          metadata: options?.returnMetadata ? r.metadata : undefined,
          values: options?.returnValues ? r.values : undefined,
        })),
      };
    },

    async getByIds(ids: string[]): Promise<VectorizeVector[]> {
      return ids.map(id => platform.vec_get(indexName, id)).filter(Boolean);
    },

    async deleteByIds(ids: string[]): Promise<VectorizeMutationResult> {
      for (const id of ids) {
        platform.vec_delete(indexName, id);
      }
      return { count: ids.length, ids };
    },

    async describe(): Promise<VectorizeIndexInfo> {
      return platform.vec_describe(indexName);
    },
  };
}
```

---

### 5.9 AI Gateway (Proxy Layer)

#### What Cloudflare Does

AI Gateway is a proxy between your application and AI providers that adds:
- **Analytics:** Token usage, latency, error rates per request
- **Caching:** Cache identical prompts/responses to reduce costs and latency
- **Rate limiting:** Throttle requests per user/API key
- **Logging:** Full request/response logging for debugging
- **Fallback:** Route to backup providers on failure
- **Universal endpoint:** Single API endpoint that routes to any provider

#### Replica Strategy

**Build AI Gateway as a Bun HTTP proxy server.** This is a request-level middleware pipeline — a natural fit for Bun's HTTP server with its 110K req/s throughput. No Zig needed since the bottleneck is upstream provider latency, not local processing.

#### Implementation

```typescript
// ai-gateway/src/gateway.ts

import { Database } from "bun:sqlite";

interface GatewayConfig {
  providers: ProviderConfig[];
  caching: { enabled: boolean; ttlSeconds: number };
  rateLimit: { requestsPerMinute: number };
  logging: { enabled: boolean };
  fallback: { enabled: boolean; providers: string[] };
}

interface ProviderConfig {
  name: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
}

class AIGateway {
  private db: Database;
  private cache: Map<string, { response: any; expiresAt: number }> = new Map();
  private requestCounts: Map<string, { count: number; windowStart: number }> = new Map();
  private config: GatewayConfig;

  constructor(config: GatewayConfig, dbPath: string) {
    this.config = config;
    this.db = new Database(dbPath);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS request_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER DEFAULT (unixepoch()),
        provider TEXT,
        model TEXT,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        latency_ms REAL,
        status INTEGER,
        cached BOOLEAN DEFAULT FALSE,
        error TEXT
      )
    `);
  }

  async proxy(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = await request.json();
    
    // Rate limiting
    const clientId = request.headers.get("x-api-key") ?? "anonymous";
    if (this.isRateLimited(clientId)) {
      return new Response(JSON.stringify({ error: "Rate limit exceeded" }), { 
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Cache check
    if (this.config.caching.enabled) {
      const cacheKey = this.computeCacheKey(body);
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        this.logRequest(body.model, "cache", 0, 200, true);
        return Response.json(cached.response);
      }
    }

    // Provider routing with fallback
    const providers = this.config.fallback.enabled 
      ? this.config.fallback.providers 
      : [this.resolveProvider(body.model)];

    for (const providerName of providers) {
      const provider = this.config.providers.find(p => p.name === providerName);
      if (!provider) continue;

      try {
        const start = performance.now();
        const response = await fetch(`${provider.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${provider.apiKey}`,
          },
          body: JSON.stringify(body),
        });

        const latency = performance.now() - start;
        const result = await response.json();

        // Log
        this.logRequest(body.model, providerName, latency, response.status, false, result);

        // Cache
        if (this.config.caching.enabled && response.ok) {
          const cacheKey = this.computeCacheKey(body);
          this.cache.set(cacheKey, {
            response: result,
            expiresAt: Date.now() + (this.config.caching.ttlSeconds * 1000),
          });
        }

        return Response.json(result, { status: response.status });
      } catch (error) {
        // Try next provider on failure
        continue;
      }
    }

    return Response.json({ error: "All providers failed" }, { status: 502 });
  }

  private computeCacheKey(body: any): string {
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(JSON.stringify({ model: body.model, messages: body.messages, temperature: body.temperature }));
    return hasher.digest("hex");
  }

  private isRateLimited(clientId: string): boolean {
    const now = Date.now();
    const window = this.requestCounts.get(clientId);
    if (!window || now - window.windowStart > 60_000) {
      this.requestCounts.set(clientId, { count: 1, windowStart: now });
      return false;
    }
    window.count++;
    return window.count > this.config.rateLimit.requestsPerMinute;
  }

  private logRequest(model: string, provider: string, latency: number, status: number, cached: boolean, result?: any) {
    if (!this.config.logging.enabled) return;
    this.db.run(
      `INSERT INTO request_log (provider, model, prompt_tokens, completion_tokens, total_tokens, latency_ms, status, cached)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [provider, model, result?.usage?.prompt_tokens ?? 0, result?.usage?.completion_tokens ?? 0,
       result?.usage?.total_tokens ?? 0, latency, status, cached]
    );
  }
}
```

---

### 5.10 Browser Rendering

#### What Cloudflare Does

Browser Rendering provides headless Chrome instances on Cloudflare's edge:
- **Quick Actions (REST):** `/screenshot`, `/pdf`, `/content`, `/markdown`, `/scrape`, `/crawl`, `/links`, `/json`
- **Browser Sessions:** Full Puppeteer/Playwright control via CDP (Chrome DevTools Protocol)
- **@cloudflare/puppeteer:** Modified Puppeteer that connects to Cloudflare's browser pool
- **Session management:** Reuse browser instances across requests

#### Replica Strategy

**Run a local Chrome/Chromium instance pool managed by Bun.** Use `puppeteer-core` connected to locally managed Chrome processes. This replaces Cloudflare's globally distributed browser pool with a local one. Bun handles the HTTP Quick Actions endpoints and CDP session management.

#### Implementation

```typescript
// browser/src/browser-pool.ts

import puppeteer, { Browser, Page } from "puppeteer-core";

class BrowserPool {
  private browsers: Browser[] = [];
  private maxBrowsers: number;
  private chromePath: string;
  private available: Browser[] = [];

  constructor(maxBrowsers: number = 4, chromePath?: string) {
    this.maxBrowsers = maxBrowsers;
    this.chromePath = chromePath ?? this.findChrome();
  }

  private findChrome(): string {
    // Search common Chrome/Chromium locations
    const paths = [
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ];
    for (const p of paths) {
      if (Bun.file(p).size > 0) return p;
    }
    throw new Error("Chrome/Chromium not found. Install with: sudo dnf install chromium");
  }

  async acquire(): Promise<Browser> {
    if (this.available.length > 0) {
      return this.available.pop()!;
    }

    if (this.browsers.length < this.maxBrowsers) {
      const browser = await puppeteer.launch({
        executablePath: this.chromePath,
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--single-process",
        ],
      });
      this.browsers.push(browser);
      return browser;
    }

    // Wait for a browser to become available
    return new Promise((resolve) => {
      const check = setInterval(() => {
        if (this.available.length > 0) {
          clearInterval(check);
          resolve(this.available.pop()!);
        }
      }, 100);
    });
  }

  release(browser: Browser) {
    this.available.push(browser);
  }

  async shutdown() {
    for (const browser of this.browsers) {
      await browser.close();
    }
  }
}

// Quick Actions HTTP Server
const pool = new BrowserPool();

export const browserServer = Bun.serve({
  port: 8787,
  routes: {
    "/screenshot": {
      POST: async (req) => {
        const { url, viewport, fullPage, type = "png" } = await req.json();
        const browser = await pool.acquire();
        try {
          const page = await browser.newPage();
          if (viewport) await page.setViewport(viewport);
          await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
          const screenshot = await page.screenshot({ fullPage, type });
          await page.close();
          return new Response(screenshot, {
            headers: { "Content-Type": `image/${type}` },
          });
        } finally {
          pool.release(browser);
        }
      },
    },

    "/pdf": {
      POST: async (req) => {
        const { url, format = "A4", printBackground = true } = await req.json();
        const browser = await pool.acquire();
        try {
          const page = await browser.newPage();
          await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
          const pdf = await page.pdf({ format, printBackground });
          await page.close();
          return new Response(pdf, {
            headers: { "Content-Type": "application/pdf" },
          });
        } finally {
          pool.release(browser);
        }
      },
    },

    "/content": {
      POST: async (req) => {
        const { url } = await req.json();
        const browser = await pool.acquire();
        try {
          const page = await browser.newPage();
          await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
          const content = await page.content();
          await page.close();
          return new Response(content, {
            headers: { "Content-Type": "text/html" },
          });
        } finally {
          pool.release(browser);
        }
      },
    },

    "/scrape": {
      POST: async (req) => {
        const { url, selectors } = await req.json();
        const browser = await pool.acquire();
        try {
          const page = await browser.newPage();
          await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
          
          const results: Record<string, string[]> = {};
          for (const [name, selector] of Object.entries(selectors as Record<string, string>)) {
            results[name] = await page.$$eval(selector, els => els.map(el => el.textContent?.trim() ?? ""));
          }
          await page.close();
          return Response.json(results);
        } finally {
          pool.release(browser);
        }
      },
    },

    "/markdown": {
      POST: async (req) => {
        const { url } = await req.json();
        const browser = await pool.acquire();
        try {
          const page = await browser.newPage();
          await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
          // Use Readability-style extraction + markdown conversion
          const markdown = await page.evaluate(() => {
            // Simplified: extract body text
            return document.body.innerText;
          });
          await page.close();
          return new Response(markdown, { headers: { "Content-Type": "text/markdown" } });
        } finally {
          pool.release(browser);
        }
      },
    },
  },
});
```

**Worker binding (for use from Worker scripts):**

```typescript
// runtime/src/bindings/browser.ts

export function createBrowserBinding(): BrowserBinding {
  return {
    async screenshot(url: string, options?: ScreenshotOptions): Promise<ArrayBuffer> {
      const res = await fetch("http://localhost:8787/screenshot", {
        method: "POST",
        body: JSON.stringify({ url, ...options }),
      });
      return res.arrayBuffer();
    },

    async pdf(url: string, options?: PDFOptions): Promise<ArrayBuffer> {
      const res = await fetch("http://localhost:8787/pdf", {
        method: "POST",
        body: JSON.stringify({ url, ...options }),
      });
      return res.arrayBuffer();
    },

    async content(url: string): Promise<string> {
      const res = await fetch("http://localhost:8787/content", {
        method: "POST",
        body: JSON.stringify({ url }),
      });
      return res.text();
    },

    async scrape(url: string, selectors: Record<string, string>): Promise<Record<string, string[]>> {
      const res = await fetch("http://localhost:8787/scrape", {
        method: "POST",
        body: JSON.stringify({ url, selectors }),
      });
      return res.json();
    },
  };
}
```

---

### 5.11 Pages / Workers Assets (Static Frontend)

#### What Cloudflare Does

Static asset serving with:
- **Automatic deployment** from build output directory
- **Global caching** with tiered cache
- **Functions** for dynamic server-side logic alongside static files
- **Asset-first routing:** Static files served without invoking Worker; fallback to Worker if no match
- **Preview deployments** for pull requests

#### Replica Strategy

**Build the static asset server in Zig** for maximum file-serving throughput. Zig's `sendfile()`/io_uring capabilities can serve static files with zero-copy I/O. The deploy pipeline and Functions integration are handled in Bun.

#### Implementation

**Zig static file server (integrated into gateway):**

The gateway layer (Zig HTTP server) handles static asset requests by:
1. Checking if the request path matches a file in the configured assets directory
2. If yes: serve the file directly with appropriate `Content-Type`, `Cache-Control`, `ETag` headers
3. If no: forward the request to the Bun Worker runtime

```
Static asset serving flow:
  Request → Zig Gateway
    → Path matches file in assets/?
      → Yes: Serve file (sendfile, mmap, gzip if accepted)
      → No: Forward to Bun Worker (Functions/Pages Functions)
```

**Content negotiation and caching:**

```
Headers set by Zig for static assets:
  Content-Type:     derived from file extension (MIME type table)
  Content-Length:    file size
  ETag:             SHA-256 of file content (computed on deploy, cached)
  Cache-Control:    public, max-age=31536000, immutable (for hashed assets)
                    public, max-age=0, must-revalidate (for HTML)
  Content-Encoding: gzip (if client accepts and pre-compressed version exists)
  Last-Modified:    file modification time
```

**Deploy pipeline (Bun):**

```typescript
// platform/src/deploy.ts — Asset deployment

import * as fs from "fs";
import * as path from "path";
import { Glob } from "bun";

interface DeployConfig {
  assetsDir: string;      // Source directory (e.g., ./dist)
  targetDir: string;      // Deployment target
  functionsDir?: string;  // Optional Pages Functions directory
}

async function deploy(config: DeployConfig) {
  // 1. Copy static assets to serving directory
  const glob = new Glob("**/*");
  for await (const file of glob.scan(config.assetsDir)) {
    const src = path.join(config.assetsDir, file);
    const dst = path.join(config.targetDir, file);
    
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    
    // Pre-compress with gzip for text assets
    if (/\.(html|css|js|json|svg|xml|txt)$/.test(file)) {
      const content = fs.readFileSync(src);
      const compressed = Bun.gzipSync(content);
      fs.writeFileSync(dst + ".gz", compressed);
    }
  }

  // 2. Compute ETags manifest
  const manifest: Record<string, string> = {};
  for await (const file of glob.scan(config.targetDir)) {
    if (file.endsWith(".gz")) continue;
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(fs.readFileSync(path.join(config.targetDir, file)));
    manifest[file] = hasher.digest("hex").slice(0, 16);
  }
  fs.writeFileSync(
    path.join(config.targetDir, "_manifest.json"),
    JSON.stringify(manifest)
  );

  // 3. If Functions directory exists, deploy as Worker scripts
  if (config.functionsDir) {
    // Pages Functions are just Worker scripts with file-system routing
    // /functions/api/hello.ts → handles GET /api/hello
    // This integrates with the Workers Runtime (section 5.1)
  }
}
```

---

### 5.12 MCP (Model Context Protocol)

#### What Cloudflare Does

Cloudflare provides a managed MCP infrastructure:
- **15 managed MCP servers** for accessing Cloudflare services
- **OAuth 2.1 authorization** via `workers-oauth-provider` library
- **Durable Object backing** for stateful MCP sessions
- **Streamable HTTP transport** for remote MCP connections
- **Tool, Resource, and Prompt** primitives per MCP spec
- **Code Mode** for universal API access via `search()` and `execute()` tools

#### Replica Strategy

**Build MCP servers in Bun** using the official `@modelcontextprotocol/sdk` package. Each MCP server is a Bun HTTP server implementing the Streamable HTTP transport. OAuth is implemented using a custom provider (or delegated to an existing IdP). Session state is managed by our Durable Objects implementation.

#### Implementation

```typescript
// mcp/src/server.ts — MCP server implementation

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamablehttp.js";

class PlatformMcpServer {
  private server: McpServer;

  constructor() {
    this.server = new McpServer({
      name: "platform-mcp",
      version: "1.0.0",
    });

    this.registerTools();
    this.registerResources();
  }

  private registerTools() {
    // KV tools
    this.server.tool("kv_get", { namespace: "string", key: "string" }, async (params) => {
      const value = await kvGet(params.namespace, params.key);
      return { content: [{ type: "text", text: JSON.stringify(value) }] };
    });

    this.server.tool("kv_put", { namespace: "string", key: "string", value: "string" }, async (params) => {
      await kvPut(params.namespace, params.key, params.value);
      return { content: [{ type: "text", text: "OK" }] };
    });

    // D1 tools
    this.server.tool("d1_query", { database: "string", sql: "string", params: "string[]" }, async (params) => {
      const result = await d1Query(params.database, params.sql, params.params);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    });

    // R2 tools
    this.server.tool("r2_list", { bucket: "string", prefix: "string" }, async (params) => {
      const objects = await r2List(params.bucket, params.prefix);
      return { content: [{ type: "text", text: JSON.stringify(objects) }] };
    });

    this.server.tool("r2_get", { bucket: "string", key: "string" }, async (params) => {
      const content = await r2Get(params.bucket, params.key);
      return { content: [{ type: "text", text: content }] };
    });

    // Browser tools
    this.server.tool("browser_screenshot", { url: "string" }, async (params) => {
      const screenshot = await browserScreenshot(params.url);
      return { content: [{ type: "image", data: screenshot, mimeType: "image/png" }] };
    });

    this.server.tool("browser_scrape", { url: "string", selectors: "object" }, async (params) => {
      const data = await browserScrape(params.url, params.selectors);
      return { content: [{ type: "text", text: JSON.stringify(data) }] };
    });

    // AI tools
    this.server.tool("ai_run", { model: "string", prompt: "string" }, async (params) => {
      const result = await aiRun(params.model, { prompt: params.prompt });
      return { content: [{ type: "text", text: result.response }] };
    });
  }

  private registerResources() {
    // Expose platform configuration as resources
    this.server.resource("config://databases", async () => {
      return { content: [{ type: "text", text: JSON.stringify(listDatabases()) }] };
    });

    this.server.resource("config://kv-namespaces", async () => {
      return { content: [{ type: "text", text: JSON.stringify(listKVNamespaces()) }] };
    });

    this.server.resource("config://r2-buckets", async () => {
      return { content: [{ type: "text", text: JSON.stringify(listR2Buckets()) }] };
    });
  }

  async start(port: number) {
    Bun.serve({
      port,
      async fetch(req) {
        if (req.method === "POST" && new URL(req.url).pathname === "/mcp") {
          const transport = new StreamableHTTPServerTransport("/mcp");
          await this.server.connect(transport);
          return transport.handleRequest(req);
        }
        return new Response("MCP Server", { status: 200 });
      },
    });
  }
}
```

**OAuth 2.1 Provider (simplified):**

```typescript
// mcp/src/oauth.ts — OAuth 2.1 provider for MCP authentication

import { Database } from "bun:sqlite";

class OAuthProvider {
  private db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,  -- JSON array
        scopes TEXT DEFAULT '[]'
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        token TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        user_id TEXT,
        scopes TEXT DEFAULT '[]',
        expires_at INTEGER NOT NULL,
        token_type TEXT DEFAULT 'access'  -- access | refresh
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scopes TEXT DEFAULT '[]',
        expires_at INTEGER NOT NULL
      )
    `);
  }

  // Authorization endpoint
  async authorize(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const clientId = url.searchParams.get("client_id");
    const redirectUri = url.searchParams.get("redirect_uri");
    const scope = url.searchParams.get("scope");
    const state = url.searchParams.get("state");

    // Validate client
    const client = this.db.query("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId);
    if (!client) return new Response("Invalid client", { status: 400 });

    // Generate authorization code
    const code = crypto.randomUUID();
    this.db.run(
      "INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      [code, clientId, "user-1", redirectUri, scope, Date.now() + 600_000]
    );

    const redirect = new URL(redirectUri!);
    redirect.searchParams.set("code", code);
    if (state) redirect.searchParams.set("state", state);

    return Response.redirect(redirect.toString(), 302);
  }

  // Token endpoint
  async token(req: Request): Promise<Response> {
    const body = await req.formData();
    const grantType = body.get("grant_type");
    const code = body.get("code");
    const clientId = body.get("client_id");
    const clientSecret = body.get("client_secret");

    // Validate client credentials
    const client = this.db.query(
      "SELECT * FROM oauth_clients WHERE client_id = ? AND client_secret = ?"
    ).get(clientId, clientSecret);
    if (!client) return Response.json({ error: "invalid_client" }, { status: 401 });

    if (grantType === "authorization_code") {
      const authCode = this.db.query(
        "SELECT * FROM oauth_codes WHERE code = ? AND client_id = ? AND expires_at > ?"
      ).get(code, clientId, Date.now()) as any;
      
      if (!authCode) return Response.json({ error: "invalid_grant" }, { status: 400 });

      // Generate tokens
      const accessToken = crypto.randomUUID();
      const refreshToken = crypto.randomUUID();

      this.db.run(
        "INSERT INTO oauth_tokens (token, client_id, user_id, scopes, expires_at, token_type) VALUES (?, ?, ?, ?, ?, ?)",
        [accessToken, clientId, authCode.user_id, authCode.scopes, Date.now() + 3600_000, "access"]
      );
      this.db.run(
        "INSERT INTO oauth_tokens (token, client_id, user_id, scopes, expires_at, token_type) VALUES (?, ?, ?, ?, ?, ?)",
        [refreshToken, clientId, authCode.user_id, authCode.scopes, Date.now() + 86400_000 * 30, "refresh"]
      );

      // Clean up used code
      this.db.run("DELETE FROM oauth_codes WHERE code = ?", [code]);

      return Response.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: refreshToken,
        scope: authCode.scopes,
      });
    }

    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  // Validate token (middleware)
  async validateToken(token: string): Promise<{ valid: boolean; userId?: string; scopes?: string[] }> {
    const row = this.db.query(
      "SELECT * FROM oauth_tokens WHERE token = ? AND token_type = 'access' AND expires_at > ?"
    ).get(token, Date.now()) as any;

    if (!row) return { valid: false };
    return { valid: true, userId: row.user_id, scopes: JSON.parse(row.scopes) };
  }
}
```

---

## 6. Cross-Cutting Concerns

### 6.1 Networking Architecture

```
                    Internet
                       │
                       ▼
              ┌────────────────┐
              │  Zig Gateway   │  Port 443 (TLS) / 8080 (HTTP)
              │  - TLS termination
              │  - Request routing
              │  - Rate limiting
              │  - Static assets
              └───────┬────────┘
                      │ Unix socket / localhost
         ┌────────────┼────────────┐
         ▼            ▼            ▼
    ┌─────────┐  ┌─────────┐  ┌─────────┐
    │ Bun     │  │ Bun     │  │ Bun     │
    │ Workers │  │ AI GW   │  │ Browser │
    │ Runtime │  │         │  │ Render  │
    └────┬────┘  └─────────┘  └─────────┘
         │
    ┌────┴─────────────────────────┐
    │ Bindings (FFI + local HTTP)  │
    ├──────┬──────┬──────┬─────────┤
    │  R2  │  KV  │Queue │Vectorize│  ← Zig shared libraries
    └──────┴──────┴──────┴─────────┘
         │
    ┌────┴─────┐
    │ SQLite   │  ← Storage substrate
    │ + Files  │
    └──────────┘
```

**Request routing rules in the Zig gateway:**

| Path Pattern | Target |
|-------------|--------|
| `/*` (matches static asset) | Zig file server |
| `/api/*`, custom Worker routes | Bun Workers Runtime |
| `/ai-gateway/*` | Bun AI Gateway |
| `/browser/*` | Bun Browser Rendering |
| `/mcp/*` | Bun MCP Server |
| `/.well-known/oauth-*` | Bun OAuth Provider |

### 6.2 Security Model

**Process isolation:**
- The Zig gateway runs as a separate process from Bun services
- Each Worker script runs in a Bun Worker thread (memory-isolated)
- Durable Objects run in-process but with sequential access guarantees
- Browser rendering runs Chrome as a sandboxed subprocess

**Capability-based bindings:**
- Worker scripts have no access to the filesystem, network, or other Workers except through explicit bindings
- Each binding is scoped to a specific resource (named KV namespace, named R2 bucket, etc.)
- No ambient authority — Workers start with zero capabilities

**Secrets management:**
- Environment variables for API keys (AI providers, etc.)
- Binding configurations stored in a platform SQLite database, not in Worker code
- OAuth tokens stored encrypted at rest

### 6.3 Configuration System

All platform configuration is stored in a central SQLite database and TOML config files:

```toml
# platform.toml — Main configuration

[gateway]
listen_address = "0.0.0.0:8080"
tls_cert = "/etc/certs/server.crt"
tls_key = "/etc/certs/server.key"

[runtime]
max_workers = 64
worker_memory_limit_mb = 128
worker_cpu_time_ms = 30000

[storage]
data_dir = "/var/lib/platform/data"

[storage.r2]
max_object_size_gb = 5

[storage.d1]
max_database_size_gb = 10

[storage.kv]
ttl_sweep_interval_seconds = 30

[queues]
max_batch_size = 10
delivery_interval_ms = 5000
max_retries = 3

[browser]
chrome_path = "/usr/bin/chromium"
max_browsers = 4
page_timeout_ms = 30000

[ai]
default_provider = "ollama"

[ai.providers.ollama]
base_url = "http://localhost:11434"

[ai.providers.openai]
base_url = "https://api.openai.com/v1"
api_key_env = "OPENAI_API_KEY"

[mcp]
port = 8788
oauth_enabled = true
```

```sql
-- platform.sqlite — Resource registry

CREATE TABLE workers (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    script_path TEXT NOT NULL,
    bindings TEXT NOT NULL,  -- JSON array of binding configs
    routes TEXT,             -- JSON array of route patterns
    cron_triggers TEXT,      -- JSON array of cron expressions
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE kv_namespaces (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE r2_buckets (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE d1_databases (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE queues (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    consumer_worker_id TEXT REFERENCES workers(id),
    max_batch_size INTEGER DEFAULT 10,
    max_retries INTEGER DEFAULT 3,
    created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE vectorize_indexes (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    dimensions INTEGER NOT NULL,
    metric TEXT DEFAULT 'cosine',
    created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE durable_object_namespaces (
    id TEXT PRIMARY KEY,
    class_name TEXT UNIQUE NOT NULL,
    worker_id TEXT REFERENCES workers(id),
    created_at INTEGER DEFAULT (unixepoch())
);
```

### 6.4 Observability

All services log to a structured JSON format, collected by a lightweight aggregator:

```typescript
// Structured log format
{
  "timestamp": "2026-04-13T20:00:00.000Z",
  "level": "info",
  "service": "workers-runtime",
  "worker_id": "my-worker",
  "request_id": "req_abc123",
  "method": "GET",
  "path": "/api/hello",
  "status": 200,
  "duration_ms": 12.5,
  "cpu_time_ms": 2.3,
  "bindings_used": ["kv:MY_CACHE", "d1:MY_DB"],
}
```

**Metrics collected per service:**

| Service | Metrics |
|---------|---------|
| Gateway | req/s, latency p50/p95/p99, error rate, active connections |
| Workers | invocations, CPU time, memory, cold starts, errors |
| R2 | operations/s, bytes read/written, object count |
| D1 | queries/s, rows read/written, database size |
| KV | reads/writes/deletes per second, cache hit rate |
| Queues | messages enqueued/dequeued, backlog depth, retry rate |
| AI Gateway | requests/s, tokens used, cache hit rate, provider errors |
| Browser | sessions active, pages rendered, errors |

### 6.5 CLI Tool (wrangler equivalent)

A `platform` CLI built with Bun for managing the replica stack:

```bash
# Worker management
platform worker deploy ./my-worker/     # Deploy a worker
platform worker list                     # List deployed workers
platform worker tail my-worker           # Stream logs
platform worker delete my-worker         # Remove a worker

# Storage management
platform kv:namespace create MY_CACHE    # Create KV namespace
platform kv:key put MY_CACHE hello world # Write a key
platform kv:key get MY_CACHE hello       # Read a key

platform r2:bucket create my-bucket      # Create R2 bucket
platform r2:object put my-bucket /file.txt ./file.txt  # Upload

platform d1 create my-database           # Create D1 database
platform d1 execute my-database "SELECT * FROM users"

# Queue management
platform queue create my-queue           # Create queue
platform queue send my-queue '{"hello":"world"}'

# Platform control
platform dev                             # Start local dev server
platform start                           # Start all services
platform status                          # Show service status
```

---

## 7. Implementation Roadmap

### Phase 0: Foundation (Weeks 1-2)

**Goal:** Project scaffolding, build system, basic gateway

| Task | Language | Depends On |
|------|----------|------------|
| Project structure, build system (zig build + bun) | Both | — |
| Zig HTTP gateway (basic request routing) | Zig | — |
| Bun application server (Bun.serve) | Bun | — |
| Gateway → Bun forwarding (Unix socket) | Both | Gateway, Bun server |
| Platform configuration loading (TOML) | Bun | — |
| Platform SQLite database schema | Bun | — |

**Deliverable:** HTTP requests flow through Zig gateway to Bun server and back.

### Phase 1: Core Runtime + D1 (Weeks 3-5)

**Goal:** Workers can execute and query databases

| Task | Language | Depends On |
|------|----------|------------|
| Worker sandbox (Bun Worker threads) | Bun | Phase 0 |
| Binding system scaffold | Bun | Worker sandbox |
| D1 binding (bun:sqlite wrapper) | Bun | Binding system |
| Worker deployment (load script, create bindings) | Bun | All above |
| `platform worker deploy` CLI command | Bun | Worker deployment |
| fetch() handler dispatch | Bun | Worker sandbox |

**Deliverable:** Deploy a Worker script that handles HTTP requests and queries a D1 database.

### Phase 2: KV + R2 Storage (Weeks 6-9)

**Goal:** Full storage layer operational

| Task | Language | Depends On |
|------|----------|------------|
| KV storage engine (SQLite-backed) | Zig | — |
| KV FFI exports + Bun binding | Both | KV engine |
| KV TTL expiry background thread | Zig | KV engine |
| R2 storage engine (filesystem + SQLite metadata) | Zig | — |
| R2 S3-compatible HTTP API | Zig | R2 engine |
| R2 FFI exports + Bun binding | Both | R2 engine |
| R2 multipart upload support | Zig | R2 engine |
| `libplatform.so` shared library build | Zig | KV + R2 engines |

**Deliverable:** Workers can read/write to KV and R2. R2 accessible via AWS S3 SDK.

### Phase 3: Durable Objects + Queues (Weeks 10-13)

**Goal:** Stateful compute and async messaging

| Task | Language | Depends On |
|------|----------|------------|
| Durable Object coordinator | Bun | Phase 1 (Worker runtime) |
| DO storage (per-object SQLite) | Bun | DO coordinator |
| DO namespace/stub/ID system | Bun | DO coordinator |
| DO alarm scheduler | Bun | DO coordinator |
| DO WebSocket support | Bun | DO coordinator |
| Queue broker (message persistence, delivery) | Zig | Phase 0 |
| Queue FFI + Bun producer binding | Both | Queue broker |
| Queue consumer dispatch | Bun | Queue broker, Phase 1 |
| Scheduled (cron) event support | Bun | Phase 1 |

**Deliverable:** Full Durable Objects with storage, alarms, and WebSockets. Queue producer/consumer pipeline working.

### Phase 4: AI Services (Weeks 14-16)

**Goal:** AI inference, embeddings, vector search, and gateway

| Task | Language | Depends On |
|------|----------|------------|
| Workers AI proxy (model routing) | Bun | Phase 1 |
| Workers AI streaming (SSE) | Bun | Workers AI proxy |
| Vectorize HNSW index | Zig | — |
| Vectorize FFI + Bun binding | Both | HNSW index |
| Vectorize ↔ Workers AI embedding pipeline | Bun | Both services |
| AI Gateway proxy server | Bun | — |
| AI Gateway caching + rate limiting | Bun | AI Gateway |
| AI Gateway logging + analytics | Bun | AI Gateway |

**Deliverable:** Full AI pipeline: generate embeddings → store in Vectorize → semantic search. AI Gateway proxying and caching.

### Phase 5: Browser + MCP + Static Assets (Weeks 17-20)

**Goal:** Complete platform feature set

| Task | Language | Depends On |
|------|----------|------------|
| Browser Rendering pool manager | Bun | — |
| Browser Quick Actions HTTP endpoints | Bun | Pool manager |
| Browser Worker binding | Bun | Quick Actions |
| Static asset serving (Zig gateway) | Zig | Phase 0 |
| Deploy pipeline (asset upload, manifest) | Bun | Static serving |
| MCP server (Streamable HTTP) | Bun | Phase 1-4 (accesses all services) |
| MCP OAuth 2.1 provider | Bun | — |
| MCP tool registry (all platform tools) | Bun | MCP server |

**Deliverable:** Complete replica stack with all 12 services operational.

### Phase 6: Polish + CLI + Testing (Weeks 21-24)

**Goal:** Production readiness

| Task | Language | Depends On |
|------|----------|------------|
| Full `platform` CLI tool | Bun | All phases |
| Integration test suite | Both | All phases |
| Observability (structured logging, metrics) | Both | All phases |
| Error handling hardening | Both | All phases |
| Documentation | — | All phases |
| Performance benchmarking | Both | All phases |
| Security audit (binding isolation, input validation) | Both | All phases |

---

## 8. Appendix: Build vs. Buy Matrix

| Component | Build (Ourselves) | Buy / Embed (Existing) | Decision |
|-----------|-------------------|----------------------|----------|
| HTTP gateway | ✅ Zig HTTP server | — | **Build** — core routing logic is custom |
| JS/TS runtime | — | ✅ Bun (JavaScriptCore) | **Embed** — don't build a JS engine |
| V8 isolate equivalent | ✅ Bun Worker threads | — | **Build** — lightweight isolation via threads |
| SQLite engine | — | ✅ SQLite (via Bun + Zig C interop) | **Embed** — battle-tested, zero config |
| Object storage engine | ✅ Zig filesystem + metadata | — | **Build** — straightforward file I/O |
| S3 API compatibility | ✅ Zig XML/HTTP handlers | — | **Build** — well-documented protocol |
| KV storage engine | ✅ Zig SQLite wrapper | — | **Build** — thin layer over SQLite |
| Message queue broker | ✅ Zig SQLite-backed queue | — | **Build** — simple reliable queue |
| Vector index (HNSW) | ✅ Zig HNSW or embed hnswlib | hnswlib (C, embeddable) | **Build or Embed** — evaluate complexity |
| AI inference | — | ✅ Upstream providers (OpenAI, Ollama) | **Proxy** — don't run GPU infra |
| AI Gateway proxy | ✅ Bun HTTP proxy | — | **Build** — standard proxy pattern |
| Browser automation | — | ✅ Chromium + Puppeteer | **Embed** — don't build a browser |
| MCP protocol | ✅ Bun + @modelcontextprotocol/sdk | MCP SDK (npm) | **Build on SDK** |
| OAuth 2.1 | ✅ Custom Bun implementation | — | **Build** — focused scope |
| TLS termination | — | ✅ OpenSSL / rustls / Zig std | **Embed** — don't write crypto |
| Gzip compression | — | ✅ zlib (via Zig std / Bun) | **Embed** |
| HTTP parsing | — | ✅ llhttp or Zig std.http | **Embed** |

### Summary Counts

| Category | Count |
|----------|-------|
| **Build ourselves** | 10 components |
| **Embed existing** | 7 components |
| **Proxy to external** | 1 component (AI inference) |
| **Build on existing SDK** | 1 component (MCP) |

---

## Appendix: Directory Structure

```
platform/
├── zig/                          # Zig services
│   ├── gateway/                  # HTTP gateway + static assets
│   │   ├── src/
│   │   │   ├── main.zig
│   │   │   ├── router.zig
│   │   │   ├── tls.zig
│   │   │   └── static.zig
│   │   └── build.zig
│   ├── storage/
│   │   ├── kv/                   # KV engine
│   │   │   ├── src/
│   │   │   │   ├── engine.zig
│   │   │   │   ├── ttl.zig
│   │   │   │   └── exports.zig
│   │   │   └── build.zig
│   │   ├── r2/                   # R2 engine  
│   │   │   ├── src/
│   │   │   │   ├── engine.zig
│   │   │   │   ├── metadata.zig
│   │   │   │   ├── multipart.zig
│   │   │   │   ├── s3_compat.zig
│   │   │   │   └── exports.zig
│   │   │   └── build.zig
│   │   └── vectorize/            # Vector index
│   │       ├── src/
│   │       │   ├── hnsw.zig
│   │       │   ├── distance.zig
│   │       │   └── exports.zig
│   │       └── build.zig
│   ├── queue/                    # Queue broker
│   │   ├── src/
│   │   │   ├── broker.zig
│   │   │   ├── delivery.zig
│   │   │   └── exports.zig
│   │   └── build.zig
│   └── build.zig                 # Root Zig build (builds libplatform.so)
│
├── bun/                          # Bun services
│   ├── runtime/                  # Workers Runtime
│   │   ├── src/
│   │   │   ├── worker-host.ts
│   │   │   ├── worker-sandbox.ts
│   │   │   └── bindings/
│   │   │       ├── index.ts
│   │   │       ├── ffi.ts        # Zig FFI bridge
│   │   │       ├── kv.ts
│   │   │       ├── r2.ts
│   │   │       ├── d1.ts
│   │   │       ├── durable-objects.ts
│   │   │       ├── queue.ts
│   │   │       ├── ai.ts
│   │   │       ├── vectorize.ts
│   │   │       └── browser.ts
│   │   └── package.json
│   ├── durable-objects/          # DO coordinator
│   │   ├── src/
│   │   │   ├── coordinator.ts
│   │   │   ├── storage.ts
│   │   │   └── alarm-scheduler.ts
│   │   └── package.json
│   ├── ai/                       # AI services
│   │   ├── src/
│   │   │   ├── workers-ai.ts
│   │   │   └── ai-gateway.ts
│   │   └── package.json
│   ├── browser/                  # Browser rendering
│   │   ├── src/
│   │   │   └── browser-pool.ts
│   │   └── package.json
│   ├── mcp/                      # MCP server
│   │   ├── src/
│   │   │   ├── server.ts
│   │   │   └── oauth.ts
│   │   └── package.json
│   ├── cli/                      # Platform CLI
│   │   ├── src/
│   │   │   └── index.ts
│   │   └── package.json
│   └── platform.toml             # Main config
│
├── data/                         # Runtime data (gitignored)
│   ├── platform.sqlite           # Resource registry
│   ├── r2/                       # R2 blob storage
│   ├── d1/                       # D1 databases
│   ├── kv/                       # KV namespaces
│   ├── durable-objects/          # DO state
│   ├── queues/                   # Queue persistence
│   ├── vectorize/                # Vector indexes
│   └── logs/                     # Structured logs
│
└── docs/
    └── technical-design-document.md  # This file
```

---

## Appendix: Glossary

| Term | Definition |
|------|-----------|
| **Binding** | A named reference from a Worker script to a platform service (KV namespace, R2 bucket, D1 database, etc.) |
| **DO** | Durable Object — a stateful actor with globally unique identity |
| **FFI** | Foreign Function Interface — Bun's mechanism for calling Zig/C shared libraries |
| **HNSW** | Hierarchical Navigable Small World — algorithm for approximate nearest neighbor search |
| **JSG** | JavaScript Glue — workerd's layer for implementing JS APIs in C++ |
| **CDP** | Chrome DevTools Protocol — protocol for controlling headless Chrome |
| **MCP** | Model Context Protocol — standard for AI tool/resource integration |
| **SSE** | Server-Sent Events — HTTP-based streaming for AI responses |
| **WAL** | Write-Ahead Logging — SQLite journaling mode for concurrent reads |

---

*End of Technical Design Document*
# Service Bindings

Worker-to-worker `env.SERVICE.fetch()` — direct dispatch in-process, RPC in isolate mode.

## What it is

Cloudflare service bindings let one worker call another without going through the public HTTP. `open-cloud` provides the same: bind a target worker by id or name, and `env.TARGET.fetch(request)` hits the handler directly.

## How to use

```typescript
bindings: {
  INTERNAL: { type: "service", name: "INTERNAL", resourceId: "internal-api" },
}

// In the caller:
const res = await env.INTERNAL.fetch("/users/42");
```

`resourceId` is the target worker's `id` or `name` (id preferred; name falls back if unique).

## API

```typescript
interface ServiceBinding {
  fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;
}
```

## Our docs

### How it works

**In-process mode:**

1. `env.INTERNAL.fetch(req)` creates a `Request` with an internal header `X-Platform-Service-Target: internal-api`.
2. The request enters `runtime.dispatchFetch()`.
3. `takeServiceBindingTarget(req)` strips the header and looks up the target worker.
4. Target worker's `fetch` runs in-process. No HTTP loopback, no network stack.

**Isolate mode:**

1. `env.INTERNAL` in the caller's thread is a binding proxy.
2. Call is serialized (structured clone) and RPC'd to the main thread.
3. Main thread dispatches to the target thread normally.
4. Response is RPC'd back.

### Failure modes

- Target worker missing → `TypeError: service "internal-api" not found`.
- Target worker throws → exception propagates as a 500 Response (matches Cloudflare).
- Circular service bindings are allowed; stack depth limits apply.

### Differences from Cloudflare

- **No named entrypoints (RPC-style bindings)** — only `fetch()` is exposed. `service.someMethod()` (Cloudflare's RPC bindings) is a future feature.
- **Call stack** — we do not impose a limit on call depth; infinite recursion will blow your stack.

### Implementation file map

| File | Role |
|------|------|
| `src/bindings.ts` | Produces the `{ fetch }` proxy per binding |
| `src/runtime.ts` | `dispatchFetch`, `takeServiceBindingTarget`, target resolution |
| `src/worker-isolate/sandbox.ts` | Isolate-mode binding proxy |
| `tests/integration.test.ts` | End-to-end coverage |

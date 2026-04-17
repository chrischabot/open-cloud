# AI Gateway

Caching, rate-limiting, logging, and fallback proxy in front of upstream AI providers.

## What it is

Cloudflare's AI Gateway sits between your worker and LLM providers: it caches repeat requests, rate-limits clients, logs every call, and fails over to a secondary provider if the primary is down. `open-cloud`'s AI Gateway is the same pattern — enabled as an optional service, reachable at `/__ai/*`.

- SQLite at `{dataDir}/ai-gateway.sqlite` for logs
- In-memory cache keyed by `hash(model + inputs)`, bounded size with FIFO eviction
- Per-client sliding-window rate limiter
- Provider fallback chain; first healthy provider wins

## How to use

Enable in config:

```typescript
new PlatformServer({
  services: {
    aiGateway: {
      routePrefix: "/__ai",
      providers: {
        openai:    { baseUrl: "https://api.openai.com/v1", apiKeyEnvVar: "OPENAI_API_KEY", providerType: "openai" },
        anthropic: { baseUrl: "https://api.anthropic.com/v1", apiKeyEnvVar: "ANTHROPIC_API_KEY", providerType: "anthropic" },
      },
      caching:   { enabled: true, ttlSeconds: 60, maxCacheSize: 1000 },
      rateLimit: { requestsPerMinute: 600 },
      logging:   { enabled: true },
      fallback:  { enabled: true, providerOrder: ["openai", "anthropic"] },
    },
  },
});
```

Call the gateway directly:

```bash
curl -X POST http://localhost:8080/__ai/openai/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hi"}]}'
```

Or use it implicitly via Workers AI:

```typescript
await env.AI.run("@cf/meta/llama-3.1-8b-instruct", inputs, { gateway: { id: "default" } });
```

## API

URL shape: `POST /__ai/{provider}/{providerPath}`

Response shape: whatever the provider returns, verbatim, plus `X-AIG-Cache: HIT | MISS` and `X-AIG-Provider: {name}` headers.

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/ai-gateway/
- **Configuration reference** — https://developers.cloudflare.com/ai-gateway/configuration/

## Our docs

### Cache key

`sha256(provider || model || canonicalize(inputs))`. Two identical requests hit cache; tweak anything (including the system prompt) and you miss. Toggle per-request with an `X-AIG-Cache: bypass` header.

### Rate limiting

Sliding-window counter per `X-AIG-Client` header value (or remote IP if absent). `requestsPerMinute` is a hard cap — excess requests return 429 with `Retry-After`.

### Fallback

When `fallback.enabled`, the gateway tries providers in `providerOrder`. A provider is "unhealthy" if it returns ≥500 or throws within the request. Fallback adds the secondary's response latency to the primary's failure time.

### Logs

Every request is appended to the SQLite `gateway_logs` table: model, provider, input tokens (if reported by provider), output tokens, duration, cache hit, error. Query it directly or expose a read endpoint via a worker.

### Differences from Cloudflare AI Gateway

- **No analytics dashboard** — inspect the SQLite table yourself.
- **No Cloudflare-style gateway IDs** — there's one gateway per server instance; `{ gateway: { id } }` is accepted for API parity but ignored.
- **No retry budgets** beyond basic fallback.

### Implementation file map

| File | Role |
|------|------|
| `src/services/ai-gateway.ts` | `AIGateway`, cache, rate limiter, fallback logic |
| `src/services/ai-gateway/` | Effect v4 wrapper |
| `tests/ai-gateway.test.ts` | Coverage |

### Performance notes

- Cache hit: ~80 µs round trip (response from memory)
- Cache miss: dominated by upstream provider latency
- Rate-limit check: ~5 µs per request
- Memory: `maxCacheSize * avg response size` — bound this explicitly for long-running servers.

# Workers AI

Model-routing proxy that turns `env.AI.run("@cf/meta/llama-3.1-8b-instruct", …)` into calls to whichever provider (OpenAI, Ollama, Anthropic) you have configured.

## What it is

Cloudflare Workers AI exposes a catalog of models behind a single binding. `open-cloud` maps Cloudflare-style model names (`@cf/meta/…`, `@cf/mistral/…`) to your preferred local or cloud provider. It's a thin router — no inference runs inside the platform itself.

- Provider registry configured via `platform.ai.providers`
- Each provider has a base URL, optional `apiKeyEnvVar`, provider type (`openai` / `anthropic` / `ollama`), and a model-name mapping
- Models route to `platform.ai.defaultProvider` unless the request overrides

## How to use

Configure providers:

```typescript
new PlatformServer({
  ai: {
    defaultProvider: "ollama",
    providers: {
      ollama: {
        baseUrl: "http://localhost:11434",
        providerType: "ollama",
        models: {
          "@cf/meta/llama-3.1-8b-instruct": "llama3.1:8b",
        },
      },
      openai: {
        baseUrl: "https://api.openai.com/v1",
        apiKeyEnvVar: "OPENAI_API_KEY",
        providerType: "openai",
        models: {
          "@cf/meta/llama-3.1-8b-instruct": "gpt-4o-mini",
        },
      },
    },
  },
});
```

Bind it:

```typescript
bindings: {
  AI: { type: "ai", name: "AI", resourceId: "ollama" },  // resourceId picks the provider
}
```

Use it:

```typescript
const out = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
  messages: [
    { role: "system", content: "Be terse." },
    { role: "user", content: "Say hi." },
  ],
});
```

## API

```typescript
interface Ai {
  run(model: string, inputs: Record<string, unknown>, options?: { stream?: boolean; gateway?: { id: string } }): Promise<unknown>;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/workers-ai/
- **Model catalog** — https://developers.cloudflare.com/workers-ai/models/
- **TypeScript types** — `@cloudflare/workers-types` → `Ai`

## Our docs

### Provider types

| `providerType` | Upstream API shape | Notes |
|----------------|--------------------|-------|
| `openai` | OpenAI Chat Completions | Works with OpenAI, Groq, Together, any OpenAI-compatible endpoint |
| `ollama` | Ollama `/api/chat` | Local inference |
| `anthropic` | Anthropic Messages | Requires `anthropic-version` header |

Unknown provider types throw on `run()`.

### Model mapping

```typescript
models: {
  "@cf/meta/llama-3.1-8b-instruct": "gpt-4o-mini",
}
```

Cloudflare name → provider-specific model. If a model isn't in the map, the request is sent with the Cloudflare name unchanged — useful if the provider natively speaks it.

### Selecting a provider per request

`resourceId` on the binding picks the default provider. To override per-call, use AI Gateway (see [ai-gateway.md](ai-gateway.md)) or deploy multiple `ai` bindings with different `resourceId`s.

### Streaming

```typescript
const stream = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
  messages: [...],
}, { stream: true });
```

Returns a `ReadableStream<Uint8Array>` of SSE chunks. Caller is responsible for parsing `data: { ... }` frames. Streaming is forwarded raw from the provider.

### Differences from Cloudflare Workers AI

- **No model hosting** — we don't run inference. Bring your own provider.
- **No rate limiting or quotas** — that's AI Gateway's job.
- **Error shapes** — we bubble the provider's error as-is under `{ errors: [...] }` to match Cloudflare's response shape where possible.
- **Vectorize autoRAG / Embeddings** — supported only if the chosen provider implements them (OpenAI does, Ollama's embedding endpoint works).

### Implementation file map

| File | Role |
|------|------|
| `src/services/ai.ts` | Legacy `WorkersAiImpl`, provider registry |
| `src/services/workers-ai/` | Effect v4 wrapper |
| `tests/ai-gateway.test.ts` | Covers AI + Gateway together |

### Performance notes

AI performance is dominated by the upstream provider. Local Ollama on a CPU: 5–50 tok/s. OpenAI gpt-4o-mini: ~100 tok/s first-token ~500 ms. The proxy itself adds ~1 ms overhead.

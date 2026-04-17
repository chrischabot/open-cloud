# Secrets

Per-worker encrypted secret store, exposed as string bindings.

## What it is

Cloudflare secrets are name/value pairs attached to a worker, available as `env.MY_SECRET: string`. `open-cloud` stores them encrypted in SQLite and injects them into `env` as strings.

- SQLite at `{dataDir}/secrets.sqlite`
- Encryption: AES-256-GCM with a key derived from `PLATFORM_SECRET_KEY` (or an auto-generated per-data-dir key)
- Namespaced by worker

## How to use

Put a secret:

```typescript
import { createSecretsManager } from "open-cloud";

const secrets = createSecretsManager("./data");
await secrets.setSecret("api", "STRIPE_KEY", "sk_live_…");
```

Bind it to a worker:

```typescript
bindings: {
  STRIPE_KEY: { type: "secret", name: "STRIPE_KEY", resourceId: "api" },
}
```

Use it:

```typescript
export default {
  async fetch(req, env) {
    fetch("https://api.stripe.com/…", { headers: { Authorization: `Bearer ${env.STRIPE_KEY}` } });
  },
};
```

## API

```typescript
interface SecretsManager {
  setSecret(workerName: string, key: string, value: string): Promise<void>;
  getSecret(workerName: string, key: string): Promise<string | null>;
  deleteSecret(workerName: string, key: string): Promise<void>;
  listSecrets(workerName: string): Promise<string[]>;
}
```

The binding in `env` is a plain string — this matches Cloudflare.

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/workers/configuration/secrets/

## Our docs

- **Key rotation** — set `PLATFORM_SECRET_KEY` to a 32-byte base64 value to control the encryption key. Rotating requires re-encrypting existing rows (we provide `secrets.rotateKey(oldKey, newKey)`).
- **At-rest safety** — if you lose the key, you lose the secrets. Back it up.

### Implementation file map

| File | Role |
|------|------|
| `src/services/secrets.ts` | `SecretsManager` |
| `src/services/secrets/` | Effect v4 wrapper |
| `tests/secrets.test.ts` | Coverage |
| `benchmarks/services/secrets.bench.ts` | Performance suite |

### Performance notes

- `getSecret`: p50 18 µs
- `setSecret`: p50 45 µs (AES + WAL)

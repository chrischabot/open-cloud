# Hyperdrive

Connection-string binding for external Postgres / MySQL databases.

## What it is

Cloudflare Hyperdrive is a managed connection pooler that makes a remote Postgres feel local to a worker. `open-cloud` doesn't run a pooler — it gives you the **binding shape** so your worker code stays identical: `env.DB.connectionString` and friends. You pair it with the driver of your choice (`postgres`, `pg`, `mysql2`, etc.).

## How to use

Bind:

```typescript
bindings: {
  DB: {
    type: "hyperdrive",
    name: "DB",
    resourceId: "prod-pg",
    // connection string lives server-side
    connectionString: "postgres://user:pass@db.example.com:5432/appdb",
  },
}
```

Use:

```typescript
import postgres from "postgres";

export default {
  async fetch(req, env) {
    const sql = postgres(env.DB.connectionString);
    const rows = await sql`SELECT now()`;
    return Response.json(rows);
  },
};
```

## API

```typescript
interface Hyperdrive {
  readonly connectionString: string;
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}
```

All fields parsed from the stored connection string.

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/hyperdrive/

## Our docs

- **No pooling on our side** — if you want pooled connections, use a driver that pools (`postgres`, `mysql2/promise`) and keep a module-level client across requests.
- **Connection reuse** — the binding is cached per `resourceId`, so `env.DB === env.DB` across requests within a server process.

### Implementation file map

| File | Role |
|------|------|
| `src/services/hyperdrive.ts` | `HyperdriveImpl`, connection-string parser |
| `src/services/hyperdrive/` | Effect v4 wrapper |
| `tests/hyperdrive.test.ts` | Coverage |
| `benchmarks/services/hyperdrive.bench.ts` | Performance suite |

### Performance notes

- Binding access: O(1), no syscall
- Real performance is whatever your chosen driver + network does.

# Analytics Engine

Append-only event dataset with `indexes`, `doubles`, and `blobs` columns.

## What it is

Cloudflare Analytics Engine is a time-series sink workers write to via `env.DATASET.writeDataPoint({ indexes, doubles, blobs })`. Reads are via a separate SQL API. `open-cloud` implements both sides against SQLite.

## How to use

Bind:

```typescript
bindings: {
  STATS: { type: "analytics_engine", name: "STATS", resourceId: "events" },
}
```

Write:

```typescript
env.STATS.writeDataPoint({
  indexes: ["login", "us-east"],
  doubles: [1, latencyMs],
  blobs: [userAgent, referer],
});
```

Query (via the store directly, not in-worker):

```typescript
import { createAnalyticsEngineStore } from "open-cloud";

const store = createAnalyticsEngineStore("./data");
const rows = await store.query("events", { since: Date.now() - 3600_000 });
```

## API

```typescript
interface AnalyticsEngineDataset {
  writeDataPoint(event?: { indexes?: (string | null)[]; doubles?: number[]; blobs?: (string | null)[] }): void;
}
```

`writeDataPoint` is synchronous from the caller's point of view — the row is queued in-process and flushed in the background. If you need durability before responding, `await env.STATS.flush()` is exposed on the binding.

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/analytics/analytics-engine/

## Our docs

- **Schema** — each dataset is a single SQLite table with `timestamp`, `indexes` (JSON), `doubles` (JSON), `blobs` (JSON).
- **Retention** — unbounded by default. Call `store.prune(dataset, olderThan)` to trim.
- **Fire-and-forget** — standard writes are async; failures only show up in logs.

### Implementation file map

| File | Role |
|------|------|
| `src/services/analytics-engine.ts` | `AnalyticsEngineStore`, `AnalyticsEngineDatasetImpl` |
| `src/services/analytics-engine/` | Effect v4 wrapper |
| `tests/analytics-engine.test.ts` | Coverage |
| `benchmarks/services/analytics.bench.ts` | Performance suite |

### Performance notes

- `writeDataPoint` returns in p50 3 µs (queued)
- Flush of 1 000 points: ~5 ms

# Cron Triggers

Persistent per-worker cron scheduler with 1-minute resolution.

## What it is

Cloudflare cron triggers schedule workers on a `* * * * *` expression. `open-cloud`'s scheduler is a SQLite-backed poller that matches registered expressions every second and invokes `scheduled()` on the target worker.

- Expressions: standard 5-field cron (`minute hour dom month dow`), plus `*`, `*/N`, ranges, lists
- Polling interval: 1 s (configurable)
- Persisted triggers survive restarts

## How to use

Set cron triggers on the worker:

```typescript
await server.deployWorker({
  id: "cleanup",
  name: "cleanup",
  scriptPath: "./workers/cleanup.ts",
  cronTriggers: ["*/5 * * * *", "0 0 * * *"],
});
```

Handle them:

```typescript
export default {
  async scheduled(controller, env, ctx) {
    console.log("cron:", controller.cron, "at", new Date(controller.scheduledTime));
    await cleanup(env);
  },
};
```

## API

Cron expressions are configured on the worker, not via a binding. You can also drive the scheduler directly:

```typescript
import { createCronScheduler, parseCron, matchesCron, computeNextRun } from "open-cloud";

parseCron("*/5 * * * *");           // validated fields
matchesCron(cron, new Date());      // boolean
computeNextRun(cron, from);         // Date
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/workers/configuration/cron-triggers/

## Our docs

- **Multiple crons per worker** are allowed — each fires independently.
- **Missed runs on startup** — if the server was down when a trigger should have fired, we do **not** back-fire. First run resumes at the next scheduled minute.
- **Concurrency** — a slow handler can still be running when the next tick fires. We dispatch anyway; guard within your handler if you want single-flight.

### Implementation file map

| File | Role |
|------|------|
| `src/services/cron-scheduler.ts` | `CronScheduler`, parsing, matching, polling |
| `src/services/cron/` | Effect v4 wrapper |
| `tests/cron-scheduler.test.ts` | Coverage |
| `benchmarks/services/cron.bench.ts` | Performance suite |

### Performance notes

- Poll cost with 100 registered triggers: <200 µs
- `computeNextRun`: ~5 µs
- Scheduler overhead is negligible at any reasonable number of triggers.

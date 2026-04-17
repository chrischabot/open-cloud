# Workflows

Durable multi-step function execution with sleep, retry, and replay.

## What it is

Cloudflare Workflows let you write long-running, crash-safe workflows as code: each step is persisted, and on replay the engine short-circuits already-completed steps. `open-cloud` implements the same model — step results go to SQLite, sleeps are durable timers, replay is automatic on server restart.

- SQLite at `{dataDir}/workflows.sqlite`
- Each workflow class registered, instances identified by id
- Steps produce a serializable result stored by step name
- Sleeps are timers; the engine wakes them across restarts

## How to use

Define a workflow:

```typescript
import { WorkflowEntrypoint, type WorkflowStep, type WorkflowEvent } from "open-cloud";

export class OnboardingWorkflow extends WorkflowEntrypoint<Env, { userId: string }> {
  async run(event: WorkflowEvent<{ userId: string }>, step: WorkflowStep) {
    const profile = await step.do("fetch-profile", async () => {
      return fetchProfile(event.payload.userId);
    });

    await step.do("send-welcome", async () => {
      await env.MAIL.send({ to: profile.email, subject: "Welcome" });
    });

    await step.sleep("wait-a-day", "1 day");

    await step.do("followup", async () => {
      await env.MAIL.send({ to: profile.email, subject: "Getting started?" });
    });
  }
}
```

Bind and run:

```typescript
bindings: {
  ONBOARDING: { type: "workflow", name: "ONBOARDING", resourceId: "OnboardingWorkflow" },
}

await env.ONBOARDING.create({ id: `onb-${userId}`, params: { userId } });
```

## API

```typescript
interface WorkflowStep {
  do<T>(name: string, options: { retries?: { limit: number; delay: string | number }; timeout?: string | number } | undefined, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
  sleepUntil(name: string, timestamp: Date | number): Promise<void>;
}

interface WorkflowBinding {
  create(options: { id?: string; params?: unknown }): Promise<WorkflowInstance>;
  get(id: string): Promise<WorkflowInstance>;
}

interface WorkflowInstance {
  id: string;
  status(): Promise<"queued" | "running" | "paused" | "complete" | "errored">;
  pause(): Promise<void>;
  resume(): Promise<void>;
  terminate(): Promise<void>;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/workflows/
- **API reference** — https://developers.cloudflare.com/workflows/build/workers-api/

## Our docs

- **Replay semantics** — each `step.do` caches its result. On replay, completed steps return cached results without re-executing the callback.
- **Step retries** — defaults: 3 retries with exponential backoff. Per-step override via the options object.
- **Sleeps** — durations are strings like `"1 day"` / `"5 minutes"` / `"30 seconds"`, or a number of milliseconds.
- **Crash safety** — if the server dies mid-step, on restart the workflow resumes from the last persisted step. An in-flight step is treated as not-done and retried.

### Differences from Cloudflare Workflows

- **Single-instance** — no cross-region coordination. You can run multiple platform instances, but each owns its own workflows.
- **No dashboard** — inspect `workflows.sqlite` or the `/__admin/workflows` endpoint (when enabled).

### Implementation file map

| File | Role |
|------|------|
| `src/services/workflows.ts` | `WorkflowEngine`, step storage, sleep timers |
| `src/services/workflows/` | Effect v4 wrapper |
| `tests/workflows.test.ts` | Coverage |

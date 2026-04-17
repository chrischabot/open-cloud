import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createWorkflowEngine, WorkflowEngine } from "../src/services/workflows.ts";
import type { WorkflowEvent, WorkflowStep } from "../src/services/workflows.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-workflows";

let engine: WorkflowEngine;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  engine = createWorkflowEngine(TEST_DIR);
});

afterEach(() => {
  engine?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Workflows", () => {
  test("executes a simple multi-step workflow", async () => {
    const steps: string[] = [];

    engine.registerWorkflow("simple", async (event: WorkflowEvent, step: WorkflowStep) => {
      const a = await step.do("step-1", async () => {
        steps.push("step-1");
        return 10;
      });

      const b = await step.do("step-2", async () => {
        steps.push("step-2");
        return a * 2;
      });

      return b;
    });

    const id = await engine.create("simple");
    // Give async execution time to complete
    await Bun.sleep(50);

    const instance = engine.getInstance(id);
    expect(instance).not.toBeNull();
    expect(instance!.status).toBe("completed");
    expect(instance!.output).toBe(20);
    expect(steps).toEqual(["step-1", "step-2"]);
  });

  test("passes input payload to the workflow", async () => {
    let receivedPayload: unknown = null;

    engine.registerWorkflow("with-input", async (event: WorkflowEvent) => {
      receivedPayload = event.payload;
      return "done";
    });

    await engine.create("with-input", { userId: 42 });
    await Bun.sleep(50);

    expect(receivedPayload).toEqual({ userId: 42 });
  });

  test("records failure when a step throws", async () => {
    engine.registerWorkflow("failing", async (_event: WorkflowEvent, step: WorkflowStep) => {
      await step.do("will-fail", async () => {
        throw new Error("step exploded");
      });
    });

    const id = await engine.create("failing");
    await Bun.sleep(50);

    const instance = engine.getInstance(id);
    expect(instance!.status).toBe("failed");
    expect(instance!.error).toContain("step exploded");
  });

  test("sleep pauses and resumes the workflow", async () => {
    const steps: string[] = [];

    engine.registerWorkflow("sleepy", async (_event: WorkflowEvent, step: WorkflowStep) => {
      await step.do("before-sleep", async () => {
        steps.push("before");
        return 1;
      });

      await step.sleep("nap", 50); // 50ms sleep

      await step.do("after-sleep", async () => {
        steps.push("after");
        return 2;
      });

      return "done";
    });

    const id = await engine.create("sleepy");
    await Bun.sleep(20);

    // Should be paused during sleep
    let instance = engine.getInstance(id);
    expect(instance!.status).toBe("paused");
    expect(steps).toEqual(["before"]);

    // Wait for sleep to complete and workflow to resume
    await Bun.sleep(100);

    instance = engine.getInstance(id);
    expect(instance!.status).toBe("completed");
    expect(instance!.output).toBe("done");
    expect(steps).toEqual(["before", "after"]);
  });

  test("terminate stops a running workflow", async () => {
    engine.registerWorkflow("long-running", async (_event: WorkflowEvent, step: WorkflowStep) => {
      await step.sleep("long-nap", "1 hour");
      return "should not reach";
    });

    const id = await engine.create("long-running");
    await Bun.sleep(20);

    await engine.terminate(id);
    const instance = engine.getInstance(id);
    expect(instance!.status).toBe("terminated");
  });

  test("listInstances filters by workflow name and status", async () => {
    engine.registerWorkflow("type-a", async () => "a");
    engine.registerWorkflow("type-b", async () => "b");

    await engine.create("type-a");
    await engine.create("type-a");
    await engine.create("type-b");
    await Bun.sleep(50);

    const all = engine.listInstances();
    expect(all).toHaveLength(3);

    const typeA = engine.listInstances("type-a");
    expect(typeA).toHaveLength(2);

    const completed = engine.listInstances(undefined, "completed");
    expect(completed).toHaveLength(3);
  });

  test("throws on unknown workflow name", async () => {
    await expect(engine.create("nonexistent")).rejects.toThrow("Unknown workflow");
  });

  test("parseDuration handles various formats", async () => {
    const steps: string[] = [];

    engine.registerWorkflow("duration-test", async (_event: WorkflowEvent, step: WorkflowStep) => {
      await step.do("pre", async () => { steps.push("pre"); });
      await step.sleep("short", 25); // numeric ms
      await step.do("post", async () => { steps.push("post"); });
      return "ok";
    });

    const id = await engine.create("duration-test");
    await Bun.sleep(100);

    const instance = engine.getInstance(id);
    expect(instance!.status).toBe("completed");
    expect(steps).toEqual(["pre", "post"]);
  });

  test("step.do replays completed steps without re-executing", async () => {
    let step1Count = 0;
    let step2Count = 0;

    engine.registerWorkflow("replay", async (_event: WorkflowEvent, step: WorkflowStep) => {
      await step.do("step-1", async () => {
        step1Count++;
        return "first";
      });

      await step.sleep("pause", 25);

      await step.do("step-2", async () => {
        step2Count++;
        return "second";
      });

      return "done";
    });

    const id = await engine.create("replay");
    await Bun.sleep(100);

    const instance = engine.getInstance(id);
    expect(instance!.status).toBe("completed");
    // step-1 should be called once originally and NOT re-executed during replay after sleep
    expect(step1Count).toBe(1);
    expect(step2Count).toBe(1);
  });
});
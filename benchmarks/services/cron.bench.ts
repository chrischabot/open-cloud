import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { parseCron, matchesCron, computeNextRun } from "../../src/services/cron-scheduler.ts";

const GROUP = "Cron";

export async function runCronBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  results.push(await bench({
    group: GROUP,
    name: "parseCron",
    tag: "every minute",
    iterations: 100000,
    fn: () => {
      parseCron("* * * * *");
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "parseCron",
    tag: "complex expression",
    iterations: 50000,
    fn: () => {
      parseCron("*/15 9-17 * * 1-5");
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "matchesCron",
    setup: () => ({ parsed: parseCron("*/5 * * * *"), date: new Date(2026, 3, 15, 14, 30, 0) }),
    iterations: 1000000,
    fn: (ctx) => {
      const c = ctx as { parsed: ReturnType<typeof parseCron>; date: Date };
      matchesCron(c.parsed, c.date);
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "computeNextRun",
    tag: "*/15 * * * *",
    iterations: 10000,
    fn: () => {
      computeNextRun("*/15 * * * *", new Date(2026, 3, 15, 14, 30, 0));
    },
  }));

  return results;
}
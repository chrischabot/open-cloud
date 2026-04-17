import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createHyperdrive } from "../../src/services/hyperdrive.ts";

const GROUP = "Hyperdrive";

export async function runHyperdriveBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  results.push(await bench({
    group: GROUP,
    name: "createHyperdrive",
    tag: "parse postgresql URL",
    iterations: 100000,
    fn: () => {
      createHyperdrive("postgresql://user:pass@db.example.com:5432/mydb");
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "createHyperdrive",
    tag: "with URL-encoded password",
    iterations: 100000,
    fn: () => {
      createHyperdrive("postgresql://user:p%40ss%23word%24%21@host:5432/db");
    },
  }));

  return results;
}
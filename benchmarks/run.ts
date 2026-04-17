#!/usr/bin/env bun
/**
 * Platform Benchmark Suite
 *
 * Runs detailed benchmarks across all platform services with statistical
 * measurement (p50/p90/p95/p99/p999), throughput (ops/sec), memory tracking
 * (heap/RSS deltas), and per-iteration timing distributions.
 *
 * Usage:
 *   bun run benchmarks/run.ts                    # run all suites
 *   bun run benchmarks/run.ts kv d1              # run only specific suites
 *   bun run benchmarks/run.ts --output report.json
 *
 * Output: console table + benchmarks/reports/{timestamp}.json
 */

import * as fs from "fs";
import * as path from "path";
import { buildReport, formatTable, saveReport } from "./lib/reporter.ts";
import type { BenchmarkResult } from "./lib/runner.ts";

import { runKvBenchmarks } from "./services/kv.bench.ts";
import { runD1Benchmarks } from "./services/d1.bench.ts";
import { runR2Benchmarks } from "./services/r2.bench.ts";
import { runDurableObjectBenchmarks } from "./services/durable-objects.bench.ts";
import { runQueueBenchmarks } from "./services/queues.bench.ts";
import { runVectorizeBenchmarks } from "./services/vectorize.bench.ts";
import { runCacheBenchmarks } from "./services/cache.bench.ts";
import { runRateLimiterBenchmarks } from "./services/rate-limiter.bench.ts";
import { runSecretsBenchmarks } from "./services/secrets.bench.ts";
import { runAnalyticsBenchmarks } from "./services/analytics.bench.ts";
import { runHyperdriveBenchmarks } from "./services/hyperdrive.bench.ts";
import { runCronBenchmarks } from "./services/cron.bench.ts";
import { runStaticAssetBenchmarks } from "./services/static-assets.bench.ts";
import { runWorkerRuntimeBenchmarks } from "./services/runtime.bench.ts";

interface SuiteEntry {
  name: string;
  run: () => Promise<BenchmarkResult[]>;
}

const SUITES: SuiteEntry[] = [
  { name: "kv", run: runKvBenchmarks },
  { name: "d1", run: runD1Benchmarks },
  { name: "r2", run: runR2Benchmarks },
  { name: "durable-objects", run: runDurableObjectBenchmarks },
  { name: "queues", run: runQueueBenchmarks },
  { name: "vectorize", run: runVectorizeBenchmarks },
  { name: "cache", run: runCacheBenchmarks },
  { name: "rate-limiter", run: runRateLimiterBenchmarks },
  { name: "secrets", run: runSecretsBenchmarks },
  { name: "analytics", run: runAnalyticsBenchmarks },
  { name: "hyperdrive", run: runHyperdriveBenchmarks },
  { name: "cron", run: runCronBenchmarks },
  { name: "static-assets", run: runStaticAssetBenchmarks },
  { name: "runtime", run: runWorkerRuntimeBenchmarks },
];

function parseArgs(args: string[]): { suites: string[]; outputPath: string | null } {
  const suites: string[] = [];
  let outputPath: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--output" || arg === "-o") {
      outputPath = args[++i] ?? null;
    } else if (!arg.startsWith("-")) {
      suites.push(arg);
    }
  }

  return { suites, outputPath };
}

async function main(): Promise<void> {
  const { suites: requestedSuites, outputPath } = parseArgs(process.argv.slice(2));

  const toRun = requestedSuites.length > 0
    ? SUITES.filter((s) => requestedSuites.includes(s.name))
    : SUITES;

  if (toRun.length === 0) {
    console.error(`Unknown suites: ${requestedSuites.join(", ")}`);
    console.error(`Available suites: ${SUITES.map((s) => s.name).join(", ")}`);
    process.exit(1);
  }

  console.log("");
  console.log("=".repeat(80));
  console.log(`Platform Benchmark Suite — running ${toRun.length} of ${SUITES.length} suites`);
  console.log("=".repeat(80));
  console.log("");

  const allResults: BenchmarkResult[] = [];
  const overallStart = performance.now();

  for (const suite of toRun) {
    const suiteStart = performance.now();
    process.stdout.write(`Running suite: ${suite.name}... `);

    try {
      const results = await suite.run();
      allResults.push(...results);
      const suiteDurationMs = performance.now() - suiteStart;
      console.log(`done (${results.length} benchmarks in ${suiteDurationMs.toFixed(0)}ms)`);
    } catch (error) {
      console.log(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof Error && error.stack) {
        console.error(error.stack);
      }
    }
  }

  const overallDurationUs = (performance.now() - overallStart) * 1000;

  const report = buildReport(allResults, overallDurationUs);

  console.log(formatTable(report));

  // Save JSON report
  const reportsDir = path.join(import.meta.dir, "reports");
  fs.mkdirSync(reportsDir, { recursive: true });

  const finalOutputPath = outputPath ?? path.join(
    reportsDir,
    `benchmark-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );

  saveReport(report, finalOutputPath);
  console.log(`Report saved to: ${finalOutputPath}`);
  console.log("");
}

main().catch((err) => {
  console.error("Benchmark runner failed:", err);
  process.exit(1);
});
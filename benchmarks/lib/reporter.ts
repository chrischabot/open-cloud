import * as fs from "fs";
import * as os from "node:os";
import { formatBytes, formatDuration, formatOpsPerSec } from "./stats.ts";
import type { BenchmarkResult } from "./runner.ts";

export interface BenchmarkReport {
  /** ISO timestamp the report was generated */
  generatedAt: string;
  /** Total wall-clock time for all benchmarks (μs) */
  totalDurationUs: number;
  /** Platform/runtime info */
  environment: {
    runtime: string;
    runtimeVersion: string;
    platform: string;
    arch: string;
    cpuModel?: string;
    cpuCount?: number;
    totalMemoryBytes?: number;
  };
  /** All benchmark results, grouped by service */
  results: BenchmarkResult[];
  /** Aggregate stats per group */
  groups: Record<string, {
    benchmarkCount: number;
    totalDurationUs: number;
    fastestOp?: { name: string; tag?: string; opsPerSec: number };
    slowestOp?: { name: string; tag?: string; opsPerSec: number };
  }>;
}

export function buildReport(results: BenchmarkResult[], totalDurationUs: number): BenchmarkReport {
  const groups: BenchmarkReport["groups"] = {};

  for (const result of results) {
    if (!groups[result.group]) {
      groups[result.group] = {
        benchmarkCount: 0,
        totalDurationUs: 0,
      };
    }

    const group = groups[result.group]!;
    group.benchmarkCount += 1;
    group.totalDurationUs += result.totalDurationUs;

    if (!group.fastestOp || result.stats.opsPerSec > group.fastestOp.opsPerSec) {
      group.fastestOp = {
        name: result.name,
        tag: result.tag,
        opsPerSec: result.stats.opsPerSec,
      };
    }

    if (!group.slowestOp || result.stats.opsPerSec < group.slowestOp.opsPerSec) {
      group.slowestOp = {
        name: result.name,
        tag: result.tag,
        opsPerSec: result.stats.opsPerSec,
      };
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    totalDurationUs,
    environment: getEnvironment(),
    results,
    groups,
  };
}

function getEnvironment(): BenchmarkReport["environment"] {
  const env: BenchmarkReport["environment"] = {
    runtime: "unknown",
    runtimeVersion: "unknown",
    platform: process.platform,
    arch: process.arch,
  };

  if (typeof Bun !== "undefined") {
    env.runtime = "bun";
    env.runtimeVersion = Bun.version;
  } else {
    env.runtime = "node";
    env.runtimeVersion = process.version;
  }

  try {
    env.cpuCount = os.cpus().length;
    env.cpuModel = os.cpus()[0]?.model;
    env.totalMemoryBytes = os.totalmem();
  } catch {
    // Optional - if os module isn't available we just skip
  }

  return env;
}

function padRight(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

function padLeft(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : " ".repeat(n - s.length) + s;
}

/** Format the report as a console-friendly table. */
export function formatTable(report: BenchmarkReport): string {
  const lines: string[] = [];

  lines.push("");
  lines.push("=".repeat(140));
  lines.push(`Platform Benchmark Report`);
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Runtime: ${report.environment.runtime} ${report.environment.runtimeVersion} on ${report.environment.platform}/${report.environment.arch}`);
  if (report.environment.cpuModel) {
    lines.push(`CPU: ${report.environment.cpuModel} (${report.environment.cpuCount} cores)`);
  }
  if (report.environment.totalMemoryBytes) {
    lines.push(`Memory: ${formatBytes(report.environment.totalMemoryBytes)}`);
  }
  lines.push(`Total benchmarks: ${report.results.length}`);
  lines.push(`Total duration: ${formatDuration(report.totalDurationUs)}`);
  lines.push("=".repeat(140));

  // Group results by group
  const byGroup = new Map<string, BenchmarkResult[]>();
  for (const r of report.results) {
    if (!byGroup.has(r.group)) byGroup.set(r.group, []);
    byGroup.get(r.group)!.push(r);
  }

  for (const [groupName, groupResults] of byGroup) {
    lines.push("");
    lines.push(`[${groupName}]`);
    lines.push("-".repeat(140));

    // Table header
    lines.push(
      padRight("Operation", 38) + " " +
      padLeft("ops/s", 12) + " " +
      padLeft("mean", 11) + " " +
      padLeft("p50", 11) + " " +
      padLeft("p90", 11) + " " +
      padLeft("p99", 11) + " " +
      padLeft("p999", 11) + " " +
      padLeft("min", 11) + " " +
      padLeft("max", 11) + " " +
      padLeft("Δ heap", 11)
    );
    lines.push("-".repeat(140));

    for (const r of groupResults) {
      const opName = r.tag ? `${r.name} [${r.tag}]` : r.name;
      lines.push(
        padRight(opName, 38) + " " +
        padLeft(formatOpsPerSec(r.stats.opsPerSec), 12) + " " +
        padLeft(formatDuration(r.stats.mean), 11) + " " +
        padLeft(formatDuration(r.stats.p50), 11) + " " +
        padLeft(formatDuration(r.stats.p90), 11) + " " +
        padLeft(formatDuration(r.stats.p99), 11) + " " +
        padLeft(formatDuration(r.stats.p999), 11) + " " +
        padLeft(formatDuration(r.stats.min), 11) + " " +
        padLeft(formatDuration(r.stats.max), 11) + " " +
        padLeft(formatBytes(r.memDelta.heapUsed), 11)
      );
    }
  }

  lines.push("");
  lines.push("=".repeat(140));
  lines.push("Group Summary");
  lines.push("-".repeat(140));
  lines.push(
    padRight("Group", 25) + " " +
    padLeft("Benchmarks", 12) + " " +
    padLeft("Duration", 12) + " " +
    padRight("Fastest op", 40) + " " +
    padRight("Slowest op", 40)
  );
  lines.push("-".repeat(140));

  for (const [groupName, group] of Object.entries(report.groups)) {
    const fastest = group.fastestOp
      ? `${group.fastestOp.name}${group.fastestOp.tag ? ` [${group.fastestOp.tag}]` : ""} (${formatOpsPerSec(group.fastestOp.opsPerSec)})`
      : "—";
    const slowest = group.slowestOp
      ? `${group.slowestOp.name}${group.slowestOp.tag ? ` [${group.slowestOp.tag}]` : ""} (${formatOpsPerSec(group.slowestOp.opsPerSec)})`
      : "—";

    lines.push(
      padRight(groupName, 25) + " " +
      padLeft(String(group.benchmarkCount), 12) + " " +
      padLeft(formatDuration(group.totalDurationUs), 12) + " " +
      padRight(fastest, 40) + " " +
      padRight(slowest, 40)
    );
  }

  lines.push("=".repeat(140));
  lines.push("");

  return lines.join("\n");
}

/** Save the report as JSON to disk. */
export function saveReport(report: BenchmarkReport, outputPath: string): void {
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
}
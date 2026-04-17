import { computeStats, type Stats } from "./stats.ts";

export interface MemorySnapshot {
  /** Resident set size (bytes) */
  rss: number;
  /** Total V8/JSC heap size (bytes) */
  heapTotal: number;
  /** Used V8/JSC heap (bytes) */
  heapUsed: number;
  /** External memory (bytes) */
  external: number;
  /** ArrayBuffers (bytes) */
  arrayBuffers: number;
}

export interface BenchmarkResult {
  /** Name of the benchmark */
  name: string;
  /** Group/category (e.g. service name) */
  group: string;
  /** Optional sub-tag (e.g. payload size, batch size) */
  tag?: string;
  /** Statistical summary of per-operation timing */
  stats: Stats;
  /** Total wall-clock duration of the measurement phase (μs) */
  totalDurationUs: number;
  /** Memory snapshot before measurement phase */
  memBefore: MemorySnapshot;
  /** Memory snapshot after measurement phase */
  memAfter: MemorySnapshot;
  /** Memory delta (after - before) */
  memDelta: MemorySnapshot;
  /** Number of warmup iterations run */
  warmupIterations: number;
  /** Bytes processed per iteration if applicable (for throughput calculations) */
  bytesPerOp?: number;
  /** Total bytes processed during measurement (count × bytesPerOp) */
  totalBytes?: number;
}

export interface BenchmarkOptions {
  /** Group/category name */
  group: string;
  /** Benchmark name */
  name: string;
  /** Optional sub-tag */
  tag?: string;
  /** Number of warmup iterations (not measured) */
  warmup?: number;
  /** Number of measured iterations */
  iterations?: number;
  /** Maximum measurement duration in seconds (early exit) */
  maxDurationSec?: number;
  /** Bytes processed per iteration (for throughput calculations) */
  bytesPerOp?: number;
  /** Optional setup function run once before warmup. Returns context passed to fn. */
  setup?: () => Promise<unknown> | unknown;
  /** Optional teardown function run once after measurement */
  teardown?: (ctx: unknown) => Promise<void> | void;
  /** The function to benchmark. Receives setup context and iteration index. */
  fn: (ctx: unknown, i: number) => Promise<unknown> | unknown;
}

function snapshotMemory(): MemorySnapshot {
  const m = process.memoryUsage();
  return {
    rss: m.rss,
    heapTotal: m.heapTotal,
    heapUsed: m.heapUsed,
    external: m.external ?? 0,
    arrayBuffers: m.arrayBuffers ?? 0,
  };
}

function diffMemory(before: MemorySnapshot, after: MemorySnapshot): MemorySnapshot {
  return {
    rss: after.rss - before.rss,
    heapTotal: after.heapTotal - before.heapTotal,
    heapUsed: after.heapUsed - before.heapUsed,
    external: after.external - before.external,
    arrayBuffers: after.arrayBuffers - before.arrayBuffers,
  };
}

/**
 * Try to trigger garbage collection before measurement.
 * Bun exposes Bun.gc() which is the equivalent of --expose-gc in node.
 */
function tryGc(): void {
  try {
    if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
      Bun.gc(true);
    } else if (typeof globalThis.gc === "function") {
      globalThis.gc();
    }
  } catch {
    // GC unavailable; skip
  }
}

/**
 * Run a benchmark with warmup, statistical measurement, and memory tracking.
 */
export async function bench(options: BenchmarkOptions): Promise<BenchmarkResult> {
  const warmup = options.warmup ?? 100;
  const iterations = options.iterations ?? 1000;
  const maxDurationUs = (options.maxDurationSec ?? 10) * 1_000_000;

  // Setup
  const ctx = options.setup ? await options.setup() : undefined;

  try {
    // Warmup phase - not measured, helps the JIT settle
    for (let i = 0; i < warmup; i++) {
      await options.fn(ctx, i);
    }

    // Try to trigger GC so memory delta is meaningful
    tryGc();
    const memBefore = snapshotMemory();

    // Measurement phase - record per-iteration timing
    const samples: number[] = new Array(iterations);
    const measureStart = performance.now();

    let actualIterations = 0;
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      await options.fn(ctx, i);
      const t1 = performance.now();
      samples[i] = (t1 - t0) * 1000; // ms → μs
      actualIterations += 1;

      if ((t1 - measureStart) * 1000 > maxDurationUs) {
        break;
      }
    }

    const measureEnd = performance.now();
    const totalDurationUs = (measureEnd - measureStart) * 1000;

    const trimmed = samples.slice(0, actualIterations);

    // Snapshot memory after, without GC (we want to see what the workload retained)
    const memAfter = snapshotMemory();

    const stats = computeStats(trimmed, totalDurationUs);
    const memDelta = diffMemory(memBefore, memAfter);

    const result: BenchmarkResult = {
      name: options.name,
      group: options.group,
      tag: options.tag,
      stats,
      totalDurationUs,
      memBefore,
      memAfter,
      memDelta,
      warmupIterations: warmup,
    };

    if (options.bytesPerOp !== undefined) {
      result.bytesPerOp = options.bytesPerOp;
      result.totalBytes = options.bytesPerOp * actualIterations;
    }

    return result;
  } finally {
    if (options.teardown) {
      await options.teardown(ctx);
    }
  }
}
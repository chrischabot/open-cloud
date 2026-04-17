/**
 * Statistical analysis of benchmark timing samples.
 * All input values are durations in microseconds.
 */

export interface Stats {
  /** Sample count */
  count: number;
  /** Minimum value (μs) */
  min: number;
  /** Maximum value (μs) */
  max: number;
  /** Arithmetic mean (μs) */
  mean: number;
  /** Standard deviation (μs) */
  stddev: number;
  /** 50th percentile / median (μs) */
  p50: number;
  /** 90th percentile (μs) */
  p90: number;
  /** 95th percentile (μs) */
  p95: number;
  /** 99th percentile (μs) */
  p99: number;
  /** 99.9th percentile (μs) */
  p999: number;
  /** Operations per second (1_000_000 / mean) */
  opsPerSec: number;
  /** Operations per second based on the entire window (more accurate for high-throughput) */
  throughputOpsPerSec: number;
}

export function computeStats(samples: number[], totalDurationUs: number): Stats {
  if (samples.length === 0) {
    return {
      count: 0,
      min: 0,
      max: 0,
      mean: 0,
      stddev: 0,
      p50: 0,
      p90: 0,
      p95: 0,
      p99: 0,
      p999: 0,
      opsPerSec: 0,
      throughputOpsPerSec: 0,
    };
  }

  // Sort once for percentiles
  const sorted = samples.slice().sort((a, b) => a - b);

  const count = sorted.length;
  const sum = sorted.reduce((a, b) => a + b, 0);
  const mean = sum / count;

  // Variance via two-pass for numerical stability
  let variance = 0;
  for (const v of sorted) {
    const d = v - mean;
    variance += d * d;
  }
  variance /= count;
  const stddev = Math.sqrt(variance);

  return {
    count,
    min: sorted[0]!,
    max: sorted[count - 1]!,
    mean,
    stddev,
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    p999: percentile(sorted, 0.999),
    // Per-op throughput (1 sec / mean op time)
    opsPerSec: mean > 0 ? 1_000_000 / mean : 0,
    // Wall-clock throughput across the entire run
    throughputOpsPerSec: totalDurationUs > 0 ? (count * 1_000_000) / totalDurationUs : 0,
  };
}

/**
 * Linear-interpolation percentile.
 * @param sorted Pre-sorted ascending samples.
 * @param p Percentile in [0, 1].
 */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  if (p <= 0) return sorted[0]!;
  if (p >= 1) return sorted[sorted.length - 1]!;

  const idx = p * (sorted.length - 1);
  const lower = Math.floor(idx);
  const upper = Math.ceil(idx);
  const fraction = idx - lower;

  return sorted[lower]! * (1 - fraction) + sorted[upper]! * fraction;
}

/** Format microseconds into a human-readable string with appropriate units. */
export function formatDuration(us: number): string {
  if (us < 1) return `${(us * 1000).toFixed(2)}ns`;
  if (us < 1000) return `${us.toFixed(2)}μs`;
  if (us < 1_000_000) return `${(us / 1000).toFixed(2)}ms`;
  return `${(us / 1_000_000).toFixed(2)}s`;
}

/** Format ops/sec into a human-readable string with appropriate units. */
export function formatOpsPerSec(ops: number): string {
  if (ops >= 1_000_000) return `${(ops / 1_000_000).toFixed(2)}M ops/s`;
  if (ops >= 1000) return `${(ops / 1000).toFixed(2)}K ops/s`;
  return `${ops.toFixed(2)} ops/s`;
}

/** Format bytes into a human-readable string. */
export function formatBytes(bytes: number): string {
  if (bytes < 0) {
    return `-${formatBytes(-bytes)}`;
  }
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}
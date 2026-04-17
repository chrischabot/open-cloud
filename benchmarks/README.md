# Platform Benchmark Suite

Comprehensive performance benchmarks for all platform services. Measures latency distribution (p50/p90/p95/p99/p999), throughput (ops/sec), and memory usage.

## Usage

```bash
# Run all benchmarks
bun run benchmarks/run.ts

# Run specific suites
bun run benchmarks/run.ts kv d1 r2

# Save JSON report to a custom path
bun run benchmarks/run.ts --output my-report.json
```

## Available Suites

| Suite | Coverage |
|-------|----------|
| `kv` | KV namespace: get/put/delete/list/getWithMetadata at varying sizes |
| `d1` | D1 database: prepare/bind/run/all/first/raw/batch/exec |
| `r2` | R2 bucket: put/get/head/delete/list/multipart at varying sizes |
| `durable-objects` | DO storage get/put/delete/list/transaction, stub.fetch dispatch |
| `queues` | send/sendBatch, end-to-end produce + consume |
| `vectorize` | insert/upsert/query at varying topK and dimensions, getByIds, deleteByIds |
| `cache` | put/match/delete with small and medium response bodies |
| `rate-limiter` | limit() with hot keys and varied keys |
| `secrets` | setSecret/getSecret/deleteSecret/listSecrets |
| `analytics` | writeDataPoint with varying payloads, query |
| `hyperdrive` | connection string parsing |
| `cron` | parseCron, matchesCron, computeNextRun |
| `static-assets` | serve hot file, 304 If-None-Match, gzipped, 404 miss |
| `runtime` | dispatchFetch in in-process and isolate modes, with bindings and service bindings |

## Metrics Reported

Each benchmark records:

| Metric | Description |
|--------|-------------|
| `count` | Number of measured iterations |
| `min` | Fastest iteration (μs) |
| `max` | Slowest iteration (μs) |
| `mean` | Arithmetic mean (μs) |
| `stddev` | Standard deviation (μs) |
| `p50` | Median latency (μs) |
| `p90` | 90th percentile latency (μs) |
| `p95` | 95th percentile latency (μs) |
| `p99` | 99th percentile latency (μs) |
| `p999` | 99.9th percentile latency (μs) |
| `opsPerSec` | Throughput based on mean (1 / mean) |
| `throughputOpsPerSec` | Throughput based on wall-clock duration |
| `memBefore` | Memory snapshot before measurement (RSS, heap, external, ArrayBuffers) |
| `memAfter` | Memory snapshot after measurement |
| `memDelta` | Per-component memory deltas |
| `bytesPerOp` | Bytes processed per iteration (where applicable) |

## Methodology

1. **Setup phase** — fresh temp directory and service instance per benchmark
2. **Warmup phase** — 100 unmeasured iterations to settle the JIT
3. **GC trigger** — `Bun.gc(true)` before measurement to get a clean memory baseline
4. **Memory snapshot** — `process.memoryUsage()` before measurement
5. **Measurement phase** — N iterations with `performance.now()` timing per iteration (μs precision)
6. **Memory snapshot** — `process.memoryUsage()` after measurement
7. **Statistics** — sort samples, compute percentiles via linear interpolation
8. **Teardown phase** — close service instance, remove temp directory

## What's Excluded

- **Admin API** — `/__admin/*` endpoints are excluded as not user-facing
- **Workers AI** — requires external LLM provider (network-bound)
- **AI Gateway** — requires upstream provider (network-bound)
- **Browser Rendering** — requires Chrome/Puppeteer (heavy dependency)
- **MCP / OAuth** — protocol-heavy, not throughput-relevant
- **Email** — requires SMTP provider
- **Workflows** — long-running, not a tight loop benchmark

## Output

The runner produces:

1. **Console table** — formatted ops/sec, percentiles, and memory delta per benchmark
2. **JSON report** — full structured report at `benchmarks/reports/benchmark-{timestamp}.json` containing all raw data plus environment metadata (runtime, CPU, memory)

## Tips

- Run on a quiet machine for the most consistent results
- The benchmark suite takes 5-15 minutes for the full set
- Use specific suites (e.g. `bun run benchmarks/run.ts kv`) for fast iteration
- Compare JSON reports across runs to detect regressions
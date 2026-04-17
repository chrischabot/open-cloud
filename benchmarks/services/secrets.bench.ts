import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { bench, type BenchmarkResult } from "../lib/runner.ts";
import { createSecretsManager, type SecretsManager } from "../../src/services/secrets.ts";

const GROUP = "Secrets";

interface SecretsCtx {
  mgr: SecretsManager;
  dir: string;
}

async function setupSecrets(): Promise<SecretsCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-secrets-"));
  const mgr = createSecretsManager(dir, "bench-master-key-not-for-production");
  // Pre-populate for reads
  for (let i = 0; i < 1000; i++) {
    mgr.setSecret("worker-1", `KEY_${i}`, `secret-value-${i}`);
  }
  return { mgr, dir };
}

async function teardownSecrets(ctx: unknown): Promise<void> {
  const { mgr, dir } = ctx as SecretsCtx;
  mgr.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function runSecretsBenchmarks(): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  results.push(await bench({
    group: GROUP,
    name: "setSecret",
    tag: "encrypt + write",
    setup: setupSecrets,
    teardown: teardownSecrets,
    iterations: 2000,
    fn: (ctx, i) => {
      const c = ctx as SecretsCtx;
      c.mgr.setSecret("worker-bench", `SET_${i}`, `secret-value-${i}-with-some-content`);
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "getSecret",
    tag: "decrypt",
    setup: setupSecrets,
    teardown: teardownSecrets,
    iterations: 5000,
    fn: (ctx, i) => {
      const c = ctx as SecretsCtx;
      c.mgr.getSecret("worker-1", `KEY_${i % 1000}`);
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "getSecret",
    tag: "miss",
    setup: setupSecrets,
    teardown: teardownSecrets,
    iterations: 10000,
    fn: (ctx, i) => {
      const c = ctx as SecretsCtx;
      c.mgr.getSecret("worker-1", `MISSING_${i}`);
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "listSecrets",
    setup: setupSecrets,
    teardown: teardownSecrets,
    iterations: 1000,
    fn: (ctx) => {
      const c = ctx as SecretsCtx;
      c.mgr.listSecrets("worker-1");
    },
  }));

  results.push(await bench({
    group: GROUP,
    name: "deleteSecret",
    setup: async () => {
      const ctx = await setupSecrets();
      for (let i = 0; i < 3000; i++) {
        ctx.mgr.setSecret("worker-del", `DEL_${i}`, "v");
      }
      return ctx;
    },
    teardown: teardownSecrets,
    iterations: 3000,
    fn: (ctx, i) => {
      const c = ctx as SecretsCtx;
      c.mgr.deleteSecret("worker-del", `DEL_${i}`);
    },
  }));

  return results;
}
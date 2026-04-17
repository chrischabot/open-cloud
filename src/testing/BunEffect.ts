import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer } from "effect";
import { makeAppLayer } from "../app/layers.ts";
import type { PlatformConfig } from "../types.ts";

export interface TestLayerOptions {
  readonly dataDir?: string;
  readonly overrides?: Partial<PlatformConfig>;
}

export const runEffect = <A, E>(
  effect: Effect.Effect<A, E, never>,
): Promise<A> => Effect.runPromise(effect);

export const runEffectWith = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  layer: Layer.Layer<R>,
): Promise<A> => Effect.runPromise(effect.pipe(Effect.provide(layer)));

export const makeTestLayer = (options: TestLayerOptions = {}) => {
  const storage = options.dataDir
    ? { ...(options.overrides?.storage ?? {}), dataDir: options.dataDir }
    : options.overrides?.storage;

  return makeAppLayer({
    overrides: {
      ...(options.overrides ?? {}),
      ...(storage ? { storage } : {}),
    },
  });
};

export async function withTempDir<A>(
  run: (dir: string) => Promise<A> | A,
): Promise<A>;
export async function withTempDir<A>(
  prefix: string,
  run: (dir: string) => Promise<A> | A,
): Promise<A>;
export async function withTempDir<A>(
  prefixOrRun: string | ((dir: string) => Promise<A> | A),
  maybeRun?: (dir: string) => Promise<A> | A,
): Promise<A> {
  const prefix = typeof prefixOrRun === "string" ? prefixOrRun : "platform-test";
  const run = typeof prefixOrRun === "function" ? prefixOrRun : maybeRun;

  if (!run) {
    throw new Error("withTempDir requires a callback");
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));

  try {
    return await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
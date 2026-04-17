/**
 * Compatibility shim preserving the synchronous loadConfig/ensureDataDirs/getDataDir
 * API. Delegates to the pure TypeScript config defaults module.
 */
import * as path from "node:path";
import * as fs from "node:fs";
import { mergePlatformConfig } from "./core/config/defaults.ts";
import type { PlatformConfig } from "./types.ts";

/**
 * Load and validate platform configuration.
 */
export function loadConfig(overrides?: Partial<PlatformConfig>): PlatformConfig {
  return mergePlatformConfig(overrides);
}

/**
 * Ensure all platform data directories exist.
 */
export function ensureDataDirs(dataDir: string): void {
  const dirs = [
    dataDir,
    path.join(dataDir, "d1"),
    path.join(dataDir, "kv"),
    path.join(dataDir, "r2"),
    path.join(dataDir, "durable-objects"),
    path.join(dataDir, "queues"),
    path.join(dataDir, "vectorize"),
    path.join(dataDir, "logs"),
  ];

  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Get the data directory path for a specific service.
 */
export function getDataDir(config: PlatformConfig, service: string): string {
  return path.join(config.storage.dataDir, service);
}

export { validatePlatformConfig } from "./core/config/defaults.ts";
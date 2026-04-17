import * as fs from "node:fs";
import * as path from "node:path";
import { Context, Effect, Layer } from "effect";
import type { PlatformConfig } from "../../types.ts";
import {
  DirectoryEnsureError,
  type PlatformPathsError,
} from "../errors.ts";
import { PlatformConfigService } from "../config/PlatformConfigService.ts";

const DATA_SUBDIRECTORIES = [
  "d1",
  "kv",
  "r2",
  "durable-objects",
  "queues",
  "vectorize",
  "logs",
] as const;

export class PlatformPaths extends Context.Service<
  PlatformPaths,
  {
    readonly dataDir: string;
    readonly serviceDir: (name: string) => string;
    readonly ensureDirs: Effect.Effect<void, PlatformPathsError>;
  }
>()("@platform/core/PlatformPaths") {
  static readonly layer = Layer.effect(
    PlatformPaths,
    Effect.gen(function* () {
      const configService = yield* PlatformConfigService;
      const config = yield* configService.get;
      const dataDir = config.storage.dataDir;

      const ensureDirs = Effect.try({
        try: () => {
          const directories = [
            dataDir,
            ...DATA_SUBDIRECTORIES.map((segment) => path.join(dataDir, segment)),
          ];

          for (const directory of directories) {
            fs.mkdirSync(directory, { recursive: true });
          }
        },
        catch: (cause) =>
          new DirectoryEnsureError({
            message: `Failed to ensure platform data directories under "${dataDir}"`,
            cause,
          }),
      });

      return {
        dataDir,
        serviceDir: (name: string) => path.join(dataDir, name),
        ensureDirs,
      };
    }),
  );

  static readonly fromConfig = (config: PlatformConfig) =>
    PlatformPaths.layer.pipe(
      Layer.provide(PlatformConfigService.fromConfig(config)),
    );
}
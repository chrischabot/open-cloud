/**
 * Platform structured logging infrastructure.
 *
 * Exports pure helper functions for JSON structured logging used by the
 * legacy createLogger shim and service code. Also exports a noop Effect
 * Logger layer — the platform uses its own structured emitter rather than
 * the Effect runtime logger, so the noop layer is the intended production
 * configuration.
 */
import { Layer } from "effect";

export type PlatformLogLevel = "debug" | "info" | "warn" | "error";

export interface PlatformLogFields {
  [key: string]: unknown;
}

export interface StructuredLogInput {
  readonly level: PlatformLogLevel;
  readonly component: string;
  readonly message: string;
  readonly fields?: PlatformLogFields;
}

const LOG_LEVEL_PRIORITY: Record<PlatformLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const DEFAULT_LOG_LEVEL: PlatformLogLevel = "info";

export const COMPONENT_ANNOTATION_KEY = "component";

export function getActiveLogLevel(): PlatformLogLevel {
  const value = (process.env.PLATFORM_LOG_LEVEL ?? DEFAULT_LOG_LEVEL).toLowerCase();

  if (
    value === "debug" ||
    value === "info" ||
    value === "warn" ||
    value === "error"
  ) {
    return value;
  }

  return DEFAULT_LOG_LEVEL;
}

export function shouldLog(level: PlatformLogLevel): boolean {
  return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[getActiveLogLevel()];
}

export function normalizeLogValue(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }

  return value;
}

function writeConsoleLine(level: PlatformLogLevel, line: string): void {
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Emit a structured JSON log entry to the console.
 * This is the primary log emission function used by the legacy
 * createLogger shim and service code.
 */
export function emitStructuredEntry(
  level: PlatformLogLevel,
  component: string,
  message: string,
  fields: PlatformLogFields = {},
): void {
  if (!shouldLog(level)) {
    return;
  }

  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    component,
    message,
  };

  for (const [key, value] of Object.entries(fields)) {
    entry[key] = normalizeLogValue(value);
  }

  writeConsoleLine(level, JSON.stringify(entry));
}

/**
 * Emit a structured log entry from a StructuredLogInput descriptor.
 */
export function emitStructuredLog(input: StructuredLogInput): void {
  emitStructuredEntry(input.level, input.component, input.message, input.fields);
}

export function mapLogLevel(label: string): PlatformLogLevel {
  switch (label.toLowerCase()) {
    case "trace":
    case "debug":
      return "debug";
    case "warn":
    case "warning":
      return "warn";
    case "error":
    case "fatal":
      return "error";
    default:
      return "info";
  }
}

/**
 * Noop Effect Logger layer. The platform uses its own structured JSON
 * emitter (emitStructuredEntry) rather than the Effect runtime logger,
 * so no Effect Logger replacement is needed.
 */
export const platformLoggerLayer = Layer.empty;
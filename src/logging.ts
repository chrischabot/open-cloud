/**
 * Compatibility shim preserving the createLogger API.
 * Delegates log emission to core/observability/Logging.ts emitStructuredEntry.
 */
import {
  type PlatformLogLevel,
  emitStructuredEntry,
} from "./core/observability/Logging.ts";

export type LogLevel = PlatformLogLevel;

export interface LogFields {
  [key: string]: unknown;
}

export function createLogger(component: string) {
  return {
    debug(message: string, fields: LogFields = {}): void {
      emitStructuredEntry("debug", component, message, fields);
    },
    info(message: string, fields: LogFields = {}): void {
      emitStructuredEntry("info", component, message, fields);
    },
    warn(message: string, fields: LogFields = {}): void {
      emitStructuredEntry("warn", component, message, fields);
    },
    error(message: string, fields: LogFields = {}): void {
      emitStructuredEntry("error", component, message, fields);
    },
  };
}
/**
 * OpenTelemetry tracing configuration.
 *
 * Provides environment-based settings resolution for tracing.
 * Tracing is disabled by default. When tracing is not enabled,
 * a noop layer (Layer.empty) is used so the service graph
 * composes without requiring OpenTelemetry infrastructure.
 */
import { Layer } from "effect";

export interface TracingOptions {
  readonly enabled?: boolean;
  readonly serviceName?: string;
}

export interface TracingSettings {
  readonly enabled: boolean;
  readonly serviceName: string;
}

function parseBoolean(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on"
  );
}

/**
 * Resolve tracing settings from options and environment variables.
 */
export function resolveTracingSettings(options: TracingOptions = {}): TracingSettings {
  const envEnabled = process.env.PLATFORM_TRACING_ENABLED ?? "false";
  const envServiceName = process.env.PLATFORM_OTEL_SERVICE_NAME ?? "platform";

  return {
    enabled: options.enabled ?? parseBoolean(envEnabled),
    serviceName: options.serviceName ?? envServiceName,
  };
}

/**
 * Check if tracing is enabled based on options and environment.
 */
export function isTracingEnabled(options: TracingOptions = {}): boolean {
  return resolveTracingSettings(options).enabled;
}

/** Noop tracing layer used when tracing is disabled. */
export const noopTracingLayer = Layer.empty;

/**
 * Build a tracing layer from options. Returns the noop layer when
 * tracing is disabled (which is the default).
 */
export const makeTracingLayer = (_options: TracingOptions = {}) => noopTracingLayer;

/** Default tracing layer (noop, since tracing is disabled by default). */
export const tracingLayer = noopTracingLayer;
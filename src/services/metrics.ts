/**
 * Prometheus-compatible metrics collector.
 *
 * Gathers statistics from platform services and exposes them in
 * Prometheus text exposition format. Designed to be called from
 * the admin API handler in server.ts.
 */

export interface MetricsSources {
  runtime: {
    workers: number;
    routes: number;
    activeInvocations: number;
    pendingWaitUntil: number;
  };
  queues: {
    consumers: number;
    activeDeliveries: number;
    pollInProgress: boolean;
  };
  durableObjects: {
    instances: number;
    busyInstances: number;
    restoredAlarms: number;
  };
  server: {
    inFlightRequests: number;
    shuttingDown: boolean;
  };
}

function line(name: string, value: number, labels?: Record<string, string>): string {
  if (labels && Object.keys(labels).length > 0) {
    const labelStr = Object.entries(labels)
      .map(([k, v]) => `${k}="${v}"`)
      .join(",");
    return `${name}{${labelStr}} ${value}`;
  }
  return `${name} ${value}`;
}

function helpLine(name: string, help: string): string {
  return `# HELP ${name} ${help}`;
}

function typeLine(name: string, type: "gauge" | "counter" | "histogram"): string {
  return `# TYPE ${name} ${type}`;
}

/**
 * Render platform metrics in Prometheus text exposition format.
 */
export function renderMetrics(sources: MetricsSources): string {
  const lines: string[] = [];

  // Runtime metrics
  lines.push(helpLine("platform_workers_total", "Number of deployed workers"));
  lines.push(typeLine("platform_workers_total", "gauge"));
  lines.push(line("platform_workers_total", sources.runtime.workers));
  lines.push("");

  lines.push(helpLine("platform_routes_total", "Number of registered routes"));
  lines.push(typeLine("platform_routes_total", "gauge"));
  lines.push(line("platform_routes_total", sources.runtime.routes));
  lines.push("");

  lines.push(helpLine("platform_active_invocations", "Number of currently executing worker invocations"));
  lines.push(typeLine("platform_active_invocations", "gauge"));
  lines.push(line("platform_active_invocations", sources.runtime.activeInvocations));
  lines.push("");

  lines.push(helpLine("platform_pending_wait_until", "Number of pending waitUntil background tasks"));
  lines.push(typeLine("platform_pending_wait_until", "gauge"));
  lines.push(line("platform_pending_wait_until", sources.runtime.pendingWaitUntil));
  lines.push("");

  // Queue metrics
  lines.push(helpLine("platform_queue_consumers", "Number of registered queue consumers"));
  lines.push(typeLine("platform_queue_consumers", "gauge"));
  lines.push(line("platform_queue_consumers", sources.queues.consumers));
  lines.push("");

  lines.push(helpLine("platform_queue_active_deliveries", "Number of in-flight queue deliveries"));
  lines.push(typeLine("platform_queue_active_deliveries", "gauge"));
  lines.push(line("platform_queue_active_deliveries", sources.queues.activeDeliveries));
  lines.push("");

  lines.push(helpLine("platform_queue_poll_in_progress", "Whether queue polling is currently executing"));
  lines.push(typeLine("platform_queue_poll_in_progress", "gauge"));
  lines.push(line("platform_queue_poll_in_progress", sources.queues.pollInProgress ? 1 : 0));
  lines.push("");

  // Durable Object metrics
  lines.push(helpLine("platform_durable_object_instances", "Number of loaded Durable Object instances"));
  lines.push(typeLine("platform_durable_object_instances", "gauge"));
  lines.push(line("platform_durable_object_instances", sources.durableObjects.instances));
  lines.push("");

  lines.push(helpLine("platform_durable_object_busy_instances", "Number of Durable Object instances currently processing"));
  lines.push(typeLine("platform_durable_object_busy_instances", "gauge"));
  lines.push(line("platform_durable_object_busy_instances", sources.durableObjects.busyInstances));
  lines.push("");

  lines.push(helpLine("platform_durable_object_restored_alarms", "Number of restored Durable Object alarms"));
  lines.push(typeLine("platform_durable_object_restored_alarms", "gauge"));
  lines.push(line("platform_durable_object_restored_alarms", sources.durableObjects.restoredAlarms));
  lines.push("");

  // Server metrics
  lines.push(helpLine("platform_http_in_flight_requests", "Number of HTTP requests currently being processed"));
  lines.push(typeLine("platform_http_in_flight_requests", "gauge"));
  lines.push(line("platform_http_in_flight_requests", sources.server.inFlightRequests));
  lines.push("");

  lines.push(helpLine("platform_shutting_down", "Whether the server is in shutdown mode"));
  lines.push(typeLine("platform_shutting_down", "gauge"));
  lines.push(line("platform_shutting_down", sources.server.shuttingDown ? 1 : 0));
  lines.push("");

  return lines.join("\n") + "\n";
}
import {
  exportSpansFailOpen as coreExportSpansFailOpen,
  getTelemetryConfig as coreGetTelemetryConfig,
  newSpanId,
  newTraceId,
  withTelemetrySpan as coreWithTelemetrySpan,
  type ExportSpansOptions,
  type SpanRecord,
  type TelemetryConfig,
} from '@agent-fabric/core/otel';

export { newSpanId, newTraceId };
export type { ExportSpansOptions, SpanRecord, TelemetryConfig };

const DEFAULT_SERVICE_NAME = 'af-rsch';
const SCOPE_NAME = 'af-rsch.telemetry';
const SCOPE_VERSION = '1.0.0';

export function getTelemetryConfig(env?: NodeJS.ProcessEnv): TelemetryConfig {
  return coreGetTelemetryConfig(env, DEFAULT_SERVICE_NAME);
}

/**
 * Fail-open non-blocking OTLP/HTTP JSON span export (compatible with Langfuse
 * /api/public/otel/v1/traces and any standard OTLP HTTP collector).
 */
export function exportSpansFailOpen(
  spans: SpanRecord[],
  options?: ExportSpansOptions,
): Promise<void> {
  return coreExportSpansFailOpen(spans, {
    defaultServiceName: DEFAULT_SERVICE_NAME,
    scopeName: SCOPE_NAME,
    scopeVersion: SCOPE_VERSION,
    ...options,
  });
}

export function withTelemetrySpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: (spanCtx: { traceId: string; spanId: string }) => Promise<T>,
  parent?: { traceId: string; parentSpanId?: string },
  options?: ExportSpansOptions,
): Promise<T> {
  return coreWithTelemetrySpan(name, attributes, fn, parent, {
    defaultServiceName: DEFAULT_SERVICE_NAME,
    scopeName: SCOPE_NAME,
    scopeVersion: SCOPE_VERSION,
    ...options,
  });
}

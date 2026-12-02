import crypto from 'node:crypto';
import { getEnvBool, getEnvOrFile } from '../config/env';

export type TelemetryConfig = {
  enabled: boolean;
  endpoint: string;
  headers: Record<string, string>;
  serviceName: string;
};

export type SpanRecord = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, string | number | boolean>;
  statusCode: 1 | 2; // 1 = OK, 2 = ERROR
  statusMessage?: string;
};

function parseHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || !raw.trim()) return out;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    } catch {
      // fall through to key=value parsing
    }
  }
  for (const part of trimmed.split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k && v) out[k] = v;
    }
  }
  return out;
}

export function getTelemetryConfig(): TelemetryConfig {
  const endpoint = (getEnvOrFile('OTEL_EXPORTER_OTLP_ENDPOINT') || '')
    .trim()
    .replace(/\/+$/, '');
  const enabled = getEnvBool('OTEL_ENABLED', Boolean(endpoint)) && Boolean(endpoint);
  const rawHeaders = getEnvOrFile('OTEL_EXPORTER_OTLP_HEADERS');
  const serviceName = (
    getEnvOrFile('OTEL_SERVICE_NAME') || 'af-rsch'
  ).trim();

  return {
    enabled,
    endpoint,
    headers: parseHeaders(rawHeaders),
    serviceName,
  };
}

function toOtlpAttributes(
  attrs: Record<string, string | number | boolean>,
): Array<{ key: string; value: Record<string, any> }> {
  return Object.entries(attrs).map(([key, val]) => {
    if (typeof val === 'boolean') {
      return { key, value: { boolValue: val } };
    }
    if (typeof val === 'number') {
      return Number.isInteger(val)
        ? { key, value: { intValue: String(val) } }
        : { key, value: { doubleValue: val } };
    }
    return { key, value: { stringValue: String(val).slice(0, 512) } };
  });
}

/**
 * Fail-open non-blocking OTLP/HTTP JSON span export (compatible with Langfuse
 * /api/public/otel/v1/traces and any standard OTLP HTTP collector).
 */
export function exportSpansFailOpen(spans: SpanRecord[]): void {
  if (spans.length === 0) return;
  const cfg = getTelemetryConfig();
  if (!cfg.enabled || !cfg.endpoint) return;

  const url = cfg.endpoint.endsWith('/v1/traces')
    ? cfg.endpoint
    : `${cfg.endpoint}/v1/traces`;

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            {
              key: 'service.name',
              value: { stringValue: cfg.serviceName },
            },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'af-rsch.telemetry', version: '1.0.0' },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: 1,
              startTimeUnixNano: s.startTimeUnixNano,
              endTimeUnixNano: s.endTimeUnixNano,
              attributes: toOtlpAttributes(s.attributes),
              status: {
                code: s.statusCode,
                ...(s.statusMessage ? { message: s.statusMessage } : {}),
              },
            })),
          },
        ],
      },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  fetch(url, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      'Content-Type': 'application/json',
      ...cfg.headers,
    },
    body: JSON.stringify(payload),
  })
    .catch((err) => {
      console.warn(
        'OTLP telemetry export fail-open:',
        err instanceof Error ? err.message : err,
      );
    })
    .finally(() => clearTimeout(timer));
}

export function newTraceId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function newSpanId(): string {
  return crypto.randomBytes(8).toString('hex');
}

export async function withTelemetrySpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: (spanCtx: { traceId: string; spanId: string }) => Promise<T>,
  parent?: { traceId: string; parentSpanId?: string },
): Promise<T> {
  const traceId = parent?.traceId || newTraceId();
  const spanId = newSpanId();
  const startNs = (BigInt(Date.now()) * BigInt(1_000_000)).toString();

  try {
    const result = await fn({ traceId, spanId });
    const endNs = (BigInt(Date.now()) * BigInt(1_000_000)).toString();
    exportSpansFailOpen([
      {
        traceId,
        spanId,
        parentSpanId: parent?.parentSpanId,
        name,
        startTimeUnixNano: startNs,
        endTimeUnixNano: endNs,
        attributes,
        statusCode: 1,
      },
    ]);
    return result;
  } catch (err: any) {
    const endNs = (BigInt(Date.now()) * BigInt(1_000_000)).toString();
    exportSpansFailOpen([
      {
        traceId,
        spanId,
        parentSpanId: parent?.parentSpanId,
        name,
        startTimeUnixNano: startNs,
        endTimeUnixNano: endNs,
        attributes,
        statusCode: 2,
        statusMessage: err?.message || String(err),
      },
    ]);
    throw err;
  }
}

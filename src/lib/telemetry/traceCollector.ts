import { AsyncLocalStorage } from 'node:async_hooks';
import type { PipelineTraceData, PipelineTraceStage } from '../types';
import type { RerankReason } from '../models/reranker';
import { exportSpansFailOpen, newSpanId, newTraceId, SpanRecord } from './otel';

export class PipelineTraceCollector {
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly piiScrubEnabled: boolean;
  readonly requestedMode: string;
  resolvedMode?: string;
  readonly requestedThinkingLevel?: 'auto' | 'off' | 'low' | 'medium' | 'high';
  thinkingLevel?: 'off' | 'low' | 'medium' | 'high';
  private readonly startedAtMs: number;
  private readonly startNs: string;
  private readonly stages: PipelineTraceStage[] = [];
  private readonly spans: SpanRecord[] = [];
  private piiRedacted = false;
  private readonly piiEntityTypes = new Set<string>();
  private reranked = false;
  /** Set when any rerank in this run was wanted but did not happen. */
  rerankSkipReason?: RerankReason;
  private readonly scraperBackends = new Set<string>();

  constructor(
    private readonly meta: {
      mode: string;
      sources: string[];
      piiScrub?: boolean;
      thinkingLevel?: 'auto' | 'off' | 'low' | 'medium' | 'high';
    },
  ) {
    this.traceId = newTraceId();
    this.rootSpanId = newSpanId();
    this.piiScrubEnabled = Boolean(meta.piiScrub);
    this.requestedMode = meta.mode;
    this.resolvedMode = meta.mode !== 'auto' ? meta.mode : undefined;
    this.requestedThinkingLevel = meta.thinkingLevel;
    this.thinkingLevel =
      meta.thinkingLevel && meta.thinkingLevel !== 'auto'
        ? meta.thinkingLevel
        : undefined;
    this.startedAtMs = Date.now();
    this.startNs = (BigInt(this.startedAtMs) * BigInt(1_000_000)).toString();
  }

  async runStage<T>(
    name: string,
    opts: {
      model?: string;
      resolveModel?: () => string | undefined;
      statusOkDetail?: string;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    const t0 = Date.now();
    const sNs = (BigInt(t0) * BigInt(1_000_000)).toString();
    try {
      const res = await fn();
      const t1 = Date.now();
      const finalModel = opts.resolveModel?.() || opts.model;
      this.stages.push({
        name,
        durationMs: t1 - t0,
        model: finalModel,
        status: 'ok',
        detail: opts.statusOkDetail,
      });
      this.spans.push({
        traceId: this.traceId,
        spanId: newSpanId(),
        parentSpanId: this.rootSpanId,
        name: `af-rsch.${name}`,
        startTimeUnixNano: sNs,
        endTimeUnixNano: (BigInt(t1) * BigInt(1_000_000)).toString(),
        attributes: {
          ...(finalModel ? { 'af-rsch.model': finalModel } : {}),
          'af-rsch.mode': this.meta.mode,
        },
        statusCode: 1,
      });
      return res;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const t1 = Date.now();
      this.stages.push({
        name,
        durationMs: t1 - t0,
        model: opts.model,
        status: 'error',
        detail: errMsg,
      });
      this.spans.push({
        traceId: this.traceId,
        spanId: newSpanId(),
        parentSpanId: this.rootSpanId,
        name: `af-rsch.${name}`,
        startTimeUnixNano: sNs,
        endTimeUnixNano: (BigInt(t1) * BigInt(1_000_000)).toString(),
        attributes: { 'af-rsch.mode': this.meta.mode },
        statusCode: 2,
        statusMessage: errMsg,
      });
      throw err;
    }
  }

  setResolvedMode(mode: string) {
    this.resolvedMode = mode;
  }

  setResolvedThinkingLevel(level: 'off' | 'low' | 'medium' | 'high') {
    this.thinkingLevel = level;
  }

  recordPiiRedaction(entityTypes: string[]) {
    this.piiRedacted = true;
    for (const t of entityTypes || []) {
      if (t) this.piiEntityTypes.add(t);
    }
  }

  recordRerank(used: boolean) {
    if (used) this.reranked = true;
  }

  recordRerankSkip(reason: RerankReason) {
    if (this.rerankSkipReason !== 'timeout') this.rerankSkipReason = reason;
  }

  recordScraperBackend(backend: string) {
    if (backend && backend !== 'error' && backend !== 'blocked') {
      this.scraperBackends.add(backend);
    }
  }

  finish(extra?: { sourceCount?: number; outputTokensApprox?: number }): PipelineTraceData {
    const endedAtMs = Date.now();
    const totalDurationMs = endedAtMs - this.startedAtMs;

    const data: PipelineTraceData = {
      traceId: this.traceId,
      mode:
        this.requestedMode === 'auto' && this.resolvedMode
          ? `auto → ${this.resolvedMode}`
          : this.resolvedMode || this.meta.mode,
      sources: this.meta.sources,
      totalDurationMs,
      stages: this.stages,
      piiRedacted: this.piiRedacted,
      piiEntityTypes: Array.from(this.piiEntityTypes),
      reranked: this.reranked,
      scraperBackends: Array.from(this.scraperBackends),
      sourceCount: extra?.sourceCount ?? 0,
      outputTokensApprox: extra?.outputTokensApprox ?? 0,
      thinkingLevel:
        this.requestedThinkingLevel === 'auto' && this.thinkingLevel
          ? `auto → ${this.thinkingLevel}`
          : this.thinkingLevel || this.requestedThinkingLevel,
    };

    const rootSpan: SpanRecord = {
      traceId: this.traceId,
      spanId: this.rootSpanId,
      name: 'af-rsch.search.pipeline',
      startTimeUnixNano: this.startNs,
      endTimeUnixNano: (BigInt(endedAtMs) * BigInt(1_000_000)).toString(),
      attributes: {
        'af-rsch.mode': data.mode,
        'af-rsch.sources': data.sources.join(','),
        'af-rsch.source_count': data.sourceCount,
        'af-rsch.pii_redacted': data.piiRedacted,
        'af-rsch.reranked': data.reranked,
        'af-rsch.output_tokens_approx': data.outputTokensApprox,
      },
      statusCode: 1,
    };

    exportSpansFailOpen([rootSpan, ...this.spans]);
    return data;
  }
}

const traceStorage = new AsyncLocalStorage<PipelineTraceCollector>();

export function runWithPipelineTrace<T>(
  collector: PipelineTraceCollector,
  fn: () => Promise<T>,
): Promise<T> {
  return traceStorage.run(collector, fn);
}

export function getActivePipelineTrace(): PipelineTraceCollector | undefined {
  return traceStorage.getStore();
}

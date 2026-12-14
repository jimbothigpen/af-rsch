'use client';

import { useState } from 'react';
import { Activity, ChevronDown, ChevronUp, ShieldCheck } from 'lucide-react';
import { Section } from '@/lib/hooks/useChat';
import { TraceBlock } from '@/lib/types';

const PipelineTrace = ({ section }: { section: Section }) => {
  const [expanded, setExpanded] = useState(false);

  const traceBlock = (section.message?.responseBlocks || []).find(
    (b) => b.type === 'trace',
  ) as TraceBlock | undefined;

  if (!traceBlock?.data) return null;
  const trace = traceBlock.data;

  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {trace.piiRedacted && (
          <span
            title={
              trace.piiEntityTypes.length > 0
                ? `Scrubbed before web search: ${trace.piiEntityTypes.join(', ')}`
                : 'Sensitive PII was scrubbed before outbound web search'
            }
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-af-status-success/15 text-af-status-success dark:text-af-status-success border border-af-status-success/30"
          >
            <ShieldCheck size={12} />
            PII Redacted
            {trace.piiEntityTypes.length > 0
              ? ` (${trace.piiEntityTypes.slice(0, 3).join(', ')})`
              : ''}
          </span>
        )}

        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs border border-light-200 dark:border-dark-200 text-af-dark-primary/65 dark:text-af-light-primary/65 hover:bg-light-200/70 dark:hover:bg-dark-200/70 transition"
        >
          <Activity size={12} className="text-af-accent-500" />
          <span>
            Trace · {(trace.totalDurationMs / 1000).toFixed(2)}s ·{' '}
            {trace.stages.length} stages
            {trace.reranked ? ' · reranked' : ''}
          </span>
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
        </button>
      </div>

      {expanded && (
        <div className="rounded-lg border border-light-200 dark:border-dark-200 bg-light-secondary/60 dark:bg-dark-secondary/60 p-3 text-xs space-y-2">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-af-dark-primary/65 dark:text-af-light-primary/65">
            <span>
              Mode: <strong className="text-af-dark-primary dark:text-af-light-primary">{trace.mode}</strong>
            </span>
            {trace.thinkingLevel && (
              <span>
                Thinking:{' '}
                <strong className="text-af-dark-primary dark:text-af-light-primary">
                  {trace.thinkingLevel}
                </strong>
              </span>
            )}
            <span>
              Sources:{' '}
              <strong className="text-af-dark-primary dark:text-af-light-primary">
                {trace.sources.join(', ') || 'none'}
              </strong>{' '}
              ({trace.sourceCount} hits)
            </span>
            {trace.scraperBackends.length > 0 && (
              <span>
                Scraper:{' '}
                <strong className="text-af-dark-primary dark:text-af-light-primary">
                  {trace.scraperBackends.join(', ')}
                </strong>
              </span>
            )}
            <span>
              Output: ~<strong className="text-af-dark-primary dark:text-af-light-primary">{trace.outputTokensApprox}</strong>{' '}
              tokens
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1">
            {trace.stages.map((st, idx) => (
              <div
                key={`${st.name}-${idx}`}
                className="flex items-center justify-between px-2.5 py-1.5 rounded bg-light-primary dark:bg-dark-primary border border-light-200 dark:border-dark-200"
              >
                <div className="min-w-0">
                  <span className="font-medium text-af-dark-primary dark:text-af-light-primary">
                    {st.name}
                  </span>
                  {st.model && (
                    <span className="ml-1.5 text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                      ({st.model})
                    </span>
                  )}
                </div>
                <span
                  className={
                    st.status === 'error'
                      ? 'text-af-status-error font-medium'
                      : 'text-af-dark-primary/60 dark:text-af-light-primary/60'
                  }
                >
                  {st.durationMs}ms
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default PipelineTrace;

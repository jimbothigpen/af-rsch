'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import {
  Button,
  EmptyState,
  Input,
  PageHeader,
  RequestState,
  Select,
  Switch,
} from '@agent-fabric/core/ui';
import {
  ArrowLeft,
  ArrowRight,
  Clock,
  ExternalLink,
  Search as SearchIcon,
  Sparkles,
} from 'lucide-react';
import PageGate from '@/components/Auth/PageGate';

type WebResult = {
  rank: number;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  summary: string;
  publishedDate?: string;
  engines?: string[];
  category?: string;
};

type WebSearchResponse = {
  query: string;
  overview: string | null;
  results: WebResult[];
  suggestions: string[];
  page: number;
  totalReturned: number;
  durationMs: number;
  reranked: boolean;
  summarized: boolean;
};

const RESULT_COUNTS = [5, 10, 15, 20, 30];

const CATEGORIES = [
  { key: 'all', label: 'All', value: undefined },
  { key: 'it', label: 'Tech / IT', value: ['it'] },
  { key: 'science', label: 'Science', value: ['science'] },
  { key: 'files', label: 'Files', value: ['files'] },
];

const TIME_RANGES = [
  { value: '', label: 'Any time' },
  { value: 'day', label: 'Past 24 hours' },
  { value: 'week', label: 'Past week' },
  { value: 'month', label: 'Past month' },
  { value: 'year', label: 'Past year' },
];

function WebSearchInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialQ = searchParams.get('q') || '';

  const [queryInput, setQueryInput] = useState(initialQ);
  const [activeQuery, setActiveQuery] = useState(initialQ);
  const [categoryKey, setCategoryKey] = useState('all');
  const [timeRange, setTimeRange] = useState('');
  const [limit, setLimit] = useState<number>(10);
  const [summarize, setSummarize] = useState(true);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<WebSearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const savedLimit = Number.parseInt(
        localStorage.getItem('webSearchLimit') || '10',
        10,
      );
      if (RESULT_COUNTS.includes(savedLimit)) setLimit(savedLimit);
    } catch {}
  }, []);

  const executeSearch = useCallback(
    async (opts: {
      q: string;
      catKey: string;
      tr: string;
      lim: number;
      sum: boolean;
      pg: number;
    }) => {
      const trimmed = opts.q.trim();
      if (!trimmed) return;
      setLoading(true);
      setError(null);
      setActiveQuery(trimmed);

      const catObj = CATEGORIES.find((c) => c.key === opts.catKey);

      try {
        const res = await fetch('/api/web-search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: trimmed,
            limit: opts.lim,
            page: opts.pg,
            categories: catObj?.value,
            timeRange: opts.tr || undefined,
            rerank: true,
            summarize: opts.sum,
          }),
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.error || `HTTP ${res.status}`);
        }
        setData(json);
      } catch (err) {
        setError((err as Error)?.message || 'Web search failed');
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (initialQ.trim()) {
      setQueryInput(initialQ);
      let initialLim = 10;
      try {
        const saved = Number.parseInt(
          localStorage.getItem('webSearchLimit') || '10',
          10,
        );
        if (RESULT_COUNTS.includes(saved)) initialLim = saved;
      } catch {}
      void executeSearch({
        q: initialQ,
        catKey: 'all',
        tr: '',
        lim: initialLim,
        sum: true,
        pg: 1,
      });
    }
  }, [initialQ, executeSearch]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = queryInput.trim();
    if (!trimmed) return;
    setPage(1);
    router.replace(`/search?q=${encodeURIComponent(trimmed)}`, { scroll: false });
    void executeSearch({
      q: trimmed,
      catKey: categoryKey,
      tr: timeRange,
      lim: limit,
      sum: summarize,
      pg: 1,
    });
  };

  const triggerFilterRefresh = (next: {
    catKey?: string;
    tr?: string;
    lim?: number;
    sum?: boolean;
    pg?: number;
  }) => {
    const nextCat = next.catKey ?? categoryKey;
    const nextTr = next.tr ?? timeRange;
    const nextLim = next.lim ?? limit;
    const nextSum = next.sum ?? summarize;
    const nextPg = next.pg ?? 1;
    setCategoryKey(nextCat);
    setTimeRange(nextTr);
    setLimit(nextLim);
    if (next.lim !== undefined) {
      try {
        localStorage.setItem('webSearchLimit', String(nextLim));
      } catch {}
    }
    setSummarize(nextSum);
    setPage(nextPg);
    if (activeQuery.trim()) {
      void executeSearch({
        q: activeQuery,
        catKey: nextCat,
        tr: nextTr,
        lim: nextLim,
        sum: nextSum,
        pg: nextPg,
      });
    }
  };

  return (
    <div className="py-8 lg:py-10 pb-28 lg:pb-12 space-y-6">
      <PageHeader
        title="Web Search"
        description="Direct ranked search results without full AI synthesis, plus an optional brief overview of returned links."
      />

      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="flex items-center gap-2">
          <Input
            aria-label="Search the web"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            placeholder="Search the web directly..."
            wrapperClassName="flex-1"
            autoFocus
          />
          <Button
            type="submit"
            variant="primary"
            size="sm"
            busy={loading}
            disabled={loading || !queryInput.trim()}
            className="shrink-0"
          >
            <SearchIcon className="w-3.5 h-3.5" />
            Search
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            {CATEGORIES.map((c) => (
              <Button
                key={c.key}
                type="button"
                variant={categoryKey === c.key ? 'primary' : 'secondary'}
                size="sm"
                onClick={() => triggerFilterRefresh({ catKey: c.key, pg: 1 })}
              >
                {c.label}
              </Button>
            ))}

            <div className="flex items-center gap-1 ml-1">
              <Clock className="w-3.5 h-3.5 text-af-dark-primary/45 dark:text-af-light-primary/45" />
              <Select
                aria-label="Time range"
                value={timeRange}
                onChange={(e) => triggerFilterRefresh({ tr: e.target.value, pg: 1 })}
                options={TIME_RANGES}
              />
            </div>

            <div className="flex items-center gap-1 ml-1">
              <span className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                Results:
              </span>
              <Select
                aria-label="Number of results"
                value={String(limit)}
                onChange={(e) =>
                  triggerFilterRefresh({
                    lim: Number.parseInt(e.target.value, 10) || 10,
                    pg: 1,
                  })
                }
                options={RESULT_COUNTS.map((n) => ({
                  value: String(n),
                  label: String(n),
                }))}
              />
            </div>
          </div>

          <Switch
            checked={summarize}
            onCheckedChange={(val) => triggerFilterRefresh({ sum: val, pg: page })}
            label="Brief summary"
          />
        </div>
      </form>

      {(error || (loading && !data)) && (
        <RequestState loading={loading} error={error} loadingLabel="Searching..." />
      )}

      {data && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
            <div className="flex items-center gap-2">
              <span>
                {data.totalReturned} result{data.totalReturned === 1 ? '' : 's'} (page {data.page}) in{' '}
                {(data.durationMs / 1000).toFixed(2)}s
              </span>
              {data.reranked && (
                <span className="text-xs px-1.5 py-0.5 rounded-full bg-af-status-success/15 text-af-status-success dark:text-af-status-success border border-af-status-success/30">
                  Reranked
                </span>
              )}
            </div>
            <Link
              href={`/?q=${encodeURIComponent(data.query)}`}
              className="inline-flex items-center gap-1 text-af-accent-600 dark:text-af-accent-500 hover:underline font-medium"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Research this with AI →
            </Link>
          </div>

          {data.overview && (
            <div className="rounded-xl border border-af-accent-500/25 bg-af-accent-500/5 dark:bg-af-accent-500/10 p-4 space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-af-accent-600 dark:text-af-accent-500">
                <Sparkles className="w-3.5 h-3.5" />
                Brief Summary of Results
              </div>
              <p className="text-sm text-af-dark-primary/85 dark:text-af-light-primary/85 leading-relaxed">
                {data.overview}
              </p>
            </div>
          )}

          {data.results.length === 0 ? (
            <EmptyState title={`No search results matched “${data.query}”.`} />
          ) : (
            <div className="space-y-4">
              {data.results.map((item) => (
                <article
                  key={`${item.rank}-${item.url}`}
                  className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary p-4 hover:border-af-accent-500/40 transition space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-af-dark-primary/5 dark:bg-af-light-primary/10">
                        {item.rank}
                      </span>
                      <span className="truncate font-medium text-af-dark-primary/65 dark:text-af-light-primary/65">
                        {item.domain}
                      </span>
                      {item.publishedDate && (
                        <span className="shrink-0">· {item.publishedDate.slice(0, 10)}</span>
                      )}
                    </div>
                    {item.engines && item.engines.length > 0 && (
                      <div className="flex items-center gap-1 shrink-0">
                        {item.engines.slice(0, 3).map((eng) => (
                          <span
                            key={eng}
                            className="text-xs px-1.5 py-0.5 rounded bg-af-dark-primary/5 dark:bg-af-light-primary/10"
                          >
                            {eng}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <a
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group inline-flex items-start gap-1.5 text-base font-medium text-af-accent-600 dark:text-af-accent-500 hover:underline leading-snug"
                  >
                    <span>{item.title}</span>
                    <ExternalLink className="w-3.5 h-3.5 mt-1 opacity-50 group-hover:opacity-100 shrink-0" />
                  </a>

                  {(item.summary || item.snippet) && (
                    <p className="text-xs text-af-dark-primary/75 dark:text-af-light-primary/75 leading-relaxed">
                      {item.summary || item.snippet}
                    </p>
                  )}

                  <p className="text-xs text-af-dark-primary/40 dark:text-af-light-primary/40 truncate">
                    {item.url}
                  </p>
                </article>
              ))}
            </div>
          )}

          {data.suggestions.length > 0 && (
            <div className="pt-2 space-y-2">
              <p className="text-xs font-medium text-af-dark-primary/60 dark:text-af-light-primary/60">
                Related queries
              </p>
              <div className="flex flex-wrap gap-2">
                {data.suggestions.map((sug) => (
                  <Button
                    key={sug}
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setQueryInput(sug);
                      setPage(1);
                      router.replace(`/search?q=${encodeURIComponent(sug)}`, {
                        scroll: false,
                      });
                      void executeSearch({
                        q: sug,
                        catKey: categoryKey,
                        tr: timeRange,
                        lim: limit,
                        sum: summarize,
                        pg: 1,
                      });
                    }}
                  >
                    {sug}
                  </Button>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between pt-3 border-t border-light-200 dark:border-dark-200">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading || page <= 1}
              onClick={() => triggerFilterRefresh({ pg: Math.max(1, page - 1) })}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Previous
            </Button>
            <span className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
              Page {page}
            </span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading || data.results.length === 0}
              onClick={() => triggerFilterRefresh({ pg: page + 1 })}
            >
              Next
              <ArrowRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function WebSearchContent() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center min-h-screen">
          <RequestState loading loadingLabel="Loading search..." />
        </div>
      }
    >
      <WebSearchInner />
    </Suspense>
  );
}

export default function WebSearchPage() {
  return (
    <PageGate>
      <WebSearchContent />
    </PageGate>
  );
}

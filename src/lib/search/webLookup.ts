import { searchWeb, type SearxngSearchResult } from '@/lib/search/providers';
import { normalizeSourceUrl } from '@/lib/agents/deep/sourceRegistry';
import { getModelRolesConfig, resolveRoleLLM } from '@/lib/models/roles';
import { rerankItems, type RerankReason } from '@/lib/models/reranker';
import { resolveDefaultModels } from '@/lib/search/executeSearch';
import { stripThinkingBlocks } from '@/lib/utils/formatHistory';
import { errorFields, logger } from '@/lib/logger';
import { repairJson } from '@toolsycc/json-repair';

export type WebLookupTimeRange = 'day' | 'week' | 'month' | 'year';

export interface DomainFilter {
  includes: string[];
  excludes: string[];
}

/**
 * Splits a `domains` array into positive (include) and negative (`-`-prefixed,
 * exclude) entries. Each positive entry permits an exact domain or any
 * subdomain of it.
 */
export function parseDomainFilter(
  domains: string[] | undefined,
): DomainFilter {
  const includes: string[] = [];
  const excludes: string[] = [];
  const seenIncludes = new Set<string>();
  const seenExcludes = new Set<string>();
  for (const raw of domains ?? []) {
    const domain = (raw || '').trim();
    if (!domain) continue;
    if (domain.startsWith('-')) {
      const negated = domain.slice(1).trim();
      if (negated && !seenExcludes.has(negated)) {
        seenExcludes.add(negated);
        excludes.push(negated.toLowerCase());
      }
    } else if (!seenIncludes.has(domain)) {
      seenIncludes.add(domain);
      includes.push(domain.toLowerCase());
    }
  }
  return { includes, excludes };
}

/**
 * Builds the SearXNG `site:` / `-site:` query operators that encode a domain
 * allowlist/denylist. Multiple include entries are OR'd (SearXNG treats
 * repeated `site:` operators as an implicit OR). Excludes are ANDed with the
 * include set via `-site:`.
 */
export function buildDomainQuery(filter: DomainFilter): string {
  const parts: string[] = [];
  if (filter.includes.length > 0) {
    parts.push(filter.includes.map((d) => `site:${d}`).join(' '));
  }
  if (filter.excludes.length > 0) {
    parts.push(filter.excludes.map((d) => `-site:${d}`).join(' '));
  }
  return parts.join(' ');
}

/**
 * Returns true when the URL's domain matches the filter. Subdomain matches
 * are honored (e.g. `docs.github.com` matches include `github.com`). When no
 * positive entries are provided, the result is true unless the URL is
 * explicitly excluded.
 */
export function matchesDomainFilter(url: string, filter: DomainFilter): boolean {
  const host = extractDomain(url);
  for (const e of filter.excludes) {
    if (host === e || host.endsWith(`.${e}`)) return false;
  }
  if (filter.includes.length === 0) return true;
  for (const i of filter.includes) {
    if (host === i || host.endsWith(`.${i}`)) return true;
  }
  return false;
}

export interface WebLookupInput {
  query: string;
  limit?: number;
  page?: number;
  categories?: string[];
  engines?: string[];
  language?: string;
  timeRange?: WebLookupTimeRange;
  summarize?: boolean;
  rerank?: boolean;
  piiScrub?: boolean;
  /**
   * Domain allowlist/denylist applied to every SearXNG web search. Entries
   * prefixed with "-" are excluded, e.g. `['github.com', '-reddit.com']`.
   * Enforced via SearXNG `site:`/`-site:` operators and post-filtering on
   * result URLs.
   */
  domains?: string[];
  /** Optional dependency injection for unit tests */
  searchFn?: (
    query: string,
    opts?: Record<string, unknown>,
  ) => Promise<{
    results: SearxngSearchResult[];
    suggestions?: string[];
    piiRedacted?: boolean;
    piiEntityTypes?: string[];
  }>;
  rerankFn?: <T>(
    query: string,
    items: T[],
    getText: (item: T) => string,
    topN?: number,
  ) => Promise<{ items: T[]; reranked: boolean; reason?: RerankReason }>;
  summarizerFn?: (
    query: string,
    items: { rank: number; title: string; domain: string; snippet: string }[],
  ) => Promise<{ overview: string; summaries?: string[] } | null>;
}

export interface WebLookupResult {
  rank: number;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  /** Present only when the summarizer returned a summary for this result. */
  summary?: string;
  publishedDate?: string;
  engines?: string[];
  category?: string;
}

export interface WebLookupOutput {
  query: string;
  overview: string | null;
  results: WebLookupResult[];
  suggestions: string[];
  page: number;
  totalReturned: number;
  durationMs: number;
  reranked: boolean;
  /** Why the order is unranked, when reranking was requested and did not happen. */
  reason?: RerankReason;
  summarized: boolean;
  piiRedacted: boolean;
}

function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return rawUrl;
  }
}

function cleanSnippet(raw?: string): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Reads what arrived whole from an answer that is not valid JSON (cut off, or
 * with unescaped quotes): the overview, then each summary up to the first
 * broken one.
 */
function salvageSummaries(raw: string) {
  const text = '("(?:[^"\\\\]|\\\\.)*")';
  const head = new RegExp(`"overview"\\s*:\\s*${text}\\s*(?=[,}])`).exec(raw);
  const overview = head?.[1];
  if (overview === undefined) return null;

  const summaries: string[] = [];
  const list = /"summaries"\s*:\s*\[/.exec(raw);
  if (list) {
    const item = new RegExp(`\\s*${text}\\s*(?:\\]|,(?=\\s*(?:"|$)))`, 'y');
    item.lastIndex = list.index + list[0].length;
    try {
      for (let m = item.exec(raw); m; m = item.exec(raw)) {
        const [, summary] = m;
        if (summary === undefined) break;
        summaries.push(JSON.parse(summary));
        if (m[0].endsWith(']')) break;
      }
    } catch {
      // A string JSON cannot read ends the list.
    }
  }

  try {
    return { overview: JSON.parse(overview) as string, summaries };
  } catch {
    return null;
  }
}

async function defaultSummarizeResults(
  query: string,
  items: { rank: number; title: string; domain: string; snippet: string }[],
): Promise<{ overview: string; summaries?: string[] } | null> {
  if (items.length === 0) return null;

  try {
    const rolesCfg = getModelRolesConfig();
    let llm;
    if (rolesCfg.utility?.enabled && rolesCfg.utility.targets.length > 0) {
      // Load a lightweight fallback default only if needed; resolveRoleLLM tries utility targets first
      const { llm: defaultLlm } = await resolveDefaultModels();
      llm = resolveRoleLLM('utility', defaultLlm);
    } else {
      const { llm: defaultLlm } = await resolveDefaultModels();
      llm = defaultLlm;
    }

    const topItems = items.slice(0, 10);
    const listText = topItems
      .map(
        (r) =>
          `${r.rank}. ${r.title} (${r.domain}): ${r.snippet.slice(0, 260) || '(no snippet)'}`,
      )
      .join('\n');

    const resp = await llm.generateText({
      messages: [
        {
          role: 'system',
          content:
            'You briefly summarize raw web search results without writing an essay. Return ONLY valid JSON: {"overview":"2-3 concise sentences summarizing what the returned search results cover and the key themes/sources.","summaries":["1 concise sentence summarizing result 1","..."]}. Keep summaries aligned 1:1 by index with the provided numbered results.',
        },
        {
          role: 'user',
          content: `Search query: ${query}\n\nReturned results:\n${listText}`,
        },
      ],
      options: { temperature: 0.1, maxTokens: 700 },
    });

    const raw = stripThinkingBlocks(resp.content || '').trim();
    if (!raw) return null;

    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    const candidate = jsonMatch ? jsonMatch[0] : raw;
    let parsed: { overview?: unknown; summaries?: unknown } | null;
    try {
      parsed = JSON.parse(candidate) as { overview?: unknown; summaries?: unknown } | null;
    } catch {
      try {
        const repaired = repairJson(candidate);
        parsed = (
          typeof repaired === 'string' ? JSON.parse(repaired) : repaired
        ) as { overview?: unknown; summaries?: unknown } | null;
      } catch (err) {
        parsed = salvageSummaries(raw);
        if (!parsed) throw err;
      }
    }

    if (!parsed || typeof parsed.overview !== 'string') return null;
    const overview = parsed.overview.trim();
    if (!overview) return null;

    const summaries = Array.isArray(parsed.summaries)
      ? parsed.summaries.map((s: unknown) =>
          typeof s === 'string' ? s.trim() : '',
        )
      : undefined;

    return { overview, summaries };
  } catch (err) {
    logger.warn(
      'webLookup brief result summarization failed (fail-open)',
      errorFields(err),
    );
    return null;
  }
}

/**
 * Direct Google-like web search without full AI synthesis.
 * Returns deduplicated, ranked SearXNG links with optional fast brief result summaries.
 */
export async function runWebLookup(
  input: WebLookupInput,
): Promise<WebLookupOutput> {
  const start = Date.now();
  const query = (input.query || '').trim();
  const page = Math.max(1, Math.min(20, Math.floor(input.page ?? 1)));
  const limit = Math.max(1, Math.min(30, Math.floor(input.limit ?? 10)));
  const summarize = input.summarize !== false;
  const rerank = input.rerank !== false;

  if (!query) {
    return {
      query: '',
      overview: null,
      results: [],
      suggestions: [],
      page,
      totalReturned: 0,
      durationMs: Date.now() - start,
      reranked: false,
      summarized: false,
      piiRedacted: false,
    };
  }

  const doSearch = input.searchFn || searchWeb;
  const domainFilter = parseDomainFilter(input.domains);
  const domainQuery = buildDomainQuery(domainFilter);
  const effectiveQuery = domainQuery ? `${query} ${domainQuery}`.trim() : query;
  const raw = await doSearch(effectiveQuery, {
    ...(input.categories && input.categories.length > 0
      ? { categories: input.categories }
      : {}),
    ...(input.engines && input.engines.length > 0
      ? { engines: input.engines }
      : {}),
    ...(input.language ? { language: input.language } : {}),
    ...(input.timeRange ? { time_range: input.timeRange } : {}),
    pageno: page,
    skipPiiScrub: !input.piiScrub,
  });

  const candidatePoolCap = rerank ? Math.min(40, Math.max(limit * 2, 20)) : limit;
  const seenUrls = new Set<string>();
  const candidates: WebLookupResult[] = [];

  for (const r of raw.results || []) {
    if (!r?.url) continue;
    // Strictly enforce the domain allowlist/denylist even when an upstream
    // engine ignores `site:` / `-site:` operators.
    if (!matchesDomainFilter(r.url, domainFilter)) continue;
    const canon = normalizeSourceUrl(r.url);
    if (seenUrls.has(canon)) continue;
    seenUrls.add(canon);

    const snippet = cleanSnippet(r.content);
    candidates.push({
      rank: candidates.length + 1,
      title: (r.title || r.url).trim(),
      url: r.url,
      domain: extractDomain(r.url),
      snippet,
      ...(r.publishedDate ? { publishedDate: r.publishedDate } : {}),
      ...(Array.isArray(r.engines) && r.engines.length > 0
        ? { engines: r.engines }
        : {}),
      ...(r.category ? { category: r.category } : {}),
    });

    if (candidates.length >= candidatePoolCap) break;
  }

  let results = candidates.slice(0, limit);
  let reranked = false;
  let reason: RerankReason | undefined;

  if (rerank && candidates.length > 1) {
    const doRerank = input.rerankFn || rerankItems;
    const rr = await doRerank(
      query,
      candidates,
      (item) => `${item.title} — ${item.snippet}`.slice(0, 600),
      limit,
    );
    results = rr.items.slice(0, limit).map((item, idx) => ({
      ...item,
      rank: idx + 1,
    }));
    reranked = rr.reranked;
    reason = rr.reason;
  }

  let overview: string | null = null;
  let summarized = false;

  if (summarize && results.length > 0) {
    const summarizer = input.summarizerFn || defaultSummarizeResults;
    const summaryRes = await summarizer(
      query,
      results.map((r) => ({
        rank: r.rank,
        title: r.title,
        domain: r.domain,
        snippet: r.snippet,
      })),
    ).catch((err) => {
      logger.warn('webLookup summarizer failed (fail-open)', errorFields(err));
      return null;
    });
    if (summaryRes) {
      overview = summaryRes.overview;
      summarized = true;
      if (summaryRes.summaries) {
        for (const [i, result] of results.entries()) {
          const summary = summaryRes.summaries[i];
          if (summary) {
            result.summary = summary;
          }
        }
      }
    }
  }

  return {
    query,
    overview,
    results,
    suggestions: Array.isArray(raw.suggestions) ? raw.suggestions.slice(0, 8) : [],
    page,
    totalReturned: results.length,
    durationMs: Date.now() - start,
    reranked,
    ...(reason ? { reason } : {}),
    summarized,
    piiRedacted: Boolean(raw.piiRedacted),
  };
}

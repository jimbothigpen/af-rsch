import { NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { enforceCsrf } from '@/lib/auth/session';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import type { ScrapingConfig } from '@/lib/scraper/types';
import Scraper, {
  Crawl4AIScraper,
  getScrapingConfig,
  testCrawl4AIHealth,
} from '@/lib/scraper';
import { mergeRedactedConfig } from '@/lib/config/secrets';
import { validateScrapeUrl } from '@/lib/utils/urlSecurity';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:config:write']);
  if (!auth.ok) return auth.response;
  if (!auth.apiKey && auth.actor.role !== 'admin') {
    return apiError(403, 'admin_required', 'Admin privileges required');
  }

  const parsed = await parseJsonBody<{
    testUrl?: unknown;
    config?: Partial<ScrapingConfig>;
  }>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const testUrl = typeof body?.testUrl === 'string' ? body.testUrl.trim() : '';
    const existing = getScrapingConfig();
    const effective = mergeRedactedConfig(existing, body?.config || {});

    if (!testUrl) {
      const health = await testCrawl4AIHealth(effective);
      return NextResponse.json(health, { status: health.ok ? 200 : 502 });
    }

    const urlCheck = await validateScrapeUrl(testUrl);
    if (!urlCheck.allowed) {
      return apiError(
        400,
        'blocked_address',
        urlCheck.reason || 'URL blocked by SSRF policy',
      );
    }

    const started = Date.now();
    if (effective.backend === 'crawl4ai' && effective.crawl4aiUrl) {
      try {
        const provider = new Crawl4AIScraper(effective);
        const result = await provider.scrape(urlCheck.normalizedUrl || testUrl, {
          markdownMode: effective.markdownMode,
          timeoutMs: effective.timeoutMs,
          bypassCache: true,
        });
        return NextResponse.json({
          ok: true,
          backend: result.backend,
          title: result.title,
          chars: result.markdown.length,
          latencyMs: Date.now() - started,
          preview: result.markdown.slice(0, 400),
        });
      } catch (err) {
        return NextResponse.json(
          {
            ok: false,
            backend: 'crawl4ai',
            latencyMs: Date.now() - started,
            error: (err as Error)?.message || 'Crawl4AI scrape failed',
          },
          { status: 502 },
        );
      }
    }

    const result = await Scraper.scrapeRich(urlCheck.normalizedUrl || testUrl, {
      backendOverride: effective.backend,
      markdownMode: effective.markdownMode,
      timeoutMs: effective.timeoutMs,
      bypassCache: true,
    });

    const ok = result.backend !== 'error' && result.backend !== 'blocked';
    return NextResponse.json(
      {
        ok,
        backend: result.backend,
        title: result.title,
        chars: result.markdown.length,
        latencyMs: Date.now() - started,
        fallbackReason: result.metadata.fallbackReason,
        preview: result.markdown.slice(0, 400),
        error: ok ? undefined : result.metadata.fallbackReason || result.markdown,
      },
      { status: ok ? 200 : 502 },
    );
  } catch {
    return apiError(500, 'internal_error', 'Scrape test failed');
  }
}

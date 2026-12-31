import { apiError } from '@agent-fabric/core/ops';
import { NextResponse } from 'next/server';
import z from 'zod';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { runWebLookup, type WebLookupTimeRange } from '@/lib/search/webLookup';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const dynamic = 'force-dynamic';

const postBodySchema = z.object({
  query: z.string().min(1, 'query is required').max(1000),
  limit: z.number().int().min(1).max(30).optional().default(10),
  page: z.number().int().min(1).max(20).optional().default(1),
  categories: z.array(z.string().min(1)).optional(),
  engines: z.array(z.string().min(1)).optional(),
  language: z.string().max(16).optional(),
  timeRange: z.enum(['day', 'week', 'month', 'year']).optional(),
  rerank: z.boolean().optional().default(true),
  summarize: z.boolean().optional().default(true),
  piiScrub: z.boolean().optional().default(false),
});

export async function POST(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
  if (!auth.ok) return auth.response;

  const parsedJson = await parseJsonBody<unknown>(req);
  if (!parsedJson.ok) return parsedJson.response;

  let body: z.infer<typeof postBodySchema>;
  try {
    const raw = parsedJson.data;
    const parsed = postBodySchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'invalid_request', 'Invalid web search parameters');
    }
    body = parsed.data;
  } catch {
    return apiError(400, 'invalid_json', 'Invalid JSON body');
  }

  try {
    const out = await runWebLookup(body);
    return NextResponse.json(out);
  } catch {
    return apiError(502, 'web_search_failed', 'Web search failed');
  }
}

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const query = (url.searchParams.get('q') || url.searchParams.get('query') || '').trim();
  if (!query) {
    return apiError(400, 'invalid_request', 'q query parameter is required');
  }

  const limitRaw = Number.parseInt(url.searchParams.get('limit') || '10', 10);
  const pageRaw = Number.parseInt(url.searchParams.get('page') || '1', 10);
  const categoriesParam = url.searchParams.get('categories');
  const enginesParam = url.searchParams.get('engines');
  const timeRangeRaw = url.searchParams.get('timeRange');
  const timeRange: WebLookupTimeRange | undefined =
    timeRangeRaw === 'day' ||
    timeRangeRaw === 'week' ||
    timeRangeRaw === 'month' ||
    timeRangeRaw === 'year'
      ? timeRangeRaw
      : undefined;
  const rerank = url.searchParams.get('rerank') !== 'false';
  const summarize = url.searchParams.get('summarize') !== 'false';
  const piiScrub = url.searchParams.get('piiScrub') === 'true';

  try {
    const out = await runWebLookup({
      query,
      limit: Number.isFinite(limitRaw) ? limitRaw : 10,
      page: Number.isFinite(pageRaw) ? pageRaw : 1,
      categories: categoriesParam
        ? categoriesParam.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
      engines: enginesParam
        ? enginesParam.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
      timeRange,
      rerank,
      summarize,
      piiScrub,
    });
    return NextResponse.json(out);
  } catch {
    return apiError(502, 'web_search_failed', 'Web search failed');
  }
}

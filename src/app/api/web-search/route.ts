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
  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const parsedJson = await parseJsonBody<unknown>(req);
  if (!parsedJson.ok) return parsedJson.response;

  let body: z.infer<typeof postBodySchema>;
  try {
    const raw = parsedJson.data;
    const parsed = postBodySchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid web search parameters', issues: parsed.error.issues },
        { status: 400 },
      );
    }
    body = parsed.data;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  try {
    const out = await runWebLookup(body);
    return NextResponse.json(out);
  } catch (err: any) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Web search failed' },
      { status: 502 },
    );
  }
}

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const query = (url.searchParams.get('q') || url.searchParams.get('query') || '').trim();
  if (!query) {
    return NextResponse.json({ error: 'q query parameter is required' }, { status: 400 });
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
  } catch (err: any) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Web search failed' },
      { status: 502 },
    );
  }
}

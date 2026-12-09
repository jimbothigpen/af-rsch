import test from 'node:test';
import assert from 'node:assert/strict';

const BIG_DOC = `# Top Level


Intro paragraph mentioning the query topic in passing.

## First Section

Details about the first section that are mostly boilerplate.

## Second Section

This section is the most relevant to the query topic and contains the
key finding the user is after.

## Third Section

More boilerplate that trails off without adding anything useful.

## Fourth Section

Final section padding out the page so there are more than three chunks.

## Fifth Section

Even more padding to push the chunk count past the reranker threshold.

## Sixth Section

Extra section to reliably exceed the excerpt cap.

## Seventh Section

Another extra section adding still more padding content.

## Eighth Section

Further padding to keep the chunk count well above the cap.

## Ninth Section

Yet more padding so selected excerpts are a strict subset of the page.

## Tenth Section

Final extra section that is irrelevant to the query topic.
`;

const FAKE_ACTOR: any = {
  userId: 'u-test',
  groups: ['dev'],
  role: 'user',
  oidcEnabled: false,
  tenantId: 't-default',
};

test('mcp-refinements: parseDomainFilter splits includes and excludes', async () => {
  const { parseDomainFilter } = await import('../src/lib/search/webLookup');
  assert.deepEqual(parseDomainFilter(undefined), {
    includes: [],
    excludes: [],
  });
  assert.deepEqual(parseDomainFilter([]), { includes: [], excludes: [] });
  assert.deepEqual(parseDomainFilter(['github.com', '-reddit.com']), {
    includes: ['github.com'],
    excludes: ['reddit.com'],
  });
  assert.deepEqual(parseDomainFilter(['-docs.example.com', 'example.com']), {
    includes: ['example.com'],
    excludes: ['docs.example.com'],
  });
  // Duplicates, whitespace, empty and multi-dash entries are tolerated.
  assert.deepEqual(
    parseDomainFilter(['  docs.github.com ', '', '-', 'example.com', 'example.com']),
    { includes: ['docs.github.com', 'example.com'], excludes: [] },
  );
});

test('mcp-refinements: buildDomainQuery emits site:/-site: operators', async () => {
  const { buildDomainQuery } = await import('../src/lib/search/webLookup');
  assert.equal(buildDomainQuery({ includes: [], excludes: [] }), '');
  assert.equal(buildDomainQuery({ includes: ['github.com'], excludes: [] }), 'site:github.com');
  assert.equal(buildDomainQuery({ includes: [], excludes: ['reddit.com'] }), '-site:reddit.com');
  assert.equal(
    buildDomainQuery({
      includes: ['github.com', 'docs.github.com'],
      excludes: ['reddit.com', 'twitter.com'],
    }),
    'site:github.com site:docs.github.com -site:reddit.com -site:twitter.com',
  );
});

test('mcp-refinements: matchesDomainFilter honors subdomains and excludes', async () => {
  const { matchesDomainFilter } = await import('../src/lib/search/webLookup');
  const f = { includes: ['github.com'], excludes: ['reddit.com'] };
  const u = (h: string) => `https://${h}/path`;
  assert.strictEqual(matchesDomainFilter(u('github.com'), f), true);
  assert.strictEqual(matchesDomainFilter(u('docs.github.com'), f), true);
  assert.strictEqual(matchesDomainFilter(u('www.docs.github.com'), f), true);
  assert.strictEqual(matchesDomainFilter(u('notgithub.com'), f), false);
  assert.strictEqual(matchesDomainFilter(u('github.com.evil.com'), f), false);
  assert.strictEqual(matchesDomainFilter(u('reddit.com'), f), false);
  assert.strictEqual(matchesDomainFilter(u('old.reddit.com'), f), false);
  // No include means "allow everything unless excluded".
  assert.strictEqual(
    matchesDomainFilter(u('anywhere.org'), { includes: [], excludes: [] }),
    true,
  );
  assert.strictEqual(
    matchesDomainFilter(u('reddit.com'), { includes: [], excludes: ['reddit.com'] }),
    false,
  );
});

test('mcp-refinements: runWebLookup applies domain query + post-filter + publishedDate', async (t) => {
  const { runWebLookup } = await import('../src/lib/search/webLookup');
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('network must not be used');
  });

  const effectiveQuery = 'query site:github.com -site:reddit.com';
  const raw = {
    results: [
      { title: 'GH root', url: 'https://github.com/org/a', content: 'root content', engines: ['google'] },
      {
        title: 'GH docs',
        url: 'https://docs.github.com/org/b',
        content: 'docs content',
        publishedDate: '2026-06-15',
      },
      { title: 'reddit post', url: 'https://reddit.com/r/x/c', content: 'spam' },
      { title: 'reddit dup', url: 'https://www.reddit.com/r/x/c', content: 'dup' },
      { title: 'outside', url: 'https://news.ycombinator.com/d', content: 'noise' },
      { title: 'sneaky', url: 'https://github.com.fake.com/e', content: 'typosquat' },
    ] as any[],
  };

  const out = await runWebLookup({
    query: 'query',
    limit: 5,
    page: 1,
    domains: ['github.com', '-reddit.com'],
    rerank: false,
    summarize: false,
    searchFn: async (q) => {
      assert.equal(q, effectiveQuery);
      return raw;
    },
  });

  assert.strictEqual(out.reranked, false);
  assert.strictEqual(out.summarized, false);
  assert.deepEqual(out.results.map((r) => r.url), [
    'https://github.com/org/a',
    'https://docs.github.com/org/b',
  ]);
  assert.deepStrictEqual(
    out.results.map((r) => ({ domain: r.domain, publishedDate: r.publishedDate, engines: r.engines })),
    [
      { domain: 'github.com', publishedDate: undefined, engines: ['google'] },
      { domain: 'docs.github.com', publishedDate: '2026-06-15', engines: undefined },
    ],
  );
  assert.strictEqual(out.results[1].publishedDate, '2026-06-15');
});

test('mcp-refinements: af_rsch_scrape returns excerpts when query is provided', async (t) => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({ actor: FAKE_ACTOR, authMethod: 'api_key' });
  const scrape = tools.find((tt: any) => tt.name === 'af_rsch_scrape');
  assert.ok(scrape, 'af_rsch_scrape tool not found');

  const scraped = {
    title: 'Article',
    markdown: BIG_DOC,
    text: BIG_DOC,
    content: BIG_DOC,
    backend: 'fetch' as const,
    cached: false,
    metadata: {
      url: 'https://example.com/article',
      contentType: 'text/html',
      statusCode: 200,
      rawHtml: '<html/>',
      pdfBuffer: Buffer.from('pdf'),
    },
    links: ['https://example.com/1', 'https://example.com/2'],
  };
  let callCount = 0;
  t.mock.method(require('../src/lib/scraper').default, 'scrapeRich', async () => {
    callCount += 1;
    return scraped;
  });

  const { results } = await (scrape as any).handler(
    {
      urls: ['https://example.com/article'],
      query: 'query topic',
      includeLinks: true,
      includeMetadata: true,
    },
    undefined,
  );

  assert.equal(callCount, 1);
  assert.equal(results.length, 1);
  const r = results[0];
  assert.ok(r.excerpts && r.excerpts.length > 0, 'expected excerpts');
  assert.ok(r.markdown.length < BIG_DOC.length, 'excerpts should be shorter than the full page');
  for (const e of r.excerpts) {
    assert.strictEqual(typeof e.chunkIndex, 'number');
    assert.strictEqual(typeof e.headingPath, 'string');
    assert.strictEqual(typeof e.score, 'number');
    assert.ok(e.content.length > 0);
  }
  // markdown joins the excerpts as headed blocks.
  assert.ok(r.markdown.startsWith('## ') || r.markdown.startsWith('# '));
  // links capped and returned.
  assert.deepEqual(r.links, ['https://example.com/1', 'https://example.com/2']);
  // metadata surfaced without rawHtml/pdfBuffer; links kept because includeLinks was true.
  assert.ok(r.metadata);
  assert.strictEqual((r.metadata as any).rawHtml, undefined);
  assert.strictEqual((r.metadata as any).pdfBuffer, undefined);
  assert.strictEqual((r.metadata as any).contentType, 'text/html');
  assert.strictEqual((r.metadata as any).statusCode, 200);
});

test('mcp-refinements: af_rsch_scrape skips excerpts on scrape errors and omits optional fields by default', async (t) => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({ actor: FAKE_ACTOR, authMethod: 'api_key' });
  const scrape = tools.find((tt: any) => tt.name === 'af_rsch_scrape');
  const errorRes = {
    title: 'Failed',
    markdown: '# Error\n\nblocked',
    text: 'blocked',
    content: '# Error',
    backend: 'blocked' as const,
    cached: false,
    metadata: { url: 'https://example.com/blocked', fallbackReason: 'blocked by firewall' },
  };
  t.mock.method(require('../src/lib/scraper').default, 'scrapeRich', async () => errorRes);

  const { results } = await (scrape as any).handler(
    { urls: ['https://example.com/blocked'], query: 'anything' },
    undefined,
  );

  assert.equal(results[0].excerpts, undefined);
  assert.equal(results[0].links, undefined);
  assert.equal(results[0].metadata, undefined);
  assert.ok(results[0].error);
  assert.equal(results[0].markdown, '# Error\n\nblocked');
});

test('mcp-refinements: af_rsch_scrape schema accepts query/includeLinks/includeMetadata', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({ actor: FAKE_ACTOR, authMethod: 'api_key' });
  const schema = (tools.find((tt: any) => tt.name === 'af_rsch_scrape') as any).inputSchema;
  assert.throws(() => schema.parse({ urls: [] }), /urls/);
  assert.throws(() => schema.parse({ urls: ['not-a-url'] }), /urls/);
  assert.throws(() => schema.parse({ urls: ['https://a.com'], query: '' }), /query/);
  assert.throws(() => schema.parse({ urls: ['https://a.com'], domains: ['x'] }), /domains/);
  const ok = schema.parse({
    urls: ['https://a.com'],
    query: 'q',
    includeLinks: true,
    includeMetadata: true,
  });
  assert.strictEqual(ok.query, 'q');
  assert.strictEqual(ok.includeLinks, true);
  assert.strictEqual(ok.includeMetadata, true);
  assert.strictEqual(ok.markdownMode, 'fit');
  assert.strictEqual(ok.bypassCache, false);
});

test('mcp-refinements: af_rsch_search and af_rsch_web_search accept domains', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({ actor: FAKE_ACTOR, authMethod: 'api_key' });
  const searchSchema = (tools.find((tt: any) => tt.name === 'af_rsch_search') as any)
    .inputSchema;
  const webSchema = (tools.find((tt: any) => tt.name === 'af_rsch_web_search') as any)
    .inputSchema;
  assert.throws(() => webSchema.parse({ query: 'q', domains: Array(11).fill('x.com') }), /domains/);
  assert.throws(() => webSchema.parse({ query: 'q', domains: [''] }), /domains/);
  assert.deepEqual(webSchema.parse({ query: 'q', domains: ['github.com', '-reddit.com'] }).domains, [
    'github.com',
    '-reddit.com',
  ]);
  assert.deepEqual(searchSchema.parse({ query: 'q', domains: ['github.com'] }).domains, [
    'github.com',
  ]);
});

test('mcp-refinements: schema guardrails - format supersedes responseFormat', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({ actor: FAKE_ACTOR, authMethod: 'api_key' });
  const getDesc = (name: string, field: string) =>
    (tools.find((tt: any) => tt.name === name) as any).inputSchema.shape[field].description;

  const searchFmtDesc = getDesc('af_rsch_search', 'format');
  const deepFmtDesc = getDesc('af_rsch_deep_result', 'format');
  assert.ok(searchFmtDesc.includes('Supersedes legacy'), searchFmtDesc);
  assert.ok(searchFmtDesc.includes('responseFormat'), searchFmtDesc);
  assert.ok(searchFmtDesc.includes('do not pass both'), searchFmtDesc);
  assert.ok(deepFmtDesc.includes('Supersedes legacy'), deepFmtDesc);
  assert.ok(deepFmtDesc.includes('do not pass both'), deepFmtDesc);

  const searchRespDesc = getDesc('af_rsch_search', 'responseFormat');
  assert.ok(searchRespDesc.includes('ignored when `format` is set'), searchRespDesc);
  assert.ok(searchRespDesc.includes('Do not pass both'), searchRespDesc);
  const deepRespDesc = getDesc('af_rsch_deep_result', 'responseFormat');
  assert.ok(deepRespDesc.includes('Do not pass both'), deepRespDesc);
});

test('mcp-refinements: schema guardrails - saveToCollection requires rag:write', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({ actor: FAKE_ACTOR, authMethod: 'api_key' });
  const desc = (tools.find((tt: any) => tt.name === 'af_rsch_search') as any).inputSchema
    .shape.saveToCollection.description;
  assert.ok(desc.includes('rag:write'), desc);
});

test('mcp-refinements: schema guardrails - maxDurationSeconds 0 equals disableTimeouts', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({ actor: FAKE_ACTOR, authMethod: 'api_key' });
  const getDesc = (name: string, field: string) =>
    (tools.find((tt: any) => tt.name === name) as any).inputSchema.shape[field].description;

  const searchMd = getDesc('af_rsch_search', 'maxDurationSeconds');
  const deepMd = getDesc('af_rsch_deep_start', 'maxDurationSeconds');
  assert.ok(searchMd.includes('0 disables all timeouts'), searchMd);
  assert.ok(deepMd.includes('Custom time budget'), deepMd);

  const searchDt = getDesc('af_rsch_search', 'disableTimeouts');
  const deepDt = getDesc('af_rsch_deep_start', 'disableTimeouts');
  assert.ok(searchDt.includes('same effect as `maxDurationSeconds: 0`'), searchDt);
  assert.ok(deepDt.includes('same effect as `maxDurationSeconds: 0`'), deepDt);
});

test('mcp-refinements: extracts query-focused excerpts from scraped Markdown', async () => {
  const { extractExcerpts, lexicalOverlapScores } = await import('../src/lib/mcp/excerpts');
  const md =
    '# Intro\n\nintro text\n\n## Relevant\n\nthe query topic is explained here in detail\n\n## Other\n\nunrelated padding '.repeat(10);
  const { excerpts, markdown } = await extractExcerpts(md, 'query topic');
  assert.ok(excerpts.length > 0);
  assert.ok(markdown.length < md.length, 'excerpts must be shorter than the full page');
  assert.ok(markdown.includes('the query topic is explained here in detail'));
  for (const e of excerpts) {
    assert.ok(e.content.includes('query topic') || e.headingPath.toLowerCase().includes('relevant'));
  }
  // Empty input yields empty excerpts.
  assert.deepEqual(await extractExcerpts('', 'q'), { excerpts: [], markdown: '' });
  // Too few chunks fall back to lexical scoring without touching the reranker.
  const shortExcerpts = await extractExcerpts('# A\n\nhello world\n\n## B\n\nhello there', 'hello');
  assert.ok(shortExcerpts.excerpts.length > 0);
});

test('mcp-refinements: lexicalOverlapScores is bounded 0..1', async () => {
  const { lexicalOverlapScores } = await import('../src/lib/mcp/excerpts');
  const scores = lexicalOverlapScores('foo bar', ['foo baz', 'bar baz', 'completely unrelated']);
  assert.deepEqual(scores.map((s) => s.score), [0.5, 0.5, 0]);
  assert.deepEqual(lexicalOverlapScores('', ['a', 'b']).map((s) => s.score), [0, 0]);
});

test('mcp-refinements: .claude-plugin/plugin.json is valid and scrub-safe', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const plugin = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../.claude-plugin/plugin.json'), 'utf8'),
  );
  assert.deepEqual(plugin, {
    name: 'af-rsch',
    version: '0.5.2',
    description: 'Agent Fabric research, web scraping, deep research, and hybrid RAG MCP server',
    mcpServers: './.mcp.json',
  });
  assertNoPrivateValues(plugin);
});

test('mcp-refinements: .mcp.json is valid and scrub-safe', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const mcp = JSON.parse(fs.readFileSync(path.join(__dirname, '../.mcp.json'), 'utf8'));
  assert.deepEqual(mcp, {
    mcpServers: {
      'af-rsch': {
        type: 'http',
        url: 'https://af-rsch.example.com/api/mcp',
        headers: { Authorization: 'Bearer ${AF_RSCH_API_KEY}' },
      },
    },
  });
  assertNoPrivateValues(mcp);
  const mcpText = JSON.stringify(mcp);
  assert.ok(mcpText.includes('example.com'));
  assert.ok(mcpText.includes('${AF_RSCH_API_KEY}'));
});

test('baseSearch: domains forward into site: operators and post-filter results (fast mode)', async (t) => {
  const SessionManager = (await import('../src/lib/session')).default;
  const BaseEmbedding = (await import('../src/lib/models/base/embedding')).default;
  const configManager = (await import('../src/lib/config')).default;
  t.mock.method(configManager, 'getConfig', (key: string, fallback?: unknown) => {
    if (key === 'search.searxngURL') return 'http://searxng.test';
    return fallback;
  });

  class ThrowingEmbedding extends BaseEmbedding<any> {
    constructor() {
      super({});
    }
    async embedText(): Promise<number[][]> {
      throw new Error('embedding disabled in test');
    }
    async embedChunks(): Promise<number[][]> {
      throw new Error('embedding disabled in test');
    }
  }

  const { executeSearch } = await import(
    '../src/lib/agents/search/researcher/actions/search/baseSearch'
  );

  const quotedQueries: string[] = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (input: any) => {
    const url = new URL(String(input));
    quotedQueries.push(url.searchParams.get('q') ?? '');
    return Response.json({
      results: [
        { title: 'GH root', url: 'https://github.com/org/a', content: 'github content' },
        { title: 'GH docs', url: 'https://docs.github.com/org/b', content: 'docs content' },
        { title: 'reddit', url: 'https://reddit.com/r/x', content: 'reddit content' },
        { title: 'sneaky', url: 'https://github.com.fake.com/e', content: 'sneaky content' },
        { title: 'outside', url: 'https://news.ycombinator.com/y', content: 'outside content' },
      ],
    });
  });

  const researchBlock = {
    id: 'rb-1',
    type: 'research',
    data: { subSteps: [] },
  } as any;
  const session = new SessionManager();
  session.emitBlock(researchBlock);

  const out = await executeSearch({
    queries: ['primary query'],
    mode: 'fast',
    domains: ['github.com', '-reddit.com'],
    researchBlock,
    session: session as any,
    llm: {} as any,
    embedding: new ThrowingEmbedding() as any,
  });

  assert.ok(
    quotedQueries.some(
      (q) =>
        q.includes('primary query') &&
        q.includes('site:github.com') &&
        q.includes('-site:reddit.com'),
    ),
    'site: operators should be forwarded into the query',
  );
  const urls = out.map((r) => r.metadata.url);
  assert.deepEqual(urls, [
    'https://github.com/org/a',
    'https://docs.github.com/org/b',
  ]);
  assert.ok(!urls.some((u) => u.includes('reddit.com')), 'excluded domain dropped');
  assert.ok(!urls.some((u) => u.includes('github.com.fake.com')), 'typosquat domain dropped');
  assert.ok(!urls.some((u) => u.includes('ycombinator.com')), 'outside domain post-filtered');
  assert.ok(fetchMock.mock.callCount() > 0);
});

test('webSearch/academicSearch/socialSearch forward domains into executeSearch', async (t) => {
  const SessionManager = (await import('../src/lib/session')).default;
  const configManager = (await import('../src/lib/config')).default;
  t.mock.method(configManager, 'getConfig', (key: string, fallback?: unknown) => {
    if (key === 'search.searxngURL') return 'http://searxng.test';
    return fallback;
  });

  const quotedQueries: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: any) => {
    const url = new URL(String(input));
    quotedQueries.push(url.searchParams.get('q') ?? '');
    return Response.json({ results: [] });
  });

  const researchBlock = {
    id: 'rb-x',
    type: 'research',
    data: { subSteps: [] },
  } as any;
  const session = new SessionManager();
  session.emitBlock(researchBlock);
  const additionalConfig = {
    llm: {} as any,
    embedding: {} as any,
    session: session as any,
    mode: 'fast' as const,
    fileIds: [],
    researchBlockId: researchBlock.id,
    domains: ['example.com'],
  };

  const { default: webSearch } = await import(
    '../src/lib/agents/search/researcher/actions/search/webSearch'
  );
  const { default: academicSearch } = await import(
    '../src/lib/agents/search/researcher/actions/search/academicSearch'
  );
  const { default: socialSearch } = await import(
    '../src/lib/agents/search/researcher/actions/search/socialSearch'
  );

  await webSearch.execute({ type: 'web_search', queries: ['q'] } as any, additionalConfig);
  await academicSearch.execute({ queries: ['qa'] }, additionalConfig);
  await socialSearch.execute({ queries: ['qs'] }, additionalConfig);

  assert.equal(quotedQueries.length, 3, 'all three actions must reach searchSearxng');
  for (const q of quotedQueries) {
    assert.ok(q.includes('site:example.com'), `domain must be forwarded: ${q}`);
  }
});

test('Researcher fast mode forwards domains to ActionRegistry', async (t) => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const SessionManager = (await import('../src/lib/session')).default;
  const Researcher = (await import('../src/lib/agents/search/researcher')).default;
  const { ActionRegistry } = await import(
    '../src/lib/agents/search/researcher/actions'
  );
  const BaseLLM = (await import('../src/lib/models/base/llm')).default;
  const BaseEmbedding = (await import('../src/lib/models/base/embedding')).default;

  class ToolCallLLM extends BaseLLM<any> {
    constructor() {
      super({});
    }
    async generateText(): Promise<any> {
      return { content: '', toolCalls: [], additionalInfo: {} };
    }
    async *streamText(): AsyncGenerator<any> {
      yield {
        contentChunk: '',
        toolCallChunk: [{ id: 'call-1', name: 'web_search', arguments: { type: 'web_search', queries: ['q'] } }],
        done: true,
      };
    }
    async generateObject(): Promise<any> {
      return {};
    }
    async *streamObject(): AsyncGenerator<any> {
      yield {};
    }
  }
  class MockEmbedding extends BaseEmbedding<any> {
    constructor() {
      super({});
    }
    async embedText(): Promise<number[][]> {
      return [[0.1]];
    }
    async embedChunks(): Promise<number[][]> {
      return [[0.1]];
    }
  }

  const executeAll = t.mock.method(ActionRegistry, 'executeAll', async (_calls: any, config: any) => {
    assert.deepEqual(config.domains, ['docs.example.com']);
    return [{ type: 'search_results', results: [] }];
  });
  const session = new SessionManager();
  const researcher = new Researcher();
  await researcher.research(session, {
    chatHistory: [],
    followUp: 'q',
    classification: {
      classification: {
        skipSearch: false,
        personalSearch: false,
        academicSearch: false,
        discussionSearch: false,
        showCalculationWidget: false,
      },
      standaloneFollowUp: 'q',
    },
    config: {
      sources: ['web'],
      fileIds: [],
      llm: new ToolCallLLM(),
      embedding: new MockEmbedding(),
      mode: 'fast',
      systemInstructions: '',
      domains: ['docs.example.com'],
    },
  });
  assert.equal(executeAll.mock.callCount(), 2);
});

function assertNoPrivateValues(obj: unknown) {
  const text = JSON.stringify(obj);
  const privatePatterns = [
    /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
    /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
    /\b172\.(?:1[6-9]|2[0-9]|3[0-1])\.\d{1,3}\.\d{1,3}\b/,
    /\b127\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
    /\.local\b/,
    /\.internal\b/,
    /\.corp\b/,
    /\.lan\b/,
    /\baiswarm\b/,
    /\bai0[0-2]\b/,
    /Bearer\s+(?!\$\{)[A-Za-z0-9_-]{10,}/,
    /api_key[=:]["'][A-Za-z0-9]{8,}/,
    /secret[=:]["'][^"]{4,}/,
  ];
  for (const pattern of privatePatterns) {
    assert.ok(
      !pattern.test(text),
      `manifest leaks a private value matching ${pattern.source}: ${text}`,
    );
  }
  }

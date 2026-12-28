import { afterAll, afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mockSafeFetchTransport } from './mockSafeFetch';

// The shape tests/mockSafeFetch.ts takes, while node:test files still share it (rsch-941).
const transportMock = {
  mock: {
    method: (target: any, name: string, impl: (...args: any[]) => any) =>
      vi.spyOn(target, name as never).mockImplementation(impl as never),
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-body-caps-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.AUTH_MODE = 'open-dev';
process.env.HOSTNAME = '127.0.0.1';

const ENV_KEYS = [
  'AF_RSCH_SCRAPER_MAX_BYTES',
  'AF_RSCH_SCRAPER_MAX_PDF_BYTES',
  'AF_RSCH_SEARCH_MAX_RESPONSE_BYTES',
  'AF_RSCH_BRAVE_SEARCH_API_KEY',
  'AF_RSCH_BRAVE_SEARCH_API_URL',
  'AF_RSCH_SEARCH_PROVIDER',
  'AF_RSCH_SEARXNG_API_URL',
] as const;

function saveEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

test('httpBody: declared Content-Length over the cap is rejected before reading', async () => {
  const { assertDeclaredLength, ResponseTooLargeError } = await import(
    '../src/lib/utils/httpBody'
  );
  const res = new Response('small', { headers: { 'content-length': '999999999' } });
  assert.throws(
    () => assertDeclaredLength(res, 1024, 'Test'),
    ResponseTooLargeError,
  );
});

test('httpBody: oversized streams are truncated with a marker for text', async () => {
  const { readTextCapped, TRUNCATION_MARKER } = await import(
    '../src/lib/utils/httpBody'
  );
  const res = new Response('x'.repeat(5000));
  const out = await readTextCapped(res, 1000, 'Test');
  assert.equal(out.truncated, true);
  assert.equal(out.text.length, 1000 + TRUNCATION_MARKER(1000).length);
  assert.ok(out.text.startsWith('x'.repeat(1000)));
  assert.ok(out.text.includes('truncated'));
});

test('httpBody: oversized binary bodies are rejected, not truncated', async () => {
  const { readBufferCapped, ResponseTooLargeError } = await import(
    '../src/lib/utils/httpBody'
  );
  await assert.rejects(
    () => readBufferCapped(new Response('y'.repeat(4000)), 512, 'PDF'),
    ResponseTooLargeError,
  );
});

test('httpBody: oversized JSON bodies are rejected', async () => {
  const { readJsonCapped, ResponseTooLargeError } = await import(
    '../src/lib/utils/httpBody'
  );
  await assert.rejects(
    () =>
      readJsonCapped(
        Response.json({ pad: 'z'.repeat(4000) }),
        256,
        'Brave',
      ),
    ResponseTooLargeError,
  );
});

test('fetchScraper: oversized HTML is truncated, not buffered whole', async () => {
  const saved = saveEnv();
  clearEnv();
  // getTextMaxBytes() clamps to a 64 KiB floor, so drive the cap with a larger body.
  process.env.AF_RSCH_SCRAPER_MAX_BYTES = '65536';
  try {
    const html = `<html><head><title>Big</title></head><body><p>${'a'.repeat(300000)}</p></body></html>`;
    mockSafeFetchTransport(transportMock, () =>
      new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const { FetchScraper } = await import('../src/lib/scraper/fetchScraper');
    const out = await new FetchScraper().scrape('https://93.184.216.34/big');
    assert.equal(out.backend, 'fetch');
    assert.ok(
      out.rawHtml && out.rawHtml.length <= 65536 + 200,
      'raw HTML must be capped near SCRAPER_MAX_BYTES',
    );
    assert.ok(out.rawHtml?.includes('truncated'), 'truncation marker expected');
  } finally {
    restoreEnv(saved);
  }
});

test('brave: oversized JSON response is rejected', async () => {
  const saved = saveEnv();
  clearEnv();
  process.env.AF_RSCH_BRAVE_SEARCH_API_KEY = 'brave-key';
  mockSafeFetchTransport(transportMock, () =>
    Response.json({ web: { results: [{ title: 'x'.repeat(200000), url: 'https://example.com' }] } }),
  );
  try {
    process.env.AF_RSCH_SEARCH_MAX_RESPONSE_BYTES = '1024';
    const { createBraveProvider } = await import('../src/lib/search/providers/brave');
    await assert.rejects(() => createBraveProvider().search('q'), /cap|exceeded/i);
  } finally {
    restoreEnv(saved);
  }
});

test('brave: offset is a zero-based page index clamped to 0..9', async () => {
  const saved = saveEnv();
  clearEnv();
  process.env.AF_RSCH_BRAVE_SEARCH_API_KEY = 'brave-key';
  const offsets: (string | null)[] = [];
  mockSafeFetchTransport(transportMock, (req) => {
    offsets.push(new URL(req.url).searchParams.get('offset'));
    return Response.json({ web: { results: [] } });
  });
  try {
    const { createBraveProvider } = await import('../src/lib/search/providers/brave');
    const provider = createBraveProvider();
    await provider.search('q', { pageno: 1 });
    await provider.search('q', { pageno: 2 });
    await provider.search('q', { pageno: 11 });
    assert.deepEqual(offsets, [null, '1', '9']);
  } finally {
    restoreEnv(saved);
  }
});

test('brave: language mapping drops unsupported codes', async () => {
  const { mapBraveLanguage } = await import('../src/lib/search/providers/brave');
  assert.equal(mapBraveLanguage('en'), 'en');
  assert.equal(mapBraveLanguage('en-US'), 'en');
  assert.equal(mapBraveLanguage('zh-tw'), 'zh-hant');
  assert.equal(mapBraveLanguage('pt'), 'pt-br');
  assert.equal(mapBraveLanguage('all'), undefined);
  assert.equal(mapBraveLanguage('klingon'), undefined);
  assert.equal(mapBraveLanguage(undefined), undefined);
});

test('brave: non-https endpoint override is refused', async () => {
  const saved = saveEnv();
  clearEnv();
  process.env.AF_RSCH_BRAVE_SEARCH_API_URL = 'http://brave.test/search';
  try {
    const { getBraveSearchUrl } = await import('../src/lib/search/providers/brave');
    assert.throws(() => getBraveSearchUrl(), /must use https/);
  } finally {
    restoreEnv(saved);
  }
});

afterAll(async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let migrationsPromise: Promise<void> | null = null;
async function ensureTestDb(): Promise<void> {
  if (!migrationsPromise) {
    const { runMigrations } = await import('../src/lib/db/migrate');
    migrationsPromise = runMigrations();
  }
  await migrationsPromise;
}

async function assertErrorReply(
  res: Response,
  expectedStatus: number,
  expectedCode?: string,
): Promise<{ error: string; message: string; [k: string]: unknown }> {
  assert.equal(res.status, expectedStatus);
  const cacheControl = res.headers.get('cache-control') ?? '';
  assert.ok(
    cacheControl.includes('no-store'),
    `Expected Cache-Control to include no-store, got "${cacheControl}"`,
  );
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(typeof body.error, 'string', 'error field must be a string');
  assert.ok((body.error as string).length > 0, 'error field must be non-empty');
  assert.equal(typeof body.message, 'string', 'message field must be a string');
  assert.ok((body.message as string).length > 0, 'message field must be non-empty');
  if (expectedCode) {
    assert.equal(body.error, expectedCode);
  }
  return body as { error: string; message: string; [k: string]: unknown };
}

test('parseJsonBody: refusals have { error, message } and Cache-Control: no-store', async () => {
  const { parseJsonBody } = await import('../src/lib/utils/parseJsonBody');

  const wrongType = await parseJsonBody(
    new Request('http://localhost:3000/api/search', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"query":"hi"}',
    }),
  );
  assert.equal(wrongType.ok, false);
  if (!wrongType.ok) {
    await assertErrorReply(wrongType.response, 415, 'unsupported_media_type');
  }

  const tooLarge = await parseJsonBody(
    new Request('http://localhost:3000/api/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(512) }),
    }),
    64,
  );
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) {
    await assertErrorReply(tooLarge.response, 413, 'payload_too_large');
  }

  const badJson = await parseJsonBody(
    new Request('http://localhost:3000/api/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    }),
  );
  assert.equal(badJson.ok, false);
  if (!badJson.ok) {
    await assertErrorReply(badJson.response, 400, 'invalid_json');
  }
});

test('uploadLimits: 413 replies have { error, message } + no-store and caps behave as before', async () => {
  const {
    checkUploadedFilesSize,
    parseMultipartWithLimit,
    payloadTooLargeResponse,
  } = await import('../src/lib/utils/uploadLimits');

  await assertErrorReply(payloadTooLargeResponse(1024), 413, 'payload_too_large');

  const boundary = '----af-rsch-caps-boundary';
  const bigStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="file"; filename="big.txt"\r\n` +
            `Content-Type: text/plain\r\n\r\n` +
            `${'x'.repeat(2048)}\r\n` +
            `--${boundary}--\r\n`,
        ),
      );
      controller.close();
    },
  });
  const bigReq = new Request('http://localhost:3000/api/uploads', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: bigStream,
    // @ts-expect-error Node fetch requires duplex for ReadableStream bodies.
    duplex: 'half',
  });
  const rejected = await parseMultipartWithLimit(bigReq, 512);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    await assertErrorReply(rejected.response, 413, 'payload_too_large');
  }

  const smallStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="note"\r\n\r\n` +
            `ok\r\n` +
            `--${boundary}--\r\n`,
        ),
      );
      controller.close();
    },
  });
  const smallReq = new Request('http://localhost:3000/api/uploads', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: smallStream,
    // @ts-expect-error Node fetch requires duplex for ReadableStream bodies.
    duplex: 'half',
  });
  const accepted = await parseMultipartWithLimit(smallReq, 4096);
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.equal(accepted.formData.get('note'), 'ok');
  }

  const sumRejected = checkUploadedFilesSize(
    [new File(['a'.repeat(300)], 'a.txt'), new File(['b'.repeat(300)], 'b.txt')],
    500,
  );
  assert.ok(sumRejected);
  await assertErrorReply(sumRejected, 413, 'payload_too_large');
});

test('routes: refusals across search, admin/infra, uploads, and rag use { error, message } + no-store', async () => {
  await ensureTestDb();

  const { POST: searchPost } = await import('../src/app/api/search/route');
  const search400 = await searchPost(
    new Request('http://localhost:3000/api/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
      },
      body: JSON.stringify({}),
    }),
  );
  await assertErrorReply(search400, 400);

  const prevLocked = process.env.INFRA_CONFIG_LOCKED;
  process.env.INFRA_CONFIG_LOCKED = 'true';
  try {
    const { POST: infraPost } = await import('../src/app/api/admin/infra/route');
    const infra403 = await infraPost(
      new Request('http://localhost:3000/api/admin/infra', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({}),
      }) as any,
    );
    await assertErrorReply(infra403, 403);
  } finally {
    if (prevLocked === undefined) delete process.env.INFRA_CONFIG_LOCKED;
    else process.env.INFRA_CONFIG_LOCKED = prevLocked;
  }

  const { POST: infraTestPost } = await import('../src/app/api/admin/infra/test/route');
  const infraTest400 = await infraTestPost(
    new Request('http://localhost:3000/api/admin/infra/test', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ target: 'unknown' }),
    }) as any,
  );
  await assertErrorReply(infraTest400, 400);

  const { POST: uploadsPost } = await import('../src/app/api/uploads/route');
  const badUploadForm = new FormData();
  badUploadForm.append('files', new File(['<html/>'], 'evil.html', { type: 'text/html' }));
  const uploads415 = await uploadsPost(
    new Request('http://localhost:3000/api/uploads', {
      method: 'POST',
      headers: { origin: 'http://localhost:3000' },
      body: badUploadForm,
    }),
  );
  await assertErrorReply(uploads415, 415, 'unsupported_file_type');

  const noModelForm = new FormData();
  noModelForm.append('files', new File(['hello'], 'note.txt', { type: 'text/plain' }));
  const uploads400 = await uploadsPost(
    new Request('http://localhost:3000/api/uploads', {
      method: 'POST',
      headers: { origin: 'http://localhost:3000' },
      body: noModelForm,
    }),
  );
  await assertErrorReply(uploads400, 400);

  const { POST: ragColPost } = await import('../src/app/api/rag/collections/route');
  await assertErrorReply(
    await ragColPost(
      new Request('http://localhost:3000/api/rag/collections', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ name: '' }),
      }),
    ),
    400,
  );

  const { PATCH: ragColPatch, DELETE: ragColDelete } = await import(
    '../src/app/api/rag/collections/[id]/route'
  );
  await assertErrorReply(
    await ragColPatch(
      new Request('http://localhost:3000/api/rag/collections/missing-id', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ name: 'x' }),
      }),
      { params: Promise.resolve({ id: 'missing-id' }) },
    ),
    404,
  );
  await assertErrorReply(
    await ragColDelete(
      new Request('http://localhost:3000/api/rag/collections/missing-id', {
        method: 'DELETE',
        headers: { origin: 'http://localhost:3000' },
      }),
      { params: Promise.resolve({ id: 'missing-id' }) },
    ),
    404,
  );

  const { GET: ragDocGet, DELETE: ragDocDelete } = await import(
    '../src/app/api/rag/documents/[id]/route'
  );
  await assertErrorReply(
    await ragDocGet(new Request('http://localhost:3000/api/rag/documents/missing-id'), {
      params: Promise.resolve({ id: 'missing-id' }),
    }),
    404,
  );
  await assertErrorReply(
    await ragDocDelete(
      new Request('http://localhost:3000/api/rag/documents/missing-id', {
        method: 'DELETE',
        headers: { origin: 'http://localhost:3000' },
      }),
      { params: Promise.resolve({ id: 'missing-id' }) },
    ),
    404,
  );

  const { POST: ragRecrawlPost } = await import(
    '../src/app/api/rag/documents/[id]/recrawl/route'
  );
  await assertErrorReply(
    await ragRecrawlPost(
      new Request('http://localhost:3000/api/rag/documents/missing-id/recrawl', {
        method: 'POST',
        headers: { origin: 'http://localhost:3000' },
      }),
      { params: Promise.resolve({ id: 'missing-id' }) },
    ),
    404,
  );

  const { POST: ragSearchPost } = await import('../src/app/api/rag/search/route');
  await assertErrorReply(
    await ragSearchPost(
      new Request('http://localhost:3000/api/rag/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ query: '' }),
      }),
    ),
    400,
  );

  const { POST: ragCrawlPost } = await import('../src/app/api/rag/crawl/route');
  await assertErrorReply(
    await ragCrawlPost(
      new Request('http://localhost:3000/api/rag/crawl', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({}),
      }),
    ),
    400,
  );
});

test('routes: unexpected errors hide internal detail and RAG routes classify by error class', async () => {
  await ensureTestDb();
  const { ragRepo } = await import('../src/lib/rag/repository');
  const { PATCH: ragColPatch } = await import('../src/app/api/rag/collections/[id]/route');

  // Plain Error with "Forbidden" prefix must NOT be mapped to 403; only PublicError is.
  vi.spyOn(ragRepo, 'getCollectionById').mockImplementation(async () => {
    throw new Error('Forbidden: SECRET_INTERNAL_DETAIL_XYZ');
  });

  const res = await ragColPatch(
    new Request('http://localhost:3000/api/rag/collections/any-id', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
      body: JSON.stringify({ name: 'x' }),
    }),
    { params: Promise.resolve({ id: 'any-id' }) },
  );
  const body = await assertErrorReply(res, 500, 'internal_error');
  assert.ok(
    !JSON.stringify(body).includes('SECRET_INTERNAL_DETAIL_XYZ'),
    'unexpected 500 error must not leak internal detail',
  );
});
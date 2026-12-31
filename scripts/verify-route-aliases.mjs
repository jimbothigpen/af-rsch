// Live proof that every legacy path answers like its replacement.
// Run after `npm run build`: node scripts/verify-route-aliases.mjs
// Starts the built server on a temporary SQLite data directory, with a stub
// for the model and search backends. Nothing leaves this machine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { hashPassword } from '@agent-fabric/core/auth';

const CLASSIFICATION = JSON.stringify({
  classification: { skipSearch: true, personalSearch: false, academicSearch: false, discussionSearch: false, showCalculationWidget: false },
  standaloneFollowUp: 'stub',
});

const stub = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://stub');
    const send = (body) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/search') {
      return send({ results: [{ title: 'Stub', url: 'https://example.com/a', content: 'stub result' }], suggestions: [] });
    }
    if (url.pathname.endsWith('/models')) return send({ data: [{ id: 'stub-chat' }, { id: 'stub-embed' }] });
    const raw = Buffer.concat(chunks).toString();
    if (url.pathname.endsWith('/audio/transcriptions')) return send({ text: 'stub transcript' });
    const body = JSON.parse(raw || '{}');
    if (url.pathname.endsWith('/embeddings')) {
      return send({ data: [body.input].flat().map((_, index) => ({ index, embedding: [1, 0, 0] })) });
    }
    if (!body.stream) {
      return send({ choices: [{ index: 0, message: { role: 'assistant', content: CLASSIFICATION }, finish_reason: 'stop' }] });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'stub answer' } }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
});

const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const stubUrl = `http://127.0.0.1:${await listen(stub)}`;
const probe = createServer();
const port = await listen(probe);
probe.close();

const data = mkdtempSync(path.join(tmpdir(), 'rsch-alias-'));
const password = randomBytes(18).toString('base64url');
const app = spawn('node_modules/.bin/next', ['start', '-H', '127.0.0.1', '-p', String(port)], {
  detached: true,
  env: {
    PATH: process.env.PATH,
    HOME: data,
    DATA_DIR: data,
    NODE_ENV: 'production',
    AUTH_SESSION_SECRET: randomBytes(48).toString('hex'),
    APP_ENCRYPTION_KEY: randomBytes(48).toString('hex'),
    LOCAL_ADMIN_USERNAME: 'admin',
    LOCAL_ADMIN_PASSWORD_HASH: await hashPassword(password),
    OPENAI_BASE_URL: `${stubUrl}/v1`,
    OPENAI_API_KEY: 'stub',
    AF_RSCH_SEARXNG_API_URL: stubUrl,
    AF_RSCH_MAX_UPLOAD_BYTES: '4096',
    AF_RSCH_SCRAPER_BACKEND: 'fetch',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
app.stdout.on('data', (c) => (log += c));
app.stderr.on('data', (c) => (log += c));
const base = `http://127.0.0.1:${port}`;

let cookie = '';
async function call(method, url, { key, session, json, form, headers = {} } = {}) {
  const res = await fetch(base + url, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(session ? { cookie, origin: base } : {}),
      ...(json ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: json ? JSON.stringify(json) : form,
  });
  assert.ok(res.status < 300 || res.status >= 400, `${method} ${url} redirected`);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

/** Ids, times and counters differ between two calls; everything else must not. */
const stable = (text) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')
    .replace(/\b[0-9a-f]{12,}\b/g, '<hex>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
    .replace(/"(\w*(At|Ms|Time|time))":\s*\d+/g, '"$1":0');
const HEADERS = ['content-type', 'cache-control', 'content-security-policy', 'x-frame-options', 'x-content-type-options', 'referrer-policy'];
const shape = (r) => ({ status: r.status, headers: HEADERS.map((h) => r.headers.get(h)), body: stable(r.text) });

let compared = 0;
const statuses = {};
/** Same request on both paths (each with its own body) must give the same answer. */
async function same(label, method, legacy, current, options = () => ({})) {
  const a = await call(method, legacy, options('legacy'));
  const b = await call(method, current, options('current'));
  assert.deepEqual(shape(a), shape(b), `${label}: ${method} ${legacy} vs ${current}`);
  compared += 1;
  (statuses[label] ??= []).push(b.status);
  return [a, b];
}

try {
  for (let i = 0; ; i += 1) {
    try {
      if ((await call('GET', '/api/health')).status === 200) break;
    } catch {}
    assert.ok(i < 100 && app.exitCode === null, `server did not start\n${log.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  const login = await call('POST', '/api/auth/login', { json: { username: 'admin', password }, headers: { origin: base } });
  assert.equal(login.status, 200, login.text);
  cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  const newKey = async (name, scopes, rateLimitRpm = 1000) => {
    const res = await call('POST', '/api/keys', { session: true, json: { name, scopes, rateLimitRpm } });
    assert.equal(res.status, 201, res.text);
    const body = JSON.parse(res.text);
    return body.token;
  };
  const all = await newKey('all', ['rsch:search:read', 'rsch:rag:read', 'rsch:rag:write', 'rsch:config:write', 'rsch:admin']);
  // A key without the right: a search key on library routes, a library key elsewhere.
  const searchOnly = await newKey('search-only', ['rsch:search:read']);
  const ragOnly = await newKey('rag-only', ['rsch:rag:read']);

  const collection = JSON.parse((await call('POST', '/api/collections', { key: all, json: { name: 'c' } })).text);
  const cid = collection.collection?.id ?? collection.id;
  assert.ok(cid, JSON.stringify(collection));
  const note = await call('POST', '/api/documents', { key: all, json: { kind: 'note', collectionId: cid, title: 'n', markdown: 'stub note' } });
  assert.equal(note.status, 201, note.text);
  const noteBody = JSON.parse(note.text);
  const did = noteBody.document?.id ?? noteBody.documentId ?? noteBody.id;
  assert.ok(did, note.text);

  // Every alias: no credential (401) and a key without the right (403).
  const routes = [
    ['GET', 'rag/collections', 'collections'],
    ['PATCH', `rag/collections/${cid}`, `collections/${cid}`],
    ['GET', 'rag/documents', 'documents'],
    ['GET', `rag/documents/${did}`, `documents/${did}`],
    ['POST', `rag/documents/${did}/recrawl`, `documents/${did}/recrawls`],
    ['POST', 'rag/crawl', 'crawls'],
    ['POST', 'rag/search', 'document-searches'],
    ['POST', 'chat', 'chat-messages'],
    ['POST', 'search', 'searches'],
    ['GET', 'web-search', 'web-searches'],
    ['POST', 'stt', 'transcriptions'],
    ['POST', 'reconnect/none', 'streams/none/connections'],
    ['GET', 'admin/scraping', 'scraping-settings'],
    ['POST', 'admin/scraping/test', 'scraping-settings/test'],
  ];
  for (const [method, legacy, current] of routes) {
    const body = () => (method === 'GET' ? {} : { json: {} });
    await same('anonymous', method, `/api/${legacy}`, `/api/${current}`, body);
    await same('wrong scope', method, `/api/${legacy}`, `/api/${current}`, () => ({ ...body(), key: /^(collections|documents|document-searches|crawls)/.test(current) ? searchOnly : ragOnly }));
  }

  // Authorized requests, with a query string carried through.
  const authed = (json) => () => ({ key: all, ...(json ? { json } : {}) });
  await same('list collections', 'GET', '/api/rag/collections', '/api/collections', authed());
  await same('rename collection', 'PATCH', `/api/rag/collections/${cid}`, `/api/collections/${cid}`, authed({ name: 'c' }));
  await same('list documents', 'GET', `/api/rag/documents?collectionId=${cid}&includeContent=true`, `/api/documents?collectionId=${cid}&includeContent=true`, authed());
  await same('read document', 'GET', `/api/rag/documents/${did}`, `/api/documents/${did}`, authed());
  await same('recrawl a note', 'POST', `/api/rag/documents/${did}/recrawl`, `/api/documents/${did}/recrawls`, authed({}));
  await same('crawl without url', 'POST', '/api/rag/crawl', '/api/crawls', authed({}));
  await same('document search', 'POST', '/api/rag/search', '/api/document-searches', authed({ query: 'stub' }));
  await same('web search', 'GET', '/api/web-search?q=stub&limit=1', '/api/web-searches?q=stub&limit=1', authed());
  await same('web search POST', 'POST', '/api/web-search', '/api/web-searches', authed({ query: 'stub' }));
  await same('scraping settings', 'GET', '/api/admin/scraping', '/api/scraping-settings', authed());
  await same('scraping test refusal', 'POST', '/api/admin/scraping/test', '/api/scraping-settings/test', authed({ testUrl: 'http://169.254.169.254/' }));

  // Session callers keep the CSRF rule.
  await same('cross-origin session', 'POST', '/api/rag/collections', '/api/collections', () => ({
    json: { name: 'x' },
    headers: { cookie, origin: 'https://other.example' },
  }));
  await same('session read', 'GET', '/api/rag/collections', '/api/collections', () => ({ session: true }));

  // Uploads: an accepted multipart file, and one over the limit.
  const speechProvider = JSON.parse((await call('GET', '/api/providers', { session: true })).text).providers[0].id;
  const role = await call('PUT', '/api/model-roles', {
    session: true,
    json: { roles: { stt: { enabled: true, targets: [{ providerId: speechProvider, modelKey: 'stub-stt' }] } } },
  });
  assert.equal(role.status, 200, role.text);
  const upload = (bytes, kind) => (side) => {
    const [type, name] = kind === 'audio' ? ['audio/webm', 'a.webm'] : ['text/plain', 'a.txt'];
    const form = new FormData();
    form.set('file', new Blob([`${side} `.padEnd(bytes, 'x')], { type }), name);
    if (kind === 'document') form.set('collectionId', cid);
    return { key: all, form };
  };
  for (const [label, legacy, current, field] of [['document', '/api/rag/documents', '/api/documents', 'document'], ['audio', '/api/stt', '/api/transcriptions', 'audio']]) {
    const [a, b] = [await call('POST', legacy, upload(512, field)('legacy')), await call('POST', current, upload(512, field)('current'))];
    assert.equal(a.status, b.status, `${label} upload: ${a.text} / ${b.text}`);
    assert.deepEqual(Object.keys(JSON.parse(a.text)).sort(), Object.keys(JSON.parse(b.text)).sort());
    assert.equal(b.status, field === 'document' ? 201 : 200, b.text);
    compared += 1;
    statuses[`${label} upload`] = [b.status];
    await same(`${label} too large`, 'POST', legacy, current, upload(64 * 1024, field));
  }

  // Streams: search, chat turn, and reconnecting to that chat turn.
  const providers = JSON.parse((await call('GET', '/api/providers', { session: true })).text).providers;
  const provider = providers.find((p) => p.chatModels?.length) ?? providers[0];
  const chatModel = { providerId: provider.id, key: 'stub-chat' };
  const embeddingModel = { providerId: provider.id, key: 'stub-embed' };
  const lines = (r) => r.text.trim().split('\n').map((l) => JSON.parse(l.replace(/^data: /, '')).type);
  {
    const options = authed({ query: 'stub', stream: true, chatModel, embeddingModel });
    const a = await call('POST', '/api/search', options());
    const b = await call('POST', '/api/searches', options());
    assert.equal(a.status, 200, a.text);
    assert.equal(b.status, 200, b.text);
    assert.equal(a.headers.get('content-type'), b.headers.get('content-type'));
    assert.deepEqual(lines(a), lines(b));
    compared += 1;
    statuses['search stream'] = [b.status, lines(b).join(',')];
  }
  // A chat turn needs a signed-in session.
  // Saved chats reference the `users` table, which the environment
  // administrator is not in; add the row so that the turn can be saved.
  const me = JSON.parse((await call('GET', '/api/auth/me', { session: true })).text);
  const userId = me.user?.id ?? me.id;
  assert.ok(userId, JSON.stringify(me));
  const db = new Database(path.join(data, 'data', 'db.sqlite'));
  const columns = db.prepare('PRAGMA table_info(users)').all().filter((c) => c.name === 'id' || (c.notnull && c.dflt_value === null));
  db.prepare(`INSERT OR IGNORE INTO users (${columns.map((c) => c.name)}) VALUES (${columns.map(() => '?')})`)
    .run(...columns.map((c) => (c.name === 'id' ? userId : /INT/i.test(c.type) ? 0 : 'probe')));
  db.close();
  const turn = (side) => ({
    session: true,
    json: {
      message: { messageId: `m-${side}`, chatId: `chat-${side}`, content: 'stub' },
      optimizationMode: 'speed', sources: [], history: [], files: [], chatModel, embeddingModel,
    },
  });
  const a = await call('POST', '/api/chat', turn('legacy'));
  const b = await call('POST', '/api/chat-messages', turn('current'));
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  assert.equal(a.headers.get('content-type'), b.headers.get('content-type'));
  assert.deepEqual(lines(a), lines(b));
  compared += 1;
  statuses['chat stream'] = [b.status, lines(b).join(',')];
  const saved = await call('GET', '/api/chats/chat-current', { session: true });
  assert.equal(saved.status, 200, saved.text);
  const backendId = JSON.parse(saved.text).messages?.[0]?.backendId;
  assert.ok(backendId, saved.text);
  const [again] = await same('reconnect stream', 'POST', `/api/reconnect/${backendId}`, `/api/streams/${backendId}/connections`, () => ({ session: true, json: {} }));
  statuses['reconnect stream'].push(again.text ? lines(again).join(',') : '(empty)');

  // One rate-limit bucket per key, whichever path is used.
  for (const [first, second] of [['/api/collections', '/api/rag/collections'], ['/api/rag/collections', '/api/collections']]) {
    const key = await newKey('limited', ['rsch:rag:read'], 2);
    assert.equal((await call('GET', first, { key })).status, 200);
    assert.equal((await call('GET', first, { key })).status, 200);
    const limited = await call('GET', second, { key });
    assert.equal(limited.status, 429, `${second} after ${first}: ${limited.text}`);
    assert.equal(limited.headers.get('x-ratelimit-limit'), '2');
    compared += 1;
  }
  statuses['shared rate limit'] = [429];

  // Audit entries name the new path, whichever one was called.
  assert.match(log, /"resource":"\/api\/collections/);
  assert.doesNotMatch(log, /"resource":"\/api\/(rag|chat"|admin\/scraping)/);
  console.log(JSON.stringify(statuses));
  console.log(`PASS: ${compared} comparisons`);
} finally {
  try { process.kill(-app.pid, 'SIGKILL'); } catch {}
  stub.close();
  stub.closeAllConnections();
  rmSync(data, { recursive: true, force: true });
}

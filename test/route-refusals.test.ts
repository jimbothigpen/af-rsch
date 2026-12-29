import type { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import dbRepo from '../src/lib/db/repository';
import {
  registerActiveJob,
  unregisterActiveJob,
} from '../src/lib/agents/deep/jobControl';

afterEach(() => {
  vi.restoreAllMocks();
});

const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'af-rsch-refusals-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.AUTH_MODE = 'open-dev';
process.env.HOSTNAME = '127.0.0.1';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.AF_RSCH_ANDROID_APK_URL = 'none';
delete process.env.AF_RSCH_ANDROID_APK_PATH;
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

const base = 'http://localhost:3000';
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (path: string, method = 'GET') =>
  new Request(`${base}${path}`, { method }) as unknown as NextRequest;
const post = (path: string, body: unknown, method = 'POST') =>
  new Request(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
const badType = (path: string, method = 'POST') =>
  new Request(`${base}${path}`, {
    method,
    headers: { 'content-type': 'text/plain' },
    body: 'x',
  }) as unknown as NextRequest;
const form = (path: string) =>
  new Request(`${base}${path}`, { method: 'POST', body: new FormData() }) as unknown as NextRequest;

/** The whole body of one of core's `apiError` replies. */
async function refused(
  res: Response,
  status: number,
  error: string,
  message: string,
): Promise<void> {
  assert.equal(res.status, status);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const { requestId: _requestId, ...body } = await res.json();
  void _requestId;
  assert.deepEqual(body, { error, message });
}

const failing = async () => {
  throw new Error('SQLITE_ERROR: driver text');
};

beforeAll(async () => {
  await runMigrations();
});

afterAll(async () => {
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('jobs/[id] refuses an unknown job and a foreign one', async () => {
  const route = await import('../src/app/api/jobs/[id]/route');
  await refused(await route.GET(get('/api/jobs/nope'), params('nope')), 404, 'not_found', 'Research job not found');
  await refused(await route.GET(get('/api/jobs/'), params('')), 400, 'invalid_request', 'Job ID required');
  vi.spyOn(dbRepo, 'getResearchJob').mockImplementation(async () => ({ id: 'j', tenantId: 'other' }) as Awaited<ReturnType<typeof dbRepo.getResearchJob>>);
  await refused(await route.GET(get('/api/jobs/j'), params('j')), 403, 'forbidden', 'Access to this research job is denied');
});

test('jobs/[id]/stream refuses an unknown job and a foreign one', async () => {
  const route = await import('../src/app/api/jobs/[id]/stream/route');
  await refused(await route.GET(get('/api/jobs/nope/stream'), params('nope')), 404, 'not_found', 'Research job not found');
  await refused(await route.GET(get('/api/jobs//stream'), params('')), 400, 'invalid_request', 'Job ID required');
  vi.spyOn(dbRepo, 'getResearchJob').mockImplementation(async () => ({ id: 'j', tenantId: 'other' }) as Awaited<ReturnType<typeof dbRepo.getResearchJob>>);
  await refused(await route.GET(get('/api/jobs/j/stream'), params('j')), 403, 'forbidden', 'Access to this research job is denied');
});

test('jobs/[id]/control refusals', async () => {
  const route = await import('../src/app/api/jobs/[id]/control/route');
  const send = (id: string, body: unknown) =>
    route.POST(post(`/api/jobs/${id}/control`, body), params(id));
  await refused(await send('nope', { action: 'cancel' }), 404, 'not_found', 'Research job not found');

  const controller = {
    jobId: 'live',
    tenantId: 'default',
    cancelJob: () => {},
    cancelSubagent: () => false,
    retrySubagent: () => ({ ok: false, error: 'Subagent not found' }),
    approvePlan: () => false,
    steer: () => {},
  };
  registerActiveJob(controller);
  onTestFinished(() => {
    unregisterActiveJob('live');
  });
  await refused(await send('live', { action: 'nope' }), 400, 'invalid_request', 'Invalid control payload');
  await refused(await send('live', { action: 'retry_subagent', subagentId: 's' }), 400, 'invalid_request', 'Subagent not found');
  await refused(await send('live', { action: 'cancel_subagent', subagentId: 's' }), 400, 'invalid_request', 'Control action failed');

  controller.tenantId = 'other';
  await refused(await send('live', { action: 'cancel' }), 403, 'forbidden', 'Access to this research job is denied');

  vi.spyOn(dbRepo, 'getResearchJob').mockImplementation(async () => ({ id: 'done', tenantId: 'default', status: 'completed' }) as Awaited<ReturnType<typeof dbRepo.getResearchJob>>);
  await refused(await send('done', { action: 'cancel' }), 409, 'conflict', 'Job is no longer actively running');
});

test('chats refuses a failed listing without the driver text', async () => {
  const route = await import('../src/app/api/chats/route');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(dbRepo, 'listChats').mockImplementation(failing);
  await refused(await route.GET(get('/api/chats')), 500, 'internal_error', 'An error has occurred.');
});

test('chats/[id] refusals', async () => {
  const route = await import('../src/app/api/chats/[id]/route');
  await refused(await route.GET(get('/api/chats/nope'), params('nope')), 404, 'not_found', 'Chat not found');
  await refused(await route.DELETE(get('/api/chats/nope', 'DELETE'), params('nope')), 404, 'not_found', 'Chat not found');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(dbRepo, 'findChatById').mockImplementation(failing);
  vi.spyOn(dbRepo, 'deleteChatWithMessages').mockImplementation(failing);
  await refused(await route.GET(get('/api/chats/c'), params('c')), 500, 'internal_error', 'An error has occurred.');
  await refused(await route.DELETE(get('/api/chats/c', 'DELETE'), params('c')), 500, 'internal_error', 'An error has occurred.');
});

test('downloads/android refuses when no APK is configured', async () => {
  const route = await import('../src/app/api/downloads/android/route');
  const message = 'Android APK download is not configured on this instance.';
  await refused(await route.GET(get('/api/downloads/android')), 404, 'not_configured', message);
  await refused(await route.HEAD(get('/api/downloads/android', 'HEAD')), 404, 'not_configured', message);
});

test('uploads refuses a form without an embedding model', async () => {
  const route = await import('../src/app/api/uploads/route');
  await refused(await route.POST(form('/api/uploads')), 400, 'invalid_request', 'Missing embedding model or provider');
});

const contentType = 'Content-Type must be application/json';

test('rag/collections refuses a body that is not JSON', async () => {
  const route = await import('../src/app/api/rag/collections/route');
  await refused(await route.POST(badType('/api/rag/collections')), 415, 'unsupported_media_type', contentType);
});

test('rag/collections/[id] refuses a body that is not JSON', async () => {
  const route = await import('../src/app/api/rag/collections/[id]/route');
  await refused(await route.PATCH(badType('/api/rag/collections/x', 'PATCH'), params('x')), 415, 'unsupported_media_type', contentType);
});

test('rag/crawl refuses a request without url', async () => {
  const route = await import('../src/app/api/rag/crawl/route');
  await refused(await route.POST(post('/api/rag/crawl', {})), 400, 'invalid_request', 'url is required');
});

test('rag/documents refuses a form without a file', async () => {
  const route = await import('../src/app/api/rag/documents/route');
  await refused(await route.POST(form('/api/rag/documents')), 400, 'invalid_request', 'Missing file in form data');
});

test('rag/documents/[id] refuses an unknown document', async () => {
  const route = await import('../src/app/api/rag/documents/[id]/route');
  await refused(await route.GET(get('/api/rag/documents/nope'), params('nope')), 404, 'not_found', 'Document not found');
});

test('rag/documents/[id]/recrawl refuses an unknown document', async () => {
  const route = await import('../src/app/api/rag/documents/[id]/recrawl/route');
  const res = await route.POST(get('/api/rag/documents/nope/recrawl', 'POST'), params('nope'));
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not_found');
});

test('rag/search refuses a request without query', async () => {
  const route = await import('../src/app/api/rag/search/route');
  await refused(await route.POST(post('/api/rag/search', {})), 400, 'invalid_request', 'query is required');
});

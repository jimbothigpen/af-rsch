import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { logger } from '../src/lib/logger';
import { NextRequest } from 'next/server';

async function assertApiError(
  res: Response,
  expectedStatus: number,
  expectedCode: string,
): Promise<Record<string, unknown>> {
  assert.equal(res.status, expectedStatus);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.error, expectedCode);
  assert.equal(typeof body.message, 'string');
  assert.ok((body.message as string).length > 0);
  return body;
}

function withOpenDev(fn: () => Promise<void>) {
  return async () => {
    const prevAuthMode = process.env.AUTH_MODE;
    const prevOidc = process.env.OIDC_ENABLED;
    const prevAllowRemote = process.env.AUTH_OPEN_DEV_ALLOW_REMOTE;
    process.env.AUTH_MODE = 'open-dev';
    process.env.OIDC_ENABLED = 'false';
    process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = 'true';
    try {
      await fn();
    } finally {
      if (prevAuthMode === undefined) delete process.env.AUTH_MODE;
      else process.env.AUTH_MODE = prevAuthMode;
      if (prevOidc === undefined) delete process.env.OIDC_ENABLED;
      else process.env.OIDC_ENABLED = prevOidc;
      if (prevAllowRemote === undefined) delete process.env.AUTH_OPEN_DEV_ALLOW_REMOTE;
      else process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = prevAllowRemote;
    }
  };
}

test(
  'api/chat-messages: empty message returns apiError 400 invalid_request',
  withOpenDev(async () => {
    const { POST } = await import('../src/app/api/chat-messages/route');
    const res = await POST(
      new Request('http://localhost:3000/api/chat-messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: { messageId: 'm1', chatId: 'c1', content: '' },
          optimizationMode: 'speed',
          chatModel: { providerId: 'p1', key: 'k1' },
          embeddingModel: { providerId: 'p1', key: 'e1' },
        }),
      }),
    );
    await assertApiError(res, 400, 'invalid_request');
  }),
);

test(
  'api/searches: missing query returns apiError 400 invalid_request',
  withOpenDev(async () => {
    const { POST } = await import('../src/app/api/searches/route');
    const res = await POST(
      new Request('http://localhost:3000/api/searches', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    await assertApiError(res, 400, 'invalid_request');
  }),
);

test(
  'api/web-searches: missing q param returns apiError 400 invalid_request',
  withOpenDev(async () => {
    const { GET } = await import('../src/app/api/web-searches/route');
    const res = await GET(new Request('http://localhost:3000/api/web-searches'));
    await assertApiError(res, 400, 'invalid_request');
  }),
);

test(
  'api/v1/chat/completions: empty messages returns apiError 400 invalid_request',
  withOpenDev(async () => {
    const { POST } = await import('../src/app/api/v1/chat/completions/route');
    const res = await POST(
      new Request('http://localhost:3000/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [] }),
      }),
    );
    await assertApiError(res, 400, 'invalid_request');
  }),
);

test(
  'api/suggestions: model error returns apiError 500 internal_error without leaking detail',
  withOpenDev(async () => {
    const { default: ModelRegistry } = await import('../src/lib/models/registry');
    const orig = ModelRegistry.prototype.loadChatModel;
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
    ModelRegistry.prototype.loadChatModel = async () => {
      throw new Error('driver-secret-suggestions');
    };
    try {
      const { POST } = await import('../src/app/api/suggestions/route');
      const res = await POST(
        new Request('http://localhost:3000/api/suggestions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chatHistory: [],
            chatModel: { providerId: 'p1', key: 'k1' },
          }),
        }),
      );
      const body = await assertApiError(res, 500, 'internal_error');
      assert.equal(body.message, 'An error occurred while generating suggestions');
      assert.ok(!JSON.stringify(body).includes('driver-secret-suggestions'));
      assert.deepEqual(errorLog.mock.calls, [
        ['An error occurred while generating suggestions', { errorKind: 'Error' }],
      ]);
    } finally {
      errorLog.mockRestore();
      ModelRegistry.prototype.loadChatModel = orig;
    }
  }),
);

test(
  'api/images: model error returns apiError 500 internal_error without leaking detail',
  withOpenDev(async () => {
    const { default: ModelRegistry } = await import('../src/lib/models/registry');
    const orig = ModelRegistry.prototype.loadChatModel;
    ModelRegistry.prototype.loadChatModel = async () => {
      throw new Error('driver-secret-images');
    };
    try {
      const { POST } = await import('../src/app/api/images/route');
      const res = await POST(
        new Request('http://localhost:3000/api/images', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: 'cats',
            chatHistory: [],
            chatModel: { providerId: 'p1', key: 'k1' },
          }),
        }),
      );
      const body = await assertApiError(res, 500, 'internal_error');
      assert.ok(!String(body.message).includes('driver-secret-images'));
    } finally {
      ModelRegistry.prototype.loadChatModel = orig;
    }
  }),
);

test(
  'api/videos: model error returns apiError 500 internal_error without leaking detail',
  withOpenDev(async () => {
    const { default: ModelRegistry } = await import('../src/lib/models/registry');
    const orig = ModelRegistry.prototype.loadChatModel;
    ModelRegistry.prototype.loadChatModel = async () => {
      throw new Error('driver-secret-videos');
    };
    try {
      const { POST } = await import('../src/app/api/videos/route');
      const res = await POST(
        new Request('http://localhost:3000/api/videos', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: 'cats',
            chatHistory: [],
            chatModel: { providerId: 'p1', key: 'k1' },
          }),
        }),
      );
      const body = await assertApiError(res, 500, 'internal_error');
      assert.ok(!String(body.message).includes('driver-secret-videos'));
    } finally {
      ModelRegistry.prototype.loadChatModel = orig;
    }
  }),
);

test(
  'api/transcriptions: missing file returns apiError 400 missing_audio_file',
  withOpenDev(async () => {
    const { POST } = await import('../src/app/api/transcriptions/route');
    const form = new FormData();
    const res = await POST(
      new NextRequest('http://localhost:3000/api/transcriptions', {
        method: 'POST',
        body: form,
      }),
    );
    await assertApiError(res, 400, 'missing_audio_file');
  }),
);

test(
  'api/tts: missing text returns apiError 400 missing_text',
  withOpenDev(async () => {
    const { POST } = await import('../src/app/api/tts/route');
    const res = await POST(
      new NextRequest('http://localhost:3000/api/tts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '' }),
      }),
    );
    await assertApiError(res, 400, 'missing_text');
  }),
);

test(
  'api/streams/[id]/connections: unknown session returns apiError 404 not_found',
  withOpenDev(async () => {
    const { default: SessionManager } = await import('../src/lib/session');
    const orig = SessionManager.getSessionAsync;
    SessionManager.getSessionAsync = async () => undefined;
    try {
      const { POST } = await import('../src/app/api/streams/[id]/connections/route');
      const res = await POST(
        new Request('http://localhost:3000/api/streams/missing-id/connections', {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: 'missing-id' }) },
      );
      await assertApiError(res, 404, 'not_found');
    } finally {
      SessionManager.getSessionAsync = orig;
    }
  }),
);

test(
  'api/ag-ui: invalid run input returns apiError 400 invalid_request',
  withOpenDev(async () => {
    const { POST } = await import('../src/app/api/ag-ui/route');
    const res = await POST(
      new Request('http://localhost:3000/api/ag-ui', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    await assertApiError(res, 400, 'invalid_request');
  }),
);

test(
  'api/ag-ui/[mode]: unknown preset mode returns apiError 404 not_found',
  withOpenDev(async () => {
    const { GET } = await import('../src/app/api/ag-ui/[mode]/route');
    const res = await GET(
      new Request('http://localhost:3000/api/ag-ui/unknown-mode'),
      { params: Promise.resolve({ mode: 'unknown-mode' }) },
    );
    await assertApiError(res, 404, 'not_found');
  }),
);

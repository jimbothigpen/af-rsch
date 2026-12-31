import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';

import configManager from '../src/lib/config';

afterEach(() => {
  vi.restoreAllMocks();
});

process.env.AUTH_MODE = 'open-dev';
process.env.OIDC_ENABLED = 'false';
process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = 'true';
for (const role of ['TTS', 'STT', 'AUDIO_UNDERSTANDING']) {
  delete process.env[`AF_RSCH_ROLE_${role}`];
}

/** A model server that notes each request's path and body. */
async function modelServer() {
  const seen: { path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ path: req.url!, body: Buffer.concat(chunks).toString() });
      if (req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'content-type': 'audio/wav' }).end('RIFF');
      } else {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ text: 'heard' }));
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  onTestFinished(() => {
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { seen, baseURL: `http://127.0.0.1:${port}/v1` };
}

function chooseRoles(roles: Record<string, string>, baseURL?: string) {
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles') {
      return Object.fromEntries(
        Object.entries(roles).map(([role, modelKey]) => [
          role,
          { enabled: true, targets: [{ providerId: 'speech', modelKey }] },
        ]),
      );
    }
    if (key === 'modelProviders') {
      return [{ id: 'speech', type: 'openai', config: { baseURL } }];
    }
    return fallback;
  });
}

async function speak() {
  const { POST } = await import('../src/app/api/tts/route');
  return POST(
    new NextRequest('http://localhost:3000/api/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hello' }),
    }),
  );
}

async function transcribe() {
  const { POST } = await import('../src/app/api/transcriptions/route');
  const form = new FormData();
  form.append('file', new File(['audio'], 'a.webm', { type: 'audio/webm' }));
  return POST(
    new NextRequest('http://localhost:3000/api/transcriptions', { method: 'POST', body: form }),
  );
}

async function assertNoModel(res: Response, role: string) {
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, 'no_model_for_role');
  assert.match(body.message, new RegExp(`No model is configured for role "${role}"`));
}

test('api/tts calls the model of the tts role', async () => {
  const server = await modelServer();
  chooseRoles({ tts: 'chosen-voice-model' }, server.baseURL);
  const res = await speak();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-tts-model'), 'chosen-voice-model');
  assert.ok(server.seen[0]);
  assert.equal(server.seen[0].path, '/v1/audio/speech');
  assert.equal(JSON.parse(server.seen[0].body).model, 'chosen-voice-model');
});

test('api/tts without a model for tts answers core no_model_for_role', async () => {
  chooseRoles({});
  await assertNoModel(await speak(), 'tts');
});

test('api/transcriptions calls the model of the stt role', async () => {
  const server = await modelServer();
  chooseRoles({ stt: 'chosen-ear-model' }, server.baseURL);
  const res = await transcribe();
  assert.deepEqual(await res.json(), { text: 'heard', model: 'chosen-ear-model' });
  assert.ok(server.seen[0]);
  assert.equal(server.seen[0].path, '/v1/audio/transcriptions');
  assert.match(server.seen[0].body, /chosen-ear-model/);
});

test('api/transcriptions with only audioUnderstanding answers core no_model_for_role', async () => {
  const server = await modelServer();
  chooseRoles({ audioUnderstanding: 'chosen-ear-model' }, server.baseURL);
  await assertNoModel(await transcribe(), 'stt');
  assert.equal(server.seen.length, 0);
});

test('api/transcriptions without a model for stt answers core no_model_for_role', async () => {
  chooseRoles({});
  await assertNoModel(await transcribe(), 'stt');
});

test('the API description lists 409 for both speech routes', async () => {
  const { openapiDocument } = await import('../src/lib/openapi');
  const paths = openapiDocument().paths;
  for (const path of ['/api/tts', '/api/transcriptions']) {
    assert.ok(paths[path]!.post!.responses['409'], path);
  }
});

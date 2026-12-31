import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { extractApiKeyFromRequest } from '../src/lib/auth/apiKeys';

test('extractApiKeyFromRequest: extracts single-token Bearer credentials (case-insensitive, tab/space, trimmed)', () => {
  assert.equal(
    extractApiKeyFromRequest(
      new Request('http://localhost:3000/api/searches', {
        headers: { authorization: 'Bearer rsch_live_abc123' },
      }),
    ),
    'rsch_live_abc123',
  );

  assert.equal(
    extractApiKeyFromRequest(
      new Request('http://localhost:3000/api/searches', {
        headers: { authorization: 'bearer\trsch_live_tab123  ' },
      }),
    ),
    'rsch_live_tab123',
  );

  assert.equal(
    extractApiKeyFromRequest(
      new Request('http://localhost:3000/api/searches', {
        headers: { authorization: '  BEARER   rsch_live_ws123  ' },
      }),
    ),
    'rsch_live_ws123',
  );
});

test('extractApiKeyFromRequest: rejects malformed or multi-token Bearer headers and falls back to x-api-key', () => {
  assert.equal(
    extractApiKeyFromRequest(
      new Request('http://localhost:3000/api/searches', {
        headers: { authorization: 'Bearer   ' },
      }),
    ),
    null,
  );

  assert.equal(
    extractApiKeyFromRequest(
      new Request('http://localhost:3000/api/searches', {
        headers: { authorization: 'Bearer tok1 tok2' },
      }),
    ),
    null,
  );

  assert.equal(
    extractApiKeyFromRequest(
      new Request('http://localhost:3000/api/searches', {
        headers: {
          authorization: 'Basic dXNlcjpwYXNz',
          'x-api-key': '  rsch_live_fallback  ',
        },
      }),
    ),
    'rsch_live_fallback',
  );
});

test('extractApiKeyFromRequest: prefers Bearer over x-api-key when both are present', () => {
  assert.equal(
    extractApiKeyFromRequest(
      new Request('http://localhost:3000/api/searches', {
        headers: {
          authorization: 'Bearer rsch_live_primary',
          'x-api-key': 'rsch_live_secondary',
        },
      }),
    ),
    'rsch_live_primary',
  );
});

test('apiKeys.ts delegates Authorization Bearer parsing to @agent-fabric/core/auth parseBearer', () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/auth/apiKeys.ts'),
    'utf8',
  );
  assert.match(source, /\bparseBearer\b/);
  assert.doesNotMatch(source, /authHeader\.toLowerCase\(\)\.startsWith\(['"]bearer ['"]\)/);
});

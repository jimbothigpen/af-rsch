import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getEnvBool, getEnvInt, getEnvOrFile } from '../src/lib/config/env';
import {
  REDACTED_SECRET,
  mergeRedactedConfig,
  redactConfigObject,
} from '../src/lib/config/secrets';
import {
  isPrivateOrReservedIp,
  isSafeHrefProtocol,
  normalizeUrl,
  validateScrapeUrl,
} from '../src/lib/utils/urlSecurity';
import { computeSimilarity, getTokenCount, splitText } from '@agent-fabric/core/ai';

test('getEnvOrFile reads *_FILE secret with precedence over direct env', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-env-test-'));
  const secretPath = path.join(tmpDir, 'my_secret');
  fs.writeFileSync(secretPath, 'super-secret-value\n', 'utf8');

  process.env.TEST_AF_RSCH_SECRET = 'direct-value';
  process.env.TEST_AF_RSCH_SECRET_FILE = secretPath;

  try {
    assert.equal(getEnvOrFile('TEST_AF_RSCH_SECRET'), 'super-secret-value');
    delete process.env.TEST_AF_RSCH_SECRET_FILE;
    assert.equal(getEnvOrFile('TEST_AF_RSCH_SECRET'), 'direct-value');
    delete process.env.TEST_AF_RSCH_SECRET;
    assert.equal(getEnvOrFile('TEST_AF_RSCH_SECRET', 'fallback'), 'fallback');
  } finally {
    delete process.env.TEST_AF_RSCH_SECRET;
    delete process.env.TEST_AF_RSCH_SECRET_FILE;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const SECRET_NAME = 'TEST_AF_RSCH_MOUNT';
const INLINE_VALUE = 'inline-value-never-printed';

/** Paths that cannot be read as a file; a mode 000 file stays readable for root. */
function unreadablePaths(tmpDir: string): string[] {
  const missing = path.join(tmpDir, 'missing');
  const directory = path.join(tmpDir, 'directory');
  fs.mkdirSync(directory);
  const paths = [missing, directory];
  if (process.getuid?.() !== 0) {
    const locked = path.join(tmpDir, 'locked');
    fs.writeFileSync(locked, 'locked-value\n', { mode: 0o000 });
    paths.push(locked);
  }
  return paths;
}

function withSecretMount(run: (tmpDir: string) => void): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-mount-test-'));
  try {
    run(tmpDir);
  } finally {
    delete process.env[SECRET_NAME];
    delete process.env[`${SECRET_NAME}_FILE`];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Runs a copy of entrypoint.sh whose server.js prints the hydrated variable. */
function runEntrypoint(tmpDir: string, secretPath: string) {
  const script = path.join(tmpDir, 'entrypoint.sh');
  fs.copyFileSync(path.join(__dirname, '..', 'entrypoint.sh'), script);
  fs.writeFileSync(
    path.join(tmpDir, 'server.js'),
    `console.log('server:' + JSON.stringify(process.env.${SECRET_NAME}));\n`,
  );
  return spawnSync('sh', [script], {
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      [SECRET_NAME]: INLINE_VALUE,
      [`${SECRET_NAME}_FILE`]: secretPath,
    },
  });
}

test('getEnvOrFile throws on an unreadable *_FILE instead of falling back', () => {
  withSecretMount((tmpDir) => {
    process.env[SECRET_NAME] = INLINE_VALUE;
    for (const secretPath of unreadablePaths(tmpDir)) {
      process.env[`${SECRET_NAME}_FILE`] = secretPath;
      assert.throws(
        () => getEnvOrFile(SECRET_NAME, 'fallback'),
        { message: `Failed to read ${SECRET_NAME}_FILE` },
        secretPath,
      );
    }
  });
});

test('getEnvOrFile gives the fallback, not the inline value, for an empty *_FILE', () => {
  withSecretMount((tmpDir) => {
    const secretPath = path.join(tmpDir, 'empty');
    fs.writeFileSync(secretPath, '');
    process.env[SECRET_NAME] = INLINE_VALUE;
    process.env[`${SECRET_NAME}_FILE`] = secretPath;
    assert.equal(getEnvOrFile(SECRET_NAME), undefined);
    assert.equal(getEnvOrFile(SECRET_NAME, 'fallback'), 'fallback');
  });
});

test('getEnvOrFile reads a good *_FILE over the inline value', () => {
  withSecretMount((tmpDir) => {
    const secretPath = path.join(tmpDir, 'good');
    fs.writeFileSync(secretPath, 'file-value\n');
    process.env[SECRET_NAME] = INLINE_VALUE;
    process.env[`${SECRET_NAME}_FILE`] = secretPath;
    assert.equal(getEnvOrFile(SECRET_NAME), 'file-value');
  });
});

test('entrypoint exits 1 on an unreadable *_FILE and names only the variable', () => {
  withSecretMount((tmpDir) => {
    for (const secretPath of unreadablePaths(tmpDir)) {
      const result = runEntrypoint(tmpDir, secretPath);
      assert.equal(result.status, 1, secretPath);
      assert.equal(
        result.stderr,
        `entrypoint: secret file for ${SECRET_NAME}_FILE is not readable\n`,
      );
      assert.equal(result.stdout, '');
    }
  });
});

test('entrypoint exports an empty *_FILE as empty, over the inline value', () => {
  withSecretMount((tmpDir) => {
    const secretPath = path.join(tmpDir, 'empty');
    fs.writeFileSync(secretPath, '');
    const result = runEntrypoint(tmpDir, secretPath);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^server:""$/m);
  });
});

test('entrypoint exports a good *_FILE over the inline value', () => {
  withSecretMount((tmpDir) => {
    const secretPath = path.join(tmpDir, 'good');
    fs.writeFileSync(secretPath, 'file "value" $HOME `id`\n');
    const result = runEntrypoint(tmpDir, secretPath);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(
      result.stdout.includes(
        `server:${JSON.stringify('file "value" $HOME `id`')}\n`,
      ),
      result.stdout,
    );
  });
});

test('getEnvBool and getEnvInt parse values cleanly', () => {
  process.env.TEST_BOOL = 'true';
  process.env.TEST_INT = '42';
  try {
    assert.equal(getEnvBool('TEST_BOOL', false), true);
    assert.equal(getEnvInt('TEST_INT', 10), 42);
    assert.equal(getEnvBool('NON_EXISTENT_BOOL', false), false);
    assert.equal(getEnvInt('NON_EXISTENT_INT', 7), 7);
  } finally {
    delete process.env.TEST_BOOL;
    delete process.env.TEST_INT;
  }
});

test('redactConfigObject masks password/secret fields and mergeRedactedConfig preserves untouched secrets', () => {
  const fields = [
    { key: 'apiKey', type: 'password' },
    { key: 'baseURL', type: 'string' },
  ] as Parameters<typeof redactConfigObject>[1];
  const raw = { apiKey: 'sk-real-key-123', baseURL: 'https://example.com/v1' };
  const redacted = redactConfigObject(raw, fields);

  assert.equal(redacted.apiKey, REDACTED_SECRET);
  assert.equal(redacted.baseURL, 'https://example.com/v1');

  // Untouched sentinel preserves original secret
  const mergedSame = mergeRedactedConfig(
    raw,
    { apiKey: REDACTED_SECRET, baseURL: 'https://new.example.com/v1' },
    fields,
  );
  assert.equal(mergedSame.apiKey, 'sk-real-key-123');
  assert.equal(mergedSame.baseURL, 'https://new.example.com/v1');

  // Explicit new secret replaces original
  const mergedNew = mergeRedactedConfig(
    raw,
    { apiKey: 'sk-updated-key-456', baseURL: 'https://new.example.com/v1' },
    fields,
  );
  assert.equal(mergedNew.apiKey, 'sk-updated-key-456');
});

test('SSRF validator blocks private IPs, localhost, metadata, and non-http protocols', async () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true); // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('172.16.0.1'), true); // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true); // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

  assert.equal((await validateScrapeUrl('file:///etc/passwd')).allowed, false);
  assert.equal((await validateScrapeUrl('javascript:alert(1)')).allowed, false);
  assert.equal((await validateScrapeUrl('http://127.0.0.1:8080')).allowed, false);
  assert.equal(
    (await validateScrapeUrl('http://169.254.169.254/latest/meta-data')).allowed,
    false,
  );
  assert.equal((await validateScrapeUrl('http://localhost:3000')).allowed, false);
  assert.equal((await validateScrapeUrl('https://93.184.216.34/docs')).allowed, true);

  // Explicit allowlist permits internal host when configured
  process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS = 'internal.example';
  // An allowed name must still resolve, so that its addresses can be checked.
  const lookup = vi
    .spyOn(dns, 'lookup')
    .mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as never); // af-verify-scrub-ignore: synthetic internal SSRF fixture
  try {
    assert.equal(
      (await validateScrapeUrl('https://internal.example/page')).allowed,
      true,
    );
  } finally {
    delete process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS;
    lookup.mockRestore();
  }
});

test('normalizeUrl strips hashes, tracking params, default ports, and trailing slashes', () => {
  assert.equal(
    normalizeUrl('HTTPS://Example.COM:443/docs/intro/?utm_source=x&b=2&a=1#top'),
    'https://example.com/docs/intro?a=1&b=2',
  );
  assert.equal(isSafeHrefProtocol('https://example.com'), true);
  assert.equal(isSafeHrefProtocol('file_id://abc123'), true);
  assert.equal(isSafeHrefProtocol('javascript:alert(1)'), false);
});

test('splitText handles oversized segments without infinite looping', () => {
  const giantTokenRun = 'supercalifragilisticexpialidocious'.repeat(120);
  const chunks = splitText(giantTokenRun, 64, 8);
  assert.ok(chunks.length > 1, 'Expected multiple chunks for oversized segment');
  assert.ok(
    chunks.every((c) => c.length > 0),
    'All chunks should be non-empty',
  );
});

test('rsch-405: splitText, getTokenCount and computeSimilarity exist only in @agent-fabric/core/ai and match old pieces', () => {
  const repoRoot = path.join(__dirname, '..');
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'src/lib/utils/splitText.ts')),
    false,
    'src/lib/utils/splitText.ts should be deleted',
  );
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'src/lib/utils/computeSimilarity.ts')),
    false,
    'src/lib/utils/computeSimilarity.ts should be deleted',
  );
  const digestSource = fs.readFileSync(
    path.join(repoRoot, 'src/lib/agents/search/digest.ts'),
    'utf8',
  );
  assert.doesNotMatch(
    digestSource,
    /from\s+['"]js-tiktoken['"]/,
    'digest.ts should not load js-tiktoken directly',
  );

  // Old results written down from src/lib/utils/splitText.ts before deletion
  const samples: Array<{
    name: string;
    text: string;
    maxTokens: number;
    overlapTokens: number;
    expectedPieces: string[];
  }> = [
    {
      name: 'prose',
      text: 'First sentence here. Second sentence follows! Third question? Fourth item; fifth: something. 1. Numbered item. - Bullet one. * Bullet two.\nNew line here.',
      maxTokens: 12,
      overlapTokens: 4,
      expectedPieces: [
        'First sentence here. Second sentence follows! ',
        'Third question? Fourth item; fifth: ',
        'fifth: something. 1. Numbered item. ',
        '- Bullet one. * Bullet two.\n',
        'Bullet two.\nNew line here.',
      ],
    },
    {
      name: 'greek_alphabet',
      text: 'Alpha beta gamma delta epsilon zeta. Eta theta iota kappa lambda mu. Nu xi omicron pi rho sigma. Tau upsilon phi chi psi omega.',
      maxTokens: 10,
      overlapTokens: 3,
      expectedPieces: [
        'Alpha beta gamma delta epsilon zeta. ',
        'Eta theta iota kappa lambda mu. ',
        'Nu xi omicron pi rho sigma. ',
        'Tau upsilon phi chi psi omega.',
      ],
    },
    {
      name: 'technical_notes',
      text: 'Latency was 12.4 ms at p95. Memory usage stayed under 256 MB.\nCheck config/env.ts for defaults; verify pool size: 10 connections max. 2. Retry backoff starts at 500 ms.',
      maxTokens: 16,
      overlapTokens: 5,
      expectedPieces: [
        'Latency was 12.4 ms at p95. ',
        'Memory usage stayed under 256 MB.\nCheck config/env.ts for defaults; ',
        'verify pool size: 10 connections max. 2. ',
        '2. Retry backoff starts at 500 ms.',
      ],
    },
  ];

  for (const sample of samples) {
    assert.deepEqual(
      splitText(sample.text, sample.maxTokens, sample.overlapTokens),
      sample.expectedPieces,
      `splitText mismatch for sample ${sample.name}`,
    );
    assert.ok(getTokenCount(sample.text) > 0);
  }

  assert.equal(computeSimilarity([1, 0], [1, 0]), 1);
  assert.equal(computeSimilarity([1, 0], [0, 1]), 0);
  assert.equal(computeSimilarity([0, 0], [1, 2]), 0);
  assert.throws(() => computeSimilarity([1], [1, 2]), /same length/);
});

import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const DOCKERFILES = ['Dockerfile', 'Dockerfile.full', 'Dockerfile.slim'] as const;

test('ec47e2a5: every Dockerfile passes BUILD_VERSION and GIT_COMMIT into the final stage', () => {
  for (const name of DOCKERFILES) {
    const source = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
    const finalStage = source.split(/^FROM .*$/m).at(-1) as string;
    const lines = finalStage.split('\n').map((line) => line.trim());

    for (const setting of ['BUILD_VERSION', 'GIT_COMMIT']) {
      const arg = lines.indexOf(`ARG ${setting}=`);
      const env = lines.findIndex((line) => line.includes(`${setting}=$${setting}`));
      assert.notEqual(arg, -1, `${name}: final stage lacks ARG ${setting}=`);
      assert.ok(env > arg, `${name}: final stage lacks ${setting}=$${setting} after the ARG`);
    }
  }
});

test('rsch-908: all three Dockerfiles match core v0.4.6 template metadata, healthcheck, and paths', () => {
  for (const name of DOCKERFILES) {
    const source = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
    const finalStage = source.split(/^FROM .*$/m).at(-1) as string;

    assert.match(
      source,
      /^# syntax=docker\/dockerfile:1\.7/m,
      `${name}: must declare # syntax=docker/dockerfile:1.7`,
    );
    assert.match(
      source,
      /FROM node:26\.14\.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base/,
      `${name}: must pin base image digest as in core template`,
    );

    assert.match(finalStage, /^ARG SOURCE_URL=$/m, `${name}: final stage lacks ARG SOURCE_URL=`);
    assert.match(
      finalStage,
      /org\.opencontainers\.image\.version="\$BUILD_VERSION"/,
      `${name}: missing OCI version label`,
    );
    assert.match(
      finalStage,
      /org\.opencontainers\.image\.revision="\$GIT_COMMIT"/,
      `${name}: missing OCI revision label`,
    );
    assert.match(
      finalStage,
      /org\.opencontainers\.image\.source="\$SOURCE_URL"/,
      `${name}: missing OCI source label`,
    );

    assert.match(
      finalStage,
      /HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3\s*\\\s*\n\s*CMD node -e "fetch\('http:\/\/127\.0\.0\.1:'\+\(process\.env\.PORT\|\|3000\)\+'\/api\/health'\)/,
      `${name}: missing core template HEALTHCHECK`,
    );

    assert.doesNotMatch(source, /^\s*(?:ONBUILD\s+)?VOLUME\b/im, `${name}: must not declare VOLUME`);
    assert.doesNotMatch(source, /DATA_DIR=\/data/, `${name}: must not set DATA_DIR=/data`);
    assert.match(
      finalStage,
      /^ENTRYPOINT \["\/entrypoint\.sh"\]$/m,
      `${name}: missing ENTRYPOINT ["/entrypoint.sh"]`,
    );
    assert.match(
      finalStage,
      /COPY --chown=(?:node:node|searxng:searxng) entrypoint\.sh \/entrypoint\.sh/,
      `${name}: must copy entrypoint.sh to /entrypoint.sh`,
    );
  }
});

test('rsch-908: .env.example names the SQLite path the code uses without DATA_DIR', () => {
  const envExample = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
  assert.doesNotMatch(envExample, /^\s*DATA_DIR=/m);
  assert.match(envExample, /data\/db\.sqlite/);
});

test('rsch-908: entrypoint.sh skips *_CA_FILE and SSL_CERT_FILE', () => {
  const entrypoint = fs.readFileSync(path.join(__dirname, '..', 'entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /\*_CA_FILE\|SSL_CERT_FILE/);
});

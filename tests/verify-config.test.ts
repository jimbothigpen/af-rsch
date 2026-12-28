import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

test('rsch-602: af-verify.json exists and is valid JSON object', () => {
  const verifyConfigPath = path.join(REPO_ROOT, 'af-verify.json');
  assert.equal(fs.existsSync(verifyConfigPath), true, 'af-verify.json must exist');
  const parsed = JSON.parse(fs.readFileSync(verifyConfigPath, 'utf8'));
  assert.equal(typeof parsed, 'object');
  assert.notEqual(parsed, null);
  assert.equal(Array.isArray(parsed), false);
});

test('rsch-602: package.json verify script uses af-verify --strict-adapters --strict-ui', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts?.verify, 'af-verify --strict-adapters --strict-ui');
});

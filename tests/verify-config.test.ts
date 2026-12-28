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

test('rsch-992: .github/workflows/ci.yml matches @agent-fabric/verify standard template', () => {
const ci = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
const standardCi = fs.readFileSync(
path.join(REPO_ROOT, 'node_modules/@agent-fabric/verify/dist/standard/.github/workflows/ci.yml'),
'utf8',
);
assert.equal(ci, standardCi);
});

test('rsch-992: only the standard ci.yml workflow is present', () => {
const workflowDir = path.join(REPO_ROOT, '.github/workflows');
assert.deepEqual(fs.readdirSync(workflowDir).sort(), ['ci.yml']);
});

test('rsch-992: af-verify.json has approved UI exceptions for the hidden file inputs', () => {
const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'af-verify.json'), 'utf8'));
const exceptions = parsed.ui?.exceptions;
assert.ok(Array.isArray(exceptions));
for (const file of [
'src/components/MessageInputActions/Attach.tsx',
'src/components/MessageInputActions/AttachSmall.tsx',
]) {
const entry = exceptions.find((item: { file?: string }) => item.file === file);
assert.ok(entry, `missing ui exception for ${file}`);
assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length > 0);
assert.ok(typeof entry.approvedBy === 'string' && entry.approvedBy.trim().length > 0);
}
});

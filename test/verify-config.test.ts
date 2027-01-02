import { test } from 'vitest';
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

test('rsch-992: af-verify.json holds only the coordinator-approved exceptions', () => {
  const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'af-verify.json'), 'utf8'));
  assert.deepEqual(parsed.ui, {
    exceptions: [
      {
        file: 'src/components/Settings/RschSettings.tsx',
        approvedBy: 'af-coordinator',
        reason:
          "Permanent: own sections for af-rsch's domain settings (chat media search, search, scraping) and the Android APK download link.",
      },
    ],
  });
  assert.equal(parsed.adapters, undefined);
  assert.deepEqual(parsed.repo, { exceptions: [] });

  const exceptions: {
    id: string;
    reason: string;
    coreLacks: string;
    approvedBy: string;
    files: string[];
  }[] = parsed.alignment?.exceptions ?? [];
  assert.deepEqual(
    Object.fromEntries(exceptions.map((e) => [e.id, e.files])),
    {
      'ai-client': ['src/lib/assistant.ts'],
      'agent-run-files': ['src/lib/openapi.ts'],
      'bootstrap-config': ['src/lib/config/bootstrap.ts'],
      'db-full-text-search': ['src/lib/db/migrate.ts'],
      'mcp-server-registry': [
        'src/lib/db/migrate.ts',
        'src/lib/db/schema.pg.ts',
        'src/lib/db/schema.sqlite.ts',
      ],
      'api-keys': ['src/lib/db/migrate.ts'],
    },
  );
  assert.equal(exceptions.length, 6);
  const coreTasks: Record<string, string> = {
    'ai-client': '6e2f9e81-2d05-496c-a70d-1c98f3f57f40',
    'agent-run-files': 'cc1e211d-be61-4dee-9a36-bfab01f8c25a',
    'bootstrap-config': '246e1f5d-9cd2-447b-9a6d-f4febcd4432a',
    'db-full-text-search': 'cd3bb215-a90c-4c6a-bc73-1d6b669f0500',
    'mcp-server-registry': '389b27a4-63fd-4d40-9c49-a33980f3f56d',
  };
  for (const e of exceptions) {
    assert.equal(e.approvedBy, 'af-coordinator', e.id);
    assert.ok(e.coreLacks, e.id);
    const task = coreTasks[e.id];
    assert.ok(
      e.reason.startsWith(task ? `Temporary until core task ${task}: ` : 'Permanent, '),
      e.id,
    );
  }
});

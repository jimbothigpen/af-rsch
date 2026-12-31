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

test('rsch-992: the only af-verify.json exceptions are the coordinator-approved ui and rule-9', () => {
  const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'af-verify.json'), 'utf8'));
  assert.deepEqual(parsed.ui, {
    exceptions: [
      {
        file: 'src/components/Settings/RschSettings.tsx',
        approvedBy: 'af-coordinator',
        reason:
          "Permanent: own sections for af-rsch's domain settings (preferences, personalization, search, scraping, infrastructure) and the Android APK download link. Temporary (ed8c8268-a9e6-4659-837e-2096a233b921): the MCP client configuration snippet.",
      },
    ],
  });
  assert.equal(parsed.adapters, undefined);
  assert.deepEqual(parsed.repo, {
    exceptions: [
      {
        id: 'rule-9',
        approvedBy: 'af-coordinator',
        coreLacks: '1bfd20ea-5a3a-43b8-a7be-fdef6ae7d451',
        reason:
          'Permanent: outside protocols (/api/v1/*, /api/ag-ui*) and af-rsch research/scraping API (rag/*, chat, search, web-search, stt, reconnect, admin/scraping).',
        files: [
          'src/app/api/admin/scraping/route.ts',
          'src/app/api/ag-ui/[mode]/route.ts',
          'src/app/api/ag-ui/route.ts',
          'src/app/api/chat/route.ts',
          'src/app/api/rag/collections/[id]/route.ts',
          'src/app/api/rag/collections/route.ts',
          'src/app/api/rag/crawl/route.ts',
          'src/app/api/rag/documents/[id]/recrawl/route.ts',
          'src/app/api/rag/documents/[id]/route.ts',
          'src/app/api/rag/documents/route.ts',
          'src/app/api/rag/search/route.ts',
          'src/app/api/reconnect/[id]/route.ts',
          'src/app/api/search/route.ts',
          'src/app/api/stt/route.ts',
          'src/app/api/v1/chat/completions/route.ts',
          'src/app/api/v1/models/route.ts',
          'src/app/api/web-search/route.ts',
        ],
      },
    ],
  });
});

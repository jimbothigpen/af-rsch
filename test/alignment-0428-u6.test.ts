import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RUN_FILES } from '@agent-fabric/core/agent';
import { test } from 'vitest';
import { BRIEF_FILE } from '../src/lib/agents/deep/runFiles';

const ROOT = path.resolve(__dirname, '..');

test('af-verify.json has no alignment.noPlace entries', () => {
  const verify = JSON.parse(fs.readFileSync(path.join(ROOT, 'af-verify.json'), 'utf8'));
  const noPlace = verify.alignment?.noPlace ?? {};
  assert.deepEqual(Object.keys(noPlace), []);
});

test('ui-toast uses @agent-fabric/core/ui instead of sonner', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.sonner, undefined);

  const layout = fs.readFileSync(path.join(ROOT, 'src/app/layout.tsx'), 'utf8');
  assert.equal(layout.includes('sonner'), false);
});

test('RschSettings does not fetch /api/auth/session directly', () => {
  const settings = fs.readFileSync(
    path.join(ROOT, 'src/components/Settings/RschSettings.tsx'),
    'utf8',
  );
  assert.equal(settings.includes('/api/auth/session'), false);
});

test('chat-messages route has no custom safeValidateBody wrapper', () => {
  const route = fs.readFileSync(
    path.join(ROOT, 'src/app/api/chat-messages/route.ts'),
    'utf8',
  );
  assert.equal(route.includes('safeValidateBody'), false);
});

test('runFiles BRIEF_FILE comes from core RUN_FILES', () => {
  assert.equal(BRIEF_FILE, RUN_FILES[0]);
  const runFilesSrc = fs.readFileSync(
    path.join(ROOT, 'src/lib/agents/deep/runFiles.ts'),
    'utf8',
  );
  assert.equal(runFilesSrc.includes('RUN_FILES'), true);
});

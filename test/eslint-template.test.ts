import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

test('ESLint config matches the standard template from @agent-fabric/verify', () => {
  const expected = readFileSync(
    'node_modules/@agent-fabric/verify/dist/standard/eslint.config.mjs',
    'utf8',
  );
  assert.equal(readFileSync('eslint.config.mjs', 'utf8').trim(), expected.trim());
});

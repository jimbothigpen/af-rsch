import { test } from 'vitest';
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';
import typescript from 'eslint-config-next/typescript';

// The repo config plus the preset core's template adds.
// eslint.config.mjs takes the preset itself once the whole tree passes.
const report = new ESLint({ overrideConfig: typescript }).lintFiles(['src/']);

async function reportsOf(rule: string): Promise<string[]> {
  return (await report).flatMap((file) =>
    file.messages
      .filter((message) => message.ruleId === rule)
      .map((message) => `${file.filePath}:${message.line}`),
  );
}

for (const rule of [
  'prefer-const',
  '@typescript-eslint/no-unused-vars',
  '@typescript-eslint/no-unused-expressions',
]) {
  test(`src/ passes ${rule}`, async () => {
    assert.deepEqual(await reportsOf(rule), []);
  });
}

test('src/ gains no explicit any', async () => {
  const found = await reportsOf('@typescript-eslint/no-explicit-any');
  assert.ok(found.length <= 338, `${found.length} reports, at most 338 allowed`);
});

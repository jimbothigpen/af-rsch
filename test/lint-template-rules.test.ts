import { test } from 'vitest';
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';

// The repo's own eslint.config.mjs, with no override: what `npm run lint` applies.
const eslint = new ESLint();

test('eslint.config.mjs applies the template TypeScript rules', async () => {
  const config = await eslint.calculateConfigForFile('test/lint-template-rules.test.ts');
  assert.equal(config.rules?.['@typescript-eslint/no-explicit-any']?.[0], 2);
});

test('src/ and test/ lint with no errors and no warnings', { timeout: 120_000 }, async () => {
  const reports = (await eslint.lintFiles(['src/', 'test/'])).flatMap((file) =>
    file.messages.map((message) => `${file.filePath}:${message.line} ${message.ruleId}`),
  );
  assert.deepEqual(reports, []);
});

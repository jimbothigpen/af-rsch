import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

 test('ESLint config matches the af-core v0.4.9 standard template', () => {
  const expected = `import coreWebVitals from 'eslint-config-next/core-web-vitals';
import typescript from 'eslint-config-next/typescript';

const config = [
...coreWebVitals,
...typescript,
{ ignores: ['.next/', 'node_modules/', 'public/', 'next-env.d.ts'] },
];

export default config;`;
  assert.equal(readFileSync('eslint.config.mjs', 'utf8').trim(), expected);
});

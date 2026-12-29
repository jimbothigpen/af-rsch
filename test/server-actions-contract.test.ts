import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

const srcRoot = fileURLToPath(new URL('../src', import.meta.url));

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

test('src exposes no "use server" actions', () => {
  const offenders = walk(srcRoot)
    .filter((file) => /\.(?:ts|tsx|js|mjs)$/.test(file))
    .filter((file) => /^\s*['"]use server['"];?/m.test(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, []);
});

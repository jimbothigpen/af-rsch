import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';

// noUncheckedIndexedAccess is the strict rule core's template has.
test('tsconfig.json turns noUncheckedIndexedAccess on and the tree passes it', () => {
  const root = process.cwd();
  const { config } = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root, {
    noEmit: true,
    incremental: false,
  });
  assert.equal(parsed.options.noUncheckedIndexedAccess, true);
  const program = ts.createProgram(parsed.fileNames, parsed.options);

  const reports = ts.getPreEmitDiagnostics(program).flatMap(({ file, start }) => {
    if (!file) return [];
    const name = path.relative(root, file.fileName);
    const { line } = file.getLineAndCharacterOfPosition(start ?? 0);
    return [`${name}:${line + 1}`];
  });

  assert.deepEqual(reports, []);
});

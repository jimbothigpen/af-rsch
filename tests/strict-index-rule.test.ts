import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';

// The repo config plus the strict rule core's template has.
// tsconfig.json takes the rule itself once the whole tree passes.
test('src/lib, src/app and src/components pass noUncheckedIndexedAccess', () => {
  const root = process.cwd();
  const { config } = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root, {
    noEmit: true,
    incremental: false,
    noUncheckedIndexedAccess: true,
  });
  const program = ts.createProgram(parsed.fileNames, parsed.options);

  const reports = ts.getPreEmitDiagnostics(program).flatMap(({ file, start }) => {
    if (!file) return [];
    const name = path.relative(root, file.fileName);
    if (!/^src\/(lib|app|components)\//.test(name)) return [];
    const { line } = file.getLineAndCharacterOfPosition(start ?? 0);
    return [`${name}:${line + 1}`];
  });

  assert.deepEqual(reports, []);
});

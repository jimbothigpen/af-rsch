import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const CONSOLE_METHODS = new Set([
  'log',
  'warn',
  'error',
  'info',
  'debug',
  'trace',
  'dir',
  'table',
]);

function walkTsFiles(dir: string, repoRoot: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(fullPath, repoRoot, out);
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(path.relative(repoRoot, fullPath).replace(/\\/g, '/'));
    }
  }
  return out;
}

function isUseClientFile(sf: ts.SourceFile): boolean {
  const first = sf.statements[0];
  return (
    first !== undefined &&
    ts.isExpressionStatement(first) &&
    ts.isStringLiteral(first.expression) &&
    first.expression.text === 'use client'
  );
}

export function findServerConsoleCalls(sourceText: string, filePath: string): string[] {
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, kind);
  if (isUseClientFile(sf)) {
    return [];
  }

  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'console' &&
      CONSOLE_METHODS.has(node.name.text)
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push(`line ${line + 1}: console.${node.name.text}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

test('detector catches console calls in server files and skips use-client files', () => {
  const serverHits = findServerConsoleCalls(
    "export async function GET() { console.error('boom'); }",
    'src/app/api/example/route.ts',
  );
  assert.deepEqual(serverHits, ['line 1: console.error']);

  const clientHits = findServerConsoleCalls(
    "'use client';\nexport function Widget() { console.log('ok'); return null; }",
    'src/lib/hooks/example.tsx',
  );
  assert.deepEqual(clientHits, []);
});

test('all server files under src/ contain no console.* calls', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const srcDir = path.join(repoRoot, 'src');
  const allFiles = walkTsFiles(srcDir, repoRoot).sort();

  const violations: Record<string, string[]> = {};
  for (const relPath of allFiles) {
    if (relPath.startsWith('src/components/')) {
      continue;
    }
    const fullPath = path.join(repoRoot, relPath);
    const content = fs.readFileSync(fullPath, 'utf8');
    const hits = findServerConsoleCalls(content, fullPath);
    if (hits.length > 0) {
      violations[relPath] = hits;
    }
  }

  assert.deepEqual(
    violations,
    {},
    `Server files must not call console.*: ${JSON.stringify(violations, null, 2)}`,
  );
});

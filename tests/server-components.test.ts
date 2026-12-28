import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

function parse(file: string) {
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function isClient(source: ts.SourceFile) {
  return source.statements.some(
    (statement) => ts.isExpressionStatement(statement) &&
      ts.isStringLiteral(statement.expression) && statement.expression.text === 'use client',
  );
}

test('server components import only capitalized names from core UI', () => {
  for (const file of readdirSync('src/app', { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = parse(join('src/app', file));
    if (isClient(source)) continue;
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== '@agent-fabric/core/ui') continue;
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      assert.equal(clause.name, undefined, `${file}: no default core UI import`);
      if (!clause.namedBindings) continue;
      assert.ok(ts.isNamedImports(clause.namedBindings), `${file}: no namespace core UI import`);
      for (const name of clause.namedBindings.elements) {
        if (name.isTypeOnly) continue;
        assert.match((name.propertyName ?? name.name).text, /^[A-Z]/, `${file}: ${name.getText(source)}`);
      }
    }
  }
});

test('root layout delegates shell path and user labeling to one client component', () => {
  const shell = parse('src/components/RschShell.tsx');
  assert.ok(isClient(shell));
  const source = shell.text;
  assert.match(source, /<SuiteShell\b/);
  assert.match(source, /currentPath=\{usePathname\(\)\}/);
  assert.match(source, /userLabel\(/);
  const layout = readFileSync('src/app/layout.tsx', 'utf8');
  assert.match(layout, /<RschShell\b/);
  assert.doesNotMatch(layout, /\b(?:SuiteShell|userLabel|activeIdFor)\b/);
});

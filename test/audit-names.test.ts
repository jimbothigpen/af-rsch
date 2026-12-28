import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { auditContract, isAuditExcluded } from '@agent-fabric/core/contract';

const ACTION_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const VERB_SET = new Set<string>(auditContract.verbs);
const AUDIT_WRITERS = new Set(['logAuditEvent', 'writeAuditLog']);

export function validateAuditAction(
  action: string,
  resourceType?: string | null,
): string | null {
  if (action !== action.toLowerCase()) {
    return `"${action}" must be lower case`;
  }
  if (isAuditExcluded(action, resourceType)) {
    return `"${action}" is excluded by auditContract`;
  }
  if (action === auditContract.mcpToolAction) {
    return null;
  }
  if (action.startsWith('mcp.tool.')) {
    return `"${action}" must be "${auditContract.mcpToolAction}"`;
  }
  if (!ACTION_RE.test(action)) {
    return `"${action}" must have the form <thing>.<verb>`;
  }
  const verb = action.split('.').at(-1) ?? '';
  if (!VERB_SET.has(verb)) {
    return `"${action}" uses verb "${verb}", which is not in auditContract.verbs`;
  }
  return null;
}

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

function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function collectActionValues(
  expr: ts.Expression,
  constDecls: Map<string, ts.Expression>,
  seen = new Set<string>(),
): string[] | null {
  const node = unwrap(expr);

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text];
  }

  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'auditContract' &&
    node.name.text === 'mcpToolAction'
  ) {
    return [auditContract.mcpToolAction];
  }

  if (ts.isConditionalExpression(node)) {
    const t = collectActionValues(node.whenTrue, constDecls, seen);
    const f = collectActionValues(node.whenFalse, constDecls, seen);
    if (!t || !f) return null;
    return [...t, ...f];
  }

  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) return null;
    const init = constDecls.get(node.text);
    if (!init) return null;
    seen.add(node.text);
    return collectActionValues(init, constDecls, seen);
  }

  if (ts.isElementAccessExpression(node)) {
    const obj = unwrap(node.expression);
    if (ts.isIdentifier(obj) && !seen.has(obj.text)) {
      const init = constDecls.get(obj.text);
      if (init) {
        const unwrappedInit = unwrap(init);
        if (ts.isObjectLiteralExpression(unwrappedInit)) {
          seen.add(obj.text);
          const out: string[] = [];
          for (const prop of unwrappedInit.properties) {
            if (!ts.isPropertyAssignment(prop)) return null;
            const vals = collectActionValues(prop.initializer, constDecls, seen);
            if (!vals) return null;
            out.push(...vals);
          }
          return out;
        }
      }
    }
  }

  // Forwarded action from @agent-fabric/core or @agent-fabric/models callbacks (entry.action / row.action).
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    (node.expression.text === 'entry' || node.expression.text === 'row') &&
    node.name.text === 'action'
  ) {
    return [];
  }

  return null;
}

function getObjectProperty(
  obj: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === name
    ) {
      return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === name) {
      return prop.name;
    }
  }
  return undefined;
}

export function findAuditActionViolations(
  sourceText: string,
  filePath: string,
): string[] {
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, kind);

  const constDecls = new Map<string, ts.Expression>();
  const helperActionParamIndex = new Map<string, number>();

  function indexDecls(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      constDecls.set(node.name.text, node.initializer);
      const init = unwrap(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const idx = init.parameters.findIndex(
          (p) => ts.isIdentifier(p.name) && p.name.text === 'action',
        );
        if (idx >= 0) {
          helperActionParamIndex.set(node.name.text, idx);
        }
      }
      if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'auditFor') {
        helperActionParamIndex.set(node.name.text, 0);
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      const idx = node.parameters.findIndex(
        (p) => ts.isIdentifier(p.name) && p.name.text === 'action',
      );
      if (idx >= 0) {
        helperActionParamIndex.set(node.name.text, idx);
      }
    }
    ts.forEachChild(node, indexDecls);
  }
  indexDecls(sf);

  const violations: string[] = [];

  function checkActionExpr(expr: ts.Expression, line: number): void {
    const values = collectActionValues(expr, constDecls);
    if (!values) {
      violations.push(`line ${line}: audit action is not statically resolvable`);
      return;
    }
    for (const action of values) {
      const err = validateAuditAction(action);
      if (err) {
        violations.push(`line ${line}: ${err}`);
      }
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text;
      if (AUDIT_WRITERS.has(callee)) {
        const arg0 = node.arguments[0];
        if (arg0) {
          const obj = unwrap(arg0);
          if (ts.isObjectLiteralExpression(obj)) {
            const actionExpr = getObjectProperty(obj, 'action');
            if (actionExpr) {
              const unwrappedAction = unwrap(actionExpr);
              // Local helper forwarding `action` parameter is checked at helper call sites.
              if (!(ts.isIdentifier(unwrappedAction) && unwrappedAction.text === 'action')) {
                const { line } = sf.getLineAndCharacterOfPosition(actionExpr.getStart(sf));
                checkActionExpr(actionExpr, line + 1);
              }
            }
          }
        }
      } else if (helperActionParamIndex.has(callee)) {
        const idx = helperActionParamIndex.get(callee)!;
        const arg = node.arguments[idx];
        if (arg) {
          const { line } = sf.getLineAndCharacterOfPosition(arg.getStart(sf));
          checkActionExpr(arg, line + 1);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);

  return violations;
}

test('validateAuditAction rejects wrong verbs and malformed names', () => {
  assert.equal(validateAuditAction('rag_document.create'), null);
  assert.equal(validateAuditAction('mcp.tool.call'), null);
  assert.match(validateAuditAction('update') ?? '', /<thing>\.<verb>/);
  assert.match(validateAuditAction('rag_document.recrawl') ?? '', /not in auditContract\.verbs/);
  assert.match(validateAuditAction('mcp.tool.error') ?? '', /mcp\.tool\.call/);
  assert.match(validateAuditAction('Chat.Create') ?? '', /lower case/);
});

test('all audit actions in src/ use <thing>.<verb> with auditContract.verbs', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const srcDir = path.join(repoRoot, 'src');
  const files = walkTsFiles(srcDir, repoRoot).sort();

  const violations: Record<string, string[]> = {};
  for (const relPath of files) {
    if (relPath === 'src/lib/audit/logger.ts') continue;
    const fullPath = path.join(repoRoot, relPath);
    const content = fs.readFileSync(fullPath, 'utf8');
    const hits = findAuditActionViolations(content, fullPath);
    if (hits.length > 0) {
      violations[relPath] = hits;
    }
  }

  assert.deepEqual(
    violations,
    {},
    `All audit actions must satisfy @agent-fabric/core auditContract:\n${JSON.stringify(violations, null, 2)}`,
  );
});

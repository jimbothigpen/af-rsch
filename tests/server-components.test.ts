import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

function appFiles(dir = 'src/app'): string[] {
return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
const name = path.join(dir, entry.name);
return entry.isDirectory() ? appFiles(name) : /\.tsx?$/.test(name) ? [name] : [];
});
}

test('server components import only capitalized core UI names', () => {
for (const file of appFiles()) {
const text = readFileSync(file, 'utf8');
if (/^[\s]*(?:'use client'|"use client")/.test(text)) continue;
const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
for (const node of source.statements) {
if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== '@agent-fabric/core/ui') continue;
const bindings = node.importClause?.namedBindings;
if (bindings && ts.isNamedImports(bindings)) {
for (const name of bindings.elements) {
assert.match((name.propertyName ?? name.name).text, /^[A-Z]/, `${file}: client function imported by server component`);
}
}
}
}
});

test('settings page replaces dialog and uses capability-driven sections', async () => {
const { settingsSections } = await import('../src/components/Settings/SettingsPage');
const config = { fields: { preferences: [], personalization: [], search: [], scraping: [] }, values: {} };
const viewer = settingsSections(config, { authenticated: true, user: { role: 'viewer', id: 'viewer' } }, { localEnabled: true });
const admin = settingsSections(config, { authenticated: true, user: { role: 'admin', id: 'admin' } }, { localEnabled: true });
const ids = (sections: {id: string}[]) => sections.map(section => section.id);
assert.ok(ids(viewer).includes('auth'));
assert.ok(ids(viewer).includes('api-keys'));
assert.ok(ids(viewer).includes('mcp-servers'));
for (const id of ['providers', 'models', 'search', 'scraping', 'infrastructure', 'audit']) {
assert.ok(ids(admin).includes(id), `admin missing ${id}`);
assert.ok(!ids(viewer).includes(id), `viewer sees ${id}`);
}
assert.ok(!ids(settingsSections(config, {}, {})).includes('providers'));
assert.doesNotMatch(readFileSync('src/app/settings/page.tsx', 'utf8'), /SettingsDialogue/);
});

test('saved masked secret is not submitted or overwritten', async () => {
const { saveSettingsValue } = await import('../src/components/Settings/SettingsField');
const original = globalThis.fetch;
let calls = 0;
globalThis.fetch = (async () => { calls++; return new Response('{}'); }) as typeof fetch;
try {
await saveSettingsValue({ type: 'password', key: 'token', scope: 'server' } as any, 'search', '********');
assert.equal(calls, 0);
} finally { globalThis.fetch = original; }
});

test('canonical server-safe shell, metadata and service version', () => {
const layout = readFileSync('src/app/layout.tsx', 'utf8');
assert.match(layout, /ServiceDocument/);
assert.match(layout, /ServiceShell/);
assert.match(layout, /serviceMetadata/);
assert.doesNotMatch(layout, /resolveVersion|max-w-screen-lg|userLabel/);
assert.match(layout, /package\.json/);
});

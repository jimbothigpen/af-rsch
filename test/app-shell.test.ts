import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { serviceMetadata } from '@agent-fabric/core/icons';
import { ThemeProvider } from '@agent-fabric/core/ui';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function isClientFile(filePath: string): boolean {
  const source = ts.createSourceFile(
    filePath,
    fs.readFileSync(filePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  return source.statements.some(
    (s) =>
      ts.isExpressionStatement(s) &&
      ts.isStringLiteral(s.expression) &&
      s.expression.text === 'use client',
  );
}

test('server files in src/app and RschShell import only capitalized names from @agent-fabric/core/ui', () => {
  const files: string[] = [path.join(REPO_ROOT, 'src/components/RschShell.tsx')];
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, 'src/app'), {
    recursive: true,
    encoding: 'utf8',
  })) {
    if (/\.tsx?$/.test(entry)) {
      files.push(path.join(REPO_ROOT, 'src/app', entry));
    }
  }

  for (const file of files) {
    if (isClientFile(file)) continue;
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const stmt of source.statements) {
      if (
        !ts.isImportDeclaration(stmt) ||
        !ts.isStringLiteral(stmt.moduleSpecifier) ||
        stmt.moduleSpecifier.text !== '@agent-fabric/core/ui'
      ) {
        continue;
      }
      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) continue;
      assert.equal(clause.name, undefined, `${file}: no default core/ui import`);
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const imported = (el.propertyName ?? el.name).text;
          assert.match(imported, /^[A-Z]/, `${file}: non-component core/ui import "${imported}"`);
        }
      }
    }
  }
});

test('layout.tsx and RschShell.tsx use ServiceDocument, serviceMetadata, serviceViewport, and ServiceShell', () => {
  const layout = read('src/app/layout.tsx');
  assert.match(layout, /from '@agent-fabric\/core\/next\/document'/);
  assert.match(layout, /<ServiceDocument\b/);
  assert.match(layout, /serviceMetadata\(/);
  assert.match(layout, /serviceViewport\(/);
  assert.doesNotMatch(layout, /<html\b|<body\b|<ThemeProvider\b/);

  const shell = read('src/components/RschShell.tsx');
  assert.match(shell, /from '@agent-fabric\/core\/next'/);
  assert.match(shell, /<ServiceShell\b/);
  assert.doesNotMatch(shell, /<SuiteShell\b/);
});

test('layout.tsx loads Montserrat as --font-montserrat and passes it to ServiceDocument', () => {
  const layout = read('src/app/layout.tsx');
  assert.match(layout, /import\s*\{[^}]*\bMontserrat\b[^}]*\}\s*from 'next\/font\/google'/);
  const font = /const (\w+) = Montserrat\(\{[^}]*\bvariable:\s*'--font-montserrat'[^}]*\}\)/.exec(layout);
  assert.ok(font, 'Montserrat must be loaded with variable --font-montserrat');
  assert.match(layout, new RegExp(`<ServiceDocument\\s[^>]*fontClassName=\\{${font[1]}\\.variable\\}`));
});

test('globals.css and tailwind.config.mjs use core styles and serviceTailwindConfig', () => {
  const cssLines = read('src/app/globals.css')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of cssLines) {
    assert.ok(
      line === "@import '@agent-fabric/core/styles.css';" || /^@tailwind\s+(base|components|utilities);$/.test(line),
      `Unexpected line in globals.css: ${line}`,
    );
  }

  const tw = read('tailwind.config.mjs');
  assert.match(tw, /serviceTailwindConfig/);
  assert.match(tw, /from '@agent-fabric\/core\/tailwind'/);
});

test('RschShell renders the version from package.json', async () => {
  const pkg = JSON.parse(read('package.json')) as { version: string };
  const { default: RschShell } = await import('../src/components/RschShell');
  const html = renderToStaticMarkup(
    React.createElement(
      ThemeProvider,
      { defaultMode: 'system', darkMode: 'data-attribute' } as React.ComponentProps<typeof ThemeProvider>,
      React.createElement(
        RschShell as unknown as React.ComponentType<Record<string, unknown>>,
        {
          service: { slug: 'af-rsch', name: 'af-rsch', version: pkg.version },
          nav: [{ id: 'home', label: 'Home', href: '/', icon: 'home' }],
          session: null,
        },
        React.createElement('div', null, 'content'),
      ),
    ),
  );
  assert.match(html, new RegExp(`v${pkg.version.replaceAll('.', '\\.')}`));
});

test('page metadata links its icon and npm run icons generates icon assets', () => {
  const pkg = JSON.parse(read('package.json')) as { scripts?: Record<string, string> };
  assert.equal(pkg.scripts?.icons, 'node scripts/generate-icons.mjs');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'scripts/generate-icons.mjs')));

  execFileSync('npm', ['run', 'icons'], { cwd: REPO_ROOT, stdio: 'pipe' });

  const meta = serviceMetadata('af-rsch', {
    title: 'af-rsch - Agent Fabric Research',
    description: 'af-rsch is an AI-powered research and answering engine.',
  });
  const iconUrls = meta.icons.icon.map((i) => i.url);
  assert.ok(iconUrls.includes('/icon.svg'));
  assert.ok(iconUrls.includes('/icons/icon-192.png'));

  for (const rel of ['public/icon.svg', 'public/icons/icon-192.png', 'public/icons/icon-512.png']) {
    const full = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(full), `missing generated icon: ${rel}`);
    assert.ok(fs.statSync(full).size > 0, `empty generated icon: ${rel}`);
  }
});

test('repo setup files match the template layout', () => {
  for (const rel of [
    'docs/CHARTER.md',
    'postcss.config.mjs',
    'tailwind.config.mjs',
    'drizzle.config.mjs',
    'vitest.config.mjs',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `missing ${rel}`);
  }

  for (const rel of [
    '.prettierrc.js',
    '.prettierignore',
    'postcss.config.js',
    'tailwind.config.ts',
    'drizzle.config.ts',
    'vitest.config.ts',
    '.assets',
    '.claude-plugin',
  ]) {
    assert.ok(!fs.existsSync(path.join(REPO_ROOT, rel)), `unexpected ${rel}`);
  }

  const pkg = JSON.parse(read('package.json')) as {
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.['format:write'], undefined);
  assert.equal(pkg.devDependencies?.prettier, undefined);

  for (const df of ['Dockerfile', 'Dockerfile.full', 'Dockerfile.slim']) {
    const text = read(df);
    assert.match(text, /postcss\.config\.mjs\s+drizzle\.config\.mjs\s+tailwind\.config\.mjs/);
  }
});

test('next, eslint and zod use the core template versions', () => {
  const shared = JSON.parse(
    read('node_modules/@agent-fabric/verify/dist/standard/shared-versions.json'),
  ) as {
    packages: Record<string, string>;
    optionalPackages: Record<string, string>;
  };
  const pkg = JSON.parse(read('package.json')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(pkg.dependencies?.next, shared.packages.next);
  assert.equal(pkg.devDependencies?.eslint, shared.packages.eslint);
  assert.equal(pkg.dependencies?.zod, shared.optionalPackages.zod);
});

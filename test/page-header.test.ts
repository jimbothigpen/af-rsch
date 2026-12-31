import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { PAGE_GATE, passThroughGate } from './passThroughGate';

const require = createRequire(import.meta.url);
const REPO_ROOT = process.cwd();

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function loadPage(relPath: string): React.ComponentType {
  const source = readFileSync(join(REPO_ROOT, relPath), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const compiled = { exports: {} as { default: React.ComponentType } };
  const stubs: Record<string, unknown> = {
    [PAGE_GATE]: passThroughGate,
    'next/navigation': {
      __esModule: true,
      useRouter: () => ({ push: () => {}, replace: () => {} }),
      useSearchParams: () => new URLSearchParams(),
    },
    'next/link': {
      __esModule: true,
      default: ({ href, children, ...props }: { href: string; children?: React.ReactNode }) =>
        React.createElement('a', { href, ...props }, children),
    },
    '@/components/DeleteChat': {
      __esModule: true,
      default: () => null,
    },
    '@/lib/utils': {
      __esModule: true,
      cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
      formatTimeDifference: () => 'just now',
    },
  };
  new Function('require', 'module', 'exports', code)(
    (name: string) => (name in stubs ? stubs[name] : require(name)),
    compiled,
    compiled.exports,
  );
  return compiled.exports.default;
}

test('src/components/PageHeader.tsx is deleted and nothing imports it', () => {
  assert.equal(
    existsSync(join(REPO_ROOT, 'src/components/PageHeader.tsx')),
    false,
    'src/components/PageHeader.tsx should be deleted',
  );
  for (const dir of ['src', 'test']) {
    for (const file of walkFiles(join(REPO_ROOT, dir))) {
      if (file.endsWith('test/page-header.test.ts')) continue;
      const content = readFileSync(file, 'utf8');
      assert.doesNotMatch(
        content,
        /@\/components\/PageHeader|components\/PageHeader\.tsx/,
        `${file} must not reference deleted PageHeader`,
      );
    }
  }
});

const PAGES = [
  {
    file: 'src/app/research/ResearchClient.tsx',
    title: 'Research Knowledge Base',
    description: 'Archive reports, crawl URLs with freshness schedules, upload docs, and search them directly from af-rsch or MCP agents.',
    actionText: 'New Collection',
  },
  {
    file: 'src/app/search/SearchClient.tsx',
    title: 'Web Search',
    description: 'Direct ranked search results without full AI synthesis, plus an optional brief overview of returned links.',
  },
  {
    file: 'src/app/library/LibraryClient.tsx',
    title: 'Library',
    description: 'Past chats, sources, and uploads.',
    actionText: '0 chats',
  },
];

for (const page of PAGES) {
  test(`${page.file} renders its title, description, and actions in core PageHeader`, async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost',
    });
    const globals: Record<string, unknown> = {
      window: dom.window,
      document: dom.window.document,
      Node: dom.window.Node,
      HTMLElement: dom.window.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const saved = new Map(
      Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
    );
    for (const [k, v] of Object.entries(globals)) {
      Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
    }
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ collections: [], chats: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    try {
      const Page = loadPage(page.file);
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(React.createElement(Page));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const header = dom.window.document.querySelector('header[data-component="page-header"]');
      assert.ok(header, `${page.file} should render core PageHeader (data-component="page-header")`);
      assert.equal(header.querySelector('h1')?.textContent, page.title);
      assert.equal(header.querySelector('p')?.textContent, page.description);
      if (page.actionText) {
        assert.ok(
          header.textContent?.includes(page.actionText),
          `${page.file} header should include action "${page.actionText}"`,
        );
      }
      await act(async () => {
        root.unmount();
      });
    } finally {
      globalThis.fetch = originalFetch;
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    }
  });
}

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { PAGE_GATE, passThroughGate } from './passThroughGate';

const require = createRequire(import.meta.url);
const REPO_ROOT = process.cwd();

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
    '@agent-fabric/core/ui': {
      ...require('@agent-fabric/core/ui'),
      toast: { success: () => {}, error: () => {} },
    },
  };
  new Function('require', 'module', 'exports', code)(
    (name: string) => (name in stubs ? stubs[name] : require(name)),
    compiled,
    compiled.exports,
  );
  return compiled.exports.default;
}

async function withDom(
  url: string,
  fetchImpl: typeof globalThis.fetch,
  fn: (dom: JSDOM, createRoot: typeof import('react-dom/client').createRoot) => Promise<void>,
) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(
    Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;

  try {
    const { createRoot } = await import('react-dom/client');
    await fn(dom, createRoot);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    dom.window.close();
  }
}

async function setSearchInput(dom: JSDOM, value: string) {
  const input = dom.window.document.querySelector(
    'div[data-component="search-field"] input[type="search"]',
  ) as HTMLInputElement | null;
  assert.ok(input, 'SearchField input[type="search"] should be rendered');
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    input.focus();
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 380));
  });
}

test('library and research pages use core SearchField without custom search inputs', () => {
  for (const file of ['src/app/library/LibraryClient.tsx', 'src/app/research/ResearchClient.tsx']) {
    const source = readFileSync(join(REPO_ROOT, file), 'utf8');
    assert.match(source, /SearchField/, `${file} should use core SearchField`);
  }
  const researchSource = readFileSync(join(REPO_ROOT, 'src/app/research/ResearchClient.tsx'), 'utf8');
  assert.doesNotMatch(
    researchSource,
    /setSearchQuery|onKeyDown=\{.*handleSearch/,
    'src/app/research/ResearchClient.tsx should not keep the old custom search input',
  );
});

test('library page: SearchField sets q in address, reload keeps it, empty search shows all', async () => {
  const chats = [
    {
      id: 'chat-1',
      title: 'Quantum Computing Notes',
      createdAt: new Date().toISOString(),
      sources: ['web'],
      files: [],
    },
    {
      id: 'chat-2',
      title: 'Sourdough Bread Recipe',
      createdAt: new Date().toISOString(),
      sources: [],
      files: [],
    },
  ];
  const mockFetch: typeof globalThis.fetch = async () =>
    new Response(JSON.stringify({ chats }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  let reloadedUrl = '';
  await withDom('http://localhost/library', mockFetch, async (dom, createRoot) => {
    const Page = loadPage('src/app/library/LibraryClient.tsx');
    const root = createRoot(dom.window.document.getElementById('root')!);
    await act(async () => {
      root.render(React.createElement(Page));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    assert.ok(dom.window.document.body.textContent?.includes('Quantum Computing Notes'));
    assert.ok(dom.window.document.body.textContent?.includes('Sourdough Bread Recipe'));

    await setSearchInput(dom, 'quantum');
    reloadedUrl = dom.window.location.href;
    assert.equal(new URL(reloadedUrl).searchParams.get('q'), 'quantum');
    assert.ok(dom.window.document.body.textContent?.includes('Quantum Computing Notes'));
    assert.ok(!dom.window.document.body.textContent?.includes('Sourdough Bread Recipe'));

    await act(async () => {
      root.unmount();
    });
  });

  // Reload at the URL with ?q=quantum
  await withDom(reloadedUrl, mockFetch, async (dom, createRoot) => {
    const Page = loadPage('src/app/library/LibraryClient.tsx');
    const root = createRoot(dom.window.document.getElementById('root')!);
    await act(async () => {
      root.render(React.createElement(Page));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 380));
    });

    const input = dom.window.document.querySelector(
      'div[data-component="search-field"] input[type="search"]',
    ) as HTMLInputElement | null;
    assert.equal(input?.value, 'quantum');
    assert.equal(new URL(dom.window.location.href).searchParams.get('q'), 'quantum');
    assert.ok(dom.window.document.body.textContent?.includes('Quantum Computing Notes'));
    assert.ok(!dom.window.document.body.textContent?.includes('Sourdough Bread Recipe'));

    // Empty search via Clear button shows all
    const clearBtn = dom.window.document.querySelector(
      'div[data-component="search-field"] button',
    ) as HTMLButtonElement | null;
    assert.ok(clearBtn, 'SearchField Clear button should be rendered');
    await act(async () => {
      clearBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 380));
    });

    assert.equal(new URL(dom.window.location.href).searchParams.get('q'), null);
    assert.ok(dom.window.document.body.textContent?.includes('Quantum Computing Notes'));
    assert.ok(dom.window.document.body.textContent?.includes('Sourdough Bread Recipe'));

    await act(async () => {
      root.unmount();
    });
  });
});

test('research page: SearchField sets q in address, reload keeps it, empty search shows all', async () => {
  const collections = [
    {
      id: 'col-1',
      slug: 'default',
      name: 'Default',
      description: '',
      visibility: 'private',
      allowedGroups: [],
      updatedAt: new Date().toISOString(),
    },
  ];
  const documents = [
    {
      id: 'doc-1',
      collectionId: 'col-1',
      kind: 'note',
      title: 'All Docs Alpha',
      sourceUrl: null,
      summary: 'First document',
      tags: [],
      citations: [],
      chunkCount: 1,
      refreshIntervalHours: null,
      lastCrawledAt: null,
      nextCrawlAt: null,
      crawlStatus: 'idle',
      crawlError: null,
      updatedAt: new Date().toISOString(),
    },
  ];
  const searchQueries: string[] = [];
  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith('/api/collections')) {
      return new Response(JSON.stringify({ collections }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.startsWith('/api/documents')) {
      return new Response(JSON.stringify({ documents }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.startsWith('/api/document-searches')) {
      const body = JSON.parse(String(init?.body || '{}'));
      searchQueries.push(body.query);
      return new Response(
        JSON.stringify({
          hits: [
            {
              documentId: 'doc-1',
              collectionName: 'Default',
              title: 'Quantum Hit',
              headingPath: '',
              sourceUrl: null,
              content: 'Matched quantum passage',
              score: 0.95,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  let reloadedUrl = '';
  await withDom('http://localhost/research', mockFetch, async (dom, createRoot) => {
    const Page = loadPage('src/app/research/ResearchClient.tsx');
    const root = createRoot(dom.window.document.getElementById('root')!);
    await act(async () => {
      root.render(React.createElement(Page));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    await setSearchInput(dom, 'quantum');
    reloadedUrl = dom.window.location.href;
    assert.equal(new URL(reloadedUrl).searchParams.get('q'), 'quantum');
    assert.deepEqual(searchQueries, ['quantum']);
    assert.ok(dom.window.document.body.textContent?.includes('Search Results (1)'));
    assert.ok(dom.window.document.body.textContent?.includes('Quantum Hit'));

    await act(async () => {
      root.unmount();
    });
  });

  // Reload at the URL with ?q=quantum
  searchQueries.length = 0;
  await withDom(reloadedUrl, mockFetch, async (dom, createRoot) => {
    const Page = loadPage('src/app/research/ResearchClient.tsx');
    const root = createRoot(dom.window.document.getElementById('root')!);
    await act(async () => {
      root.render(React.createElement(Page));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 380));
    });

    const input = dom.window.document.querySelector(
      'div[data-component="search-field"] input[type="search"]',
    ) as HTMLInputElement | null;
    assert.equal(input?.value, 'quantum');
    assert.equal(new URL(dom.window.location.href).searchParams.get('q'), 'quantum');
    assert.deepEqual(searchQueries, ['quantum']);
    assert.ok(dom.window.document.body.textContent?.includes('Quantum Hit'));

    // Empty search via Clear button clears hits and shows all documents
    const clearBtn = dom.window.document.querySelector(
      'div[data-component="search-field"] button',
    ) as HTMLButtonElement | null;
    assert.ok(clearBtn, 'SearchField Clear button should be rendered');
    await act(async () => {
      clearBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 380));
    });

    assert.equal(new URL(dom.window.location.href).searchParams.get('q'), null);
    assert.ok(!dom.window.document.body.textContent?.includes('Search Results'));
    assert.ok(dom.window.document.body.textContent?.includes('All Docs Alpha'));

    await act(async () => {
      root.unmount();
    });
  });
});

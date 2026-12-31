import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { PAGE_GATE, passThroughGate } from './passThroughGate';

const REPO_ROOT = process.cwd();
const require = createRequire(import.meta.url);

function loadSearchPage(initialQuery = ''): React.ComponentType {
  const source = readFileSync(join(REPO_ROOT, 'src/app/search/SearchClient.tsx'), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as { default: React.ComponentType } };
  const localRequire = (specifier: string) => {
    if (specifier === PAGE_GATE) return passThroughGate;
    if (specifier === 'next/navigation') {
      return {
        useRouter: () => ({ replace() {} }),
        useSearchParams: () => new URLSearchParams(initialQuery ? `q=${encodeURIComponent(initialQuery)}` : ''),
      };
    }
    if (specifier === 'next/link') {
      return {
        __esModule: true,
        default: ({ href, children, ...rest }: React.ComponentProps<'a'>) =>
          React.createElement('a', { href, ...rest }, children),
      };
    }
    if (specifier === '@/lib/utils') {
      return require(join(REPO_ROOT, 'src/lib/utils.ts'));
    }
    if (specifier.startsWith('@/')) {
      return require(join(REPO_ROOT, 'src', specifier.slice(2)));
    }
    return require(specifier);
  };
  new Function('require', 'module', 'exports', transpiled)(
    localRequire,
    mod,
    mod.exports,
  );
  return mod.exports.default;
}

async function withDom(
  url: string,
  fetchImpl: typeof globalThis.fetch,
  fn: (
    dom: JSDOM,
    createRoot: (container: Element) => {
      render: (el: React.ReactNode) => void;
      unmount: () => void;
    },
  ) => Promise<void>,
) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url,
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLDialogElement: dom.window.HTMLDialogElement,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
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

async function setNativeValue(
  dom: JSDOM,
  el: HTMLInputElement | HTMLSelectElement,
  value: string,
  eventName: 'input' | 'change' = 'input',
) {
  const proto =
    el instanceof dom.window.HTMLSelectElement
      ? dom.window.HTMLSelectElement.prototype
      : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    el.focus();
    setter.call(el, value);
    el.dispatchEvent(new dom.window.Event(eventName, { bubbles: true }));
  });
}

const sampleResponse = (query: string, results = [
  {
    rank: 1,
    title: 'Oceanography Overview',
    url: 'https://example.com/ocean',
    domain: 'example.com',
    snippet: 'Study of the ocean.',
    summary: 'Comprehensive overview of oceanography.',
    engines: ['duckduckgo'],
  },
]) => ({
  query,
  overview: results.length > 0 ? `Summary for ${query}` : null,
  results,
  suggestions: results.length > 0 ? [`${query} depths`] : [],
  page: 1,
  totalReturned: results.length,
  durationMs: 120,
  reranked: true,
  summarized: true,
});

test('search page shows loading, empty, and error states', async () => {
  // Loading
  const LoadingPage = loadSearchPage('ocean');
  await withDom(
    'http://localhost/search?q=ocean',
    () => new Promise(() => {}),
    async (dom, createRoot) => {
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(React.createElement(LoadingPage));
      });
      const loading = dom.window.document.querySelector('[data-component="request-state"][data-state="loading"]');
      assert.ok(loading, 'loading RequestState should render');
      assert.match(loading.textContent || '', /Searching/);
      await act(async () => root.unmount());
    },
  );

  // Empty
  const EmptyPage = loadSearchPage('unknown-topic');
  await withDom(
    'http://localhost/search?q=unknown-topic',
    async () => Response.json(sampleResponse('unknown-topic', [])),
    async (dom, createRoot) => {
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(React.createElement(EmptyPage));
      });
      const empty = dom.window.document.querySelector('[data-component="empty-state"]');
      assert.ok(empty, 'EmptyState should render');
      assert.match(empty.textContent || '', /No search results matched/);
      await act(async () => root.unmount());
    },
  );

  // Error
  const ErrorPage = loadSearchPage('ocean');
  await withDom(
    'http://localhost/search?q=ocean',
    async () => Response.json({ error: 'Search backend down' }, { status: 500 }),
    async (dom, createRoot) => {
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(React.createElement(ErrorPage));
      });
      const errorEl = dom.window.document.querySelector('[data-component="request-state"][data-state="error"]');
      assert.ok(errorEl, 'error RequestState should render');
      assert.match(errorEl.textContent || '', /Search backend down/);
      await act(async () => root.unmount());
    },
  );
});

test('search page submits query and refreshes when filters change', async () => {
  const SearchPage = loadSearchPage();
  const requests: Array<{ url: string; body: { query?: string; categories?: string[]; timeRange?: string; limit?: number } }> = [];

  await withDom(
    'http://localhost/search',
    async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      requests.push({ url: String(input), body });
      return Response.json(sampleResponse(body.query || ''));
    },
    async (dom, createRoot) => {
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(React.createElement(SearchPage));
      });

      const doc = dom.window.document;
      const input = doc.querySelector('input') as HTMLInputElement;
      assert.ok(input, 'search input exists');
      await setNativeValue(dom, input, 'deep sea');

      const form = doc.querySelector('form')!;
      await act(async () => {
        form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });

      assert.equal(requests.length, 1);
      assert.ok(requests[0]);
      assert.equal(requests[0].url, '/api/web-searches');
      assert.equal(requests[0].body.query, 'deep sea');
      assert.match(doc.body.textContent || '', /Oceanography Overview/);

      // Change category filter
      const scienceBtn = [...doc.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Science',
      );
      assert.ok(scienceBtn, 'Science category button exists');
      await act(async () => {
        scienceBtn.click();
      });
      assert.equal(requests.length, 2);
      assert.ok(requests[1]);
      assert.deepEqual(requests[1].body.categories, ['science']);

      // Change time range select
      const selects = [...doc.querySelectorAll('select')] as HTMLSelectElement[];
      assert.ok(selects.length >= 2, 'time range and limit selects exist');
      assert.ok(selects[0] && selects[1]);
      await setNativeValue(dom, selects[0], 'week', 'change');
      assert.equal(requests.length, 3);
      assert.ok(requests[2]);
      assert.equal(requests[2].body.timeRange, 'week');

      // Change results limit select
      await setNativeValue(dom, selects[1], '20', 'change');
      assert.equal(requests.length, 4);
      assert.ok(requests[3]);
      assert.equal(requests[3].body.limit, 20);

      await act(async () => root.unmount());
    },
  );
});

test('target files use @agent-fabric/core/ui instead of raw button/input/select elements', () => {
  const files = [
    'src/app/search/SearchClient.tsx',
    'src/components/SearchImages.tsx',
    'src/components/SearchVideos.tsx',
    'src/components/MessageSources.tsx',
    'src/components/Navbar.tsx',
    'src/components/DeleteChat.tsx',
    'src/components/AssistantSteps.tsx',
  ];

  for (const rel of files) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.match(src, /from ['"]@agent-fabric\/core\/ui['"]/, `${rel} imports from @agent-fabric/core/ui`);
    assert.doesNotMatch(src, /<button[\s>]/, `${rel} has no raw <button>`);
    assert.doesNotMatch(src, /<input[\s>]/, `${rel} has no raw <input>`);
    assert.doesNotMatch(src, /<select[\s>]/, `${rel} has no raw <select>`);
  }
});

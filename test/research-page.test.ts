import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
// Native require cannot load this app's TypeScript sources; tsx's can.
import { require as tsxRequire } from 'tsx/cjs/api';
import { PAGE_GATE, passThroughGate } from './passThroughGate';

const REPO_ROOT = process.cwd();
const require = createRequire(import.meta.url);

function loadComponent<Props = Record<string, never>>(relPath: string): React.ComponentType<Props> {
  const source = readFileSync(join(REPO_ROOT, relPath), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as { default: React.ComponentType<Props> } };
  const localRequire = (specifier: string) => {
    if (specifier === PAGE_GATE) return passThroughGate;
    if (specifier === '@/lib/utils') {
      return tsxRequire(join(REPO_ROOT, 'src/lib/utils.ts'), import.meta.url);
    }
    if (specifier.startsWith('@/')) {
      return tsxRequire(join(REPO_ROOT, 'src', specifier.slice(2)), import.meta.url);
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

test('research page shows loading, empty, and error states', async () => {
  const ResearchPage = loadComponent('src/app/research/ResearchClient.tsx');

  // Loading
  await withDom(
    'http://localhost/research',
    () => new Promise(() => {}),
    async (dom, createRoot) => {
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(React.createElement(ResearchPage));
      });
      const loading = dom.window.document.querySelector(
        '[data-component="request-state"][data-state="loading"]',
      );
      assert.ok(loading, 'shows core RequestState loading');
      await act(async () => root.unmount());
    },
  );

  // Empty
  await withDom(
    'http://localhost/research',
    async (input) => {
      const url = String(input);
      if (url === '/api/rag/collections') return Response.json({ collections: [] });
      if (url.startsWith('/api/rag/documents')) return Response.json({ documents: [] });
      return Response.json({});
    },
    async (dom, createRoot) => {
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(React.createElement(ResearchPage));
      });
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      const empty = dom.window.document.querySelector('[data-component="empty-state"]');
      assert.ok(empty, 'shows core EmptyState when no documents');
      await act(async () => root.unmount());
    },
  );

  // Error
  await withDom(
    'http://localhost/research',
    async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 }),
    async (dom, createRoot) => {
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(React.createElement(ResearchPage));
      });
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      const error = dom.window.document.querySelector(
        '[data-component="request-state"][data-state="error"]',
      );
      assert.ok(error, 'shows core RequestState error');
      await act(async () => root.unmount());
    },
  );
});

test('research page: make a collection, add a page by address, search it, and view in core Dialog', async () => {
  const ResearchPage = loadComponent('src/app/research/ResearchClient.tsx');
  const collections: { id: string; slug: string; name: string; description: string; visibility: string; allowedGroups: string[]; documentCount: number; updatedAt: string }[] = [];
  const documents: { id: string; collectionId: string; kind: string; title: string; sourceUrl: string; summary: string; tags: string[]; citations: never[]; chunkCount: number; refreshIntervalHours: null; lastCrawledAt: string; nextCrawlAt: null; crawlStatus: string; crawlError: null; updatedAt: string }[] = [];
  const requests: { url: string; method: string; body?: { name?: string; description?: string; visibility?: string; allowedGroups?: string[]; collectionId?: string; kind?: string; url?: string; query?: string } }[] = [];

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });

    if (url === '/api/rag/collections' && method === 'GET') {
      return Response.json({ collections });
    }
    if (url === '/api/rag/collections' && method === 'POST') {
      const col = {
        id: 'col-new',
        slug: 'ai-notes',
        name: body.name,
        description: body.description || '',
        visibility: body.visibility || 'private',
        allowedGroups: body.allowedGroups || [],
        documentCount: 0,
        updatedAt: new Date().toISOString(),
      };
      collections.push(col);
      return Response.json({ collection: col });
    }
    if (url.startsWith('/api/rag/documents') && method === 'GET') {
      if (url === '/api/rag/documents/doc-1') {
        return Response.json({ document: { ...documents[0], markdown: '# Example Guide\nHello world.' } });
      }
      return Response.json({ documents });
    }
    if (url === '/api/rag/documents' && method === 'POST') {
      const doc = {
        id: 'doc-1',
        collectionId: body.collectionId || 'col-new',
        kind: body.kind,
        title: 'Example Guide',
        sourceUrl: body.url,
        summary: 'Indexed guide summary',
        tags: [],
        citations: [],
        chunkCount: 4,
        refreshIntervalHours: null,
        lastCrawledAt: new Date().toISOString(),
        nextCrawlAt: null,
        crawlStatus: 'ready',
        crawlError: null,
        updatedAt: new Date().toISOString(),
      };
      documents.push(doc);
      return Response.json({ document: doc });
    }
    if (url === '/api/rag/search' && method === 'POST') {
      return Response.json({
        hits: [
          {
            documentId: 'doc-1',
            collectionName: 'AI Notes',
            title: 'Example Guide',
            headingPath: 'Overview',
            sourceUrl: 'https://example.com/guide',
            content: 'Matched passage from Example Guide',
            score: 0.92,
          },
        ],
      });
    }
    return Response.json({});
  };

  await withDom('http://localhost/research', mockFetch, async (dom, createRoot) => {
    const root = createRoot(dom.window.document.getElementById('root')!);
    await act(async () => {
      root.render(React.createElement(ResearchPage));
    });
    await act(async () => new Promise((r) => setTimeout(r, 20)));

    const doc = dom.window.document;
    const findButton = (label: RegExp) =>
      [...doc.querySelectorAll<HTMLButtonElement>('button[data-component="button"]')].find((b) =>
        label.test(b.textContent || ''),
      );

    // 1. Make a collection
    const newColBtn = findButton(/New Collection/);
    assert.ok(newColBtn, 'New Collection uses core Button');
    await act(async () => {
      newColBtn.click();
    });

    const colNameInput = doc.querySelector<HTMLInputElement>(
      'input[data-component="input"][placeholder="Collection name"]',
    );
    assert.ok(colNameInput, 'Collection name uses core Input');
    await setNativeValue(dom, colNameInput, 'AI Notes');

    const visSelect = doc.querySelector<HTMLSelectElement>('select[data-component="select"]');
    assert.ok(visSelect, 'Collection visibility uses core Select');
    await setNativeValue(dom, visSelect, 'shared', 'change');

    const createBtn = findButton(/^Create$/);
    assert.ok(createBtn, 'Create uses core Button');
    await act(async () => {
      createBtn.click();
    });
    await act(async () => new Promise((r) => setTimeout(r, 20)));

    const colPost = requests.find((r) => r.url === '/api/rag/collections' && r.method === 'POST');
    assert.ok(colPost, 'POST /api/rag/collections called');
    assert.equal(colPost.body!.name, 'AI Notes');
    assert.equal(colPost.body!.visibility, 'shared');
    assert.ok(doc.body.textContent?.includes('AI Notes'));

    // 2. Add a page by address
    const urlInput = doc.querySelector<HTMLInputElement>(
      'input[data-component="input"][placeholder*="https://"]',
    );
    assert.ok(urlInput, 'URL input uses core Input');
    await setNativeValue(dom, urlInput, 'https://example.com/guide');

    const indexBtn = findButton(/^Index$/);
    assert.ok(indexBtn, 'Index uses core Button');
    await act(async () => {
      indexBtn.click();
    });
    await act(async () => new Promise((r) => setTimeout(r, 20)));

    const docPost = requests.find((r) => r.url === '/api/rag/documents' && r.method === 'POST');
    assert.ok(docPost, 'POST /api/rag/documents called');
    assert.equal(docPost.body!.kind, 'url');
    assert.equal(docPost.body!.url, 'https://example.com/guide');
    assert.ok(doc.body.textContent?.includes('Example Guide'));

    // 3. Search it
    const searchInput = doc.querySelector<HTMLInputElement>(
      'div[data-component="search-field"] input[type="search"]',
    );
    assert.ok(searchInput, 'SearchField input present');
    await setNativeValue(dom, searchInput, 'guide');
    await act(async () => new Promise((r) => setTimeout(r, 380)));

    const searchPost = requests.find((r) => r.url === '/api/rag/search' && r.method === 'POST');
    assert.ok(searchPost, 'POST /api/rag/search called');
    assert.equal(searchPost.body!.query, 'guide');
    assert.ok(doc.body.textContent?.includes('Matched passage from Example Guide'));

    // 4. Open document viewer in core Dialog
    const docTitleEl = [...doc.querySelectorAll('span')].find(
      (s) => s.textContent === 'Example Guide',
    );
    assert.ok(docTitleEl, 'Document item rendered');
    await act(async () => {
      docTitleEl.click();
    });
    await act(async () => new Promise((r) => setTimeout(r, 20)));

    const viewerDialog = doc.querySelector('dialog[open][data-component="dialog"]');
    assert.ok(viewerDialog, 'Document viewer opens in core Dialog');
    assert.ok(viewerDialog.textContent?.includes('Hello world.'));

    await act(async () => root.unmount());
  });
});

test('SaveToResearchKB uses core Button, Dialog, Select, and Input', async () => {
  const SaveToResearchKB = loadComponent<{ initialMessage: string; section: { message: { query: string; responseBlocks: never[] } } }>('src/components/MessageActions/SaveToResearchKB.tsx');

  await withDom(
    'http://localhost/chat',
    async (input) => {
      if (String(input) === '/api/rag/collections') {
        return Response.json({
          collections: [{ id: 'c1', slug: 'default', name: 'Default', visibility: 'private' }],
        });
      }
      return Response.json({});
    },
    async (dom, createRoot) => {
      const root = createRoot(dom.window.document.getElementById('root')!);
      await act(async () => {
        root.render(
          React.createElement(SaveToResearchKB, {
            initialMessage: 'Report body',
            section: { message: { query: 'Test query', responseBlocks: [] } },
          }),
        );
      });

      const doc = dom.window.document;
      const trigger = doc.querySelector<HTMLButtonElement>('button[data-component="button"]');
      assert.ok(trigger, 'SaveToResearchKB trigger uses core Button');
      assert.ok(trigger.getAttribute('aria-label'), 'Icon button has aria-label');

      await act(async () => {
        trigger.click();
      });
      await act(async () => new Promise((r) => setTimeout(r, 20)));

      const dialog = doc.querySelector('dialog[open][data-component="dialog"]');
      assert.ok(dialog, 'SaveToResearchKB modal uses core Dialog');
      assert.ok(dialog.querySelector('select[data-component="select"]'), 'uses core Select');
      assert.ok(dialog.querySelector('input[data-component="input"]'), 'uses core Input');
      assert.ok(dialog.querySelector('button[data-component="button"]'), 'uses core Button');

      await act(async () => root.unmount());
    },
  );
});

test('ResearchPlanCard and SubagentBoard use core Button and Input', async () => {
  const ResearchPlanCard = loadComponent<{ isLive: boolean; data: { kind: string; jobId: string; title: string; effort: string; status: string; awaitingApproval: boolean; steps: { id: string; title: string; specialist: string; status: string }[] } }>('src/components/GenerativeUI/ResearchPlanCard.tsx');
  const SubagentBoard = loadComponent<{ isLive: boolean; data: { kind: string; jobId: string; maxConcurrency: number; subagents: { id: string; specialist: string; goal: string; status: string; modelRole: string; stepsUsed: number; pagesRead: number; maxSteps: number }[] } }>('src/components/GenerativeUI/SubagentBoard.tsx');

  await withDom('http://localhost/chat', async () => Response.json({}), async (dom, createRoot) => {
    const root = createRoot(dom.window.document.getElementById('root')!);
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ResearchPlanCard, {
            isLive: true,
            data: {
              kind: 'plan',
              jobId: 'job-1',
              title: 'Plan',
              effort: 'deep',
              status: 'awaiting_approval',
              awaitingApproval: true,
              steps: [{ id: 's1', title: 'Step 1', specialist: 'web_researcher', status: 'pending' }],
            },
          }),
          React.createElement(SubagentBoard, {
            isLive: true,
            data: {
              kind: 'subagent_board',
              jobId: 'job-1',
              maxConcurrency: 2,
              subagents: [
                {
                  id: 'a1',
                  specialist: 'web_researcher',
                  goal: 'Find benchmarks',
                  status: 'running',
                  modelRole: 'fast',
                  stepsUsed: 1,
                  pagesRead: 0,
                  maxSteps: 3,
                },
              ],
            },
          }),
        ),
      );
    });

    const doc = dom.window.document;
    assert.ok(doc.querySelector('input[data-component="input"]'), 'ResearchPlanCard uses core Input');
    assert.ok(
      doc.querySelectorAll('button[data-component="button"]').length >= 4,
      'ResearchPlanCard and SubagentBoard use core Button',
    );

    await act(async () => root.unmount());
  });
});

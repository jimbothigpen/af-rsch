import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
// Native require cannot load this app's TypeScript sources; tsx's can.
import { require as tsxRequire } from 'tsx/cjs/api';
import ts from 'typescript';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { ThemeProvider } from '@agent-fabric/core/ui';

const REPO_ROOT = process.cwd();
const require = createRequire(import.meta.url);

function loadModule<T = unknown>(
  relPath: string,
  mocks: Record<string, unknown> = {},
): T {
  const source = readFileSync(join(REPO_ROOT, relPath), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as T };
  const localRequire = (specifier: string) => {
    if (specifier in mocks) return mocks[specifier];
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
  return mod.exports;
}

async function withDom(
  fn: (
    dom: JSDOM,
    createRoot: (container: Element) => {
      render: (el: React.ReactNode) => void;
      unmount: () => void;
    },
  ) => Promise<void>,
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost/',
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(
    Object.keys(globals).map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ]),
  );
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value: v,
    });
  }
  dom.window.matchMedia = (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof dom.window.matchMedia;
  try {
    const { createRoot } = await import('react-dom/client');
    await fn(dom, createRoot);
  } finally {
    for (const [k, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    dom.window.close();
  }
}

function renderWithTheme(child: React.ReactNode) {
  return React.createElement(
    ThemeProvider as unknown as React.ComponentType<Record<string, unknown>>,
    { defaultMode: 'light', persist: false },
    child,
  );
}

const TARGET_FILES = [
  'src/components/MessageActions/Copy.tsx',
  'src/components/MessageActions/CopyAgenticDigest.tsx',
  'src/components/MessageActions/PipelineTrace.tsx',
  'src/components/MessageActions/ReadAloud.tsx',
  'src/components/MessageActions/Rewrite.tsx',
  'src/components/MessageBox.tsx',
  'src/components/ThinkBox.tsx',
];

test('target message action and answer components use @agent-fabric/core/ui Button without raw <button>', () => {
  for (const relPath of TARGET_FILES) {
    const src = readFileSync(join(REPO_ROOT, relPath), 'utf8');
    assert.match(
      src,
      /from ['"]@agent-fabric\/core\/ui['"]/,
      `${relPath} must import from @agent-fabric/core/ui`,
    );
    assert.equal(
      /<button[\s>]/.test(src),
      false,
      `${relPath} must not contain raw <button> elements`,
    );
  }
});

test('Copy uses core Button with a label and shows that copying worked', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const Copy = loadModule<{ default: React.ComponentType<{ section: { message: { messageId: string; responseBlocks: { type: string; data: { metadata: { url: string } }[] }[] } }; initialMessage: string }> }>(
    'src/components/MessageActions/Copy.tsx',
  ).default;

  const copiedTexts: string[] = [];

  await withDom(async (dom, createRoot) => {
    Object.defineProperty(dom.window.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: dom.window.navigator,
    });

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);

    const section = {
      message: {
        messageId: 'm1',
        responseBlocks: [
          {
            type: 'source',
            data: [{ metadata: { url: 'https://example.com/a' } }],
          },
        ],
      },
    };

    await act(async () => {
      root.render(
        renderWithTheme(
          React.createElement(Copy, {
            section,
            initialMessage: 'Answer text',
          }),
        ),
      );
    });

    const btn = container.querySelector('button[data-component="button"]');
    assert.ok(btn, 'Copy must render a core Button');
    assert.equal(btn.getAttribute('data-variant'), 'secondary');
    const initialLabel = btn.getAttribute('aria-label');
    assert.ok(initialLabel && initialLabel.trim().length > 0, 'Copy button must have an aria-label');

    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });

    assert.equal(copiedTexts.length, 1);
    assert.ok(copiedTexts[0]);
    assert.match(copiedTexts[0], /Answer text/);
    assert.match(copiedTexts[0], /https:\/\/example\.com\/a/);
    assert.match(btn.getAttribute('aria-label') || '', /copied/i);

    await act(async () => {
      root.unmount();
    });
  });
});

test('CopyAgenticDigest, Rewrite, and ReadAloud render core icon Buttons with labels', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const toastMessages: string[] = [];
  const CopyAgenticDigest = loadModule<{ default: React.ComponentType<{ digest: string }> }>(
    'src/components/MessageActions/CopyAgenticDigest.tsx',
    {
      '@agent-fabric/core/ui': {
        ...require('@agent-fabric/core/ui'),
        toast: {
          success: (msg: string) => toastMessages.push(msg),
          error: (msg: string) => toastMessages.push(msg),
        },
      },
    },
  ).default;
  const Rewrite = loadModule<{ default: React.ComponentType<{ rewrite: (id: string) => void; messageId: string }> }>(
    'src/components/MessageActions/Rewrite.tsx',
  ).default;
  const ReadAloud = loadModule<{ default: React.ComponentType<{ text: string }> }>(
    'src/components/MessageActions/ReadAloud.tsx',
    {
      '@agent-fabric/core/ui': {
        ...require('@agent-fabric/core/ui'),
        toast: { error: () => {} },
      },
    },
  ).default;

  const rewrittenIds: string[] = [];
  const copiedDigests: string[] = [];

  await withDom(async (dom, createRoot) => {
    Object.defineProperty(dom.window.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedDigests.push(text);
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: dom.window.navigator,
    });

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        renderWithTheme(
          React.createElement(
            'div',
            null,
            React.createElement(CopyAgenticDigest, { digest: '# Digest' }),
            React.createElement(Rewrite, {
              rewrite: (id: string) => rewrittenIds.push(id),
              messageId: 'msg-42',
            }),
            React.createElement(ReadAloud, { text: 'Hello world' }),
          ),
        ),
      );
    });

    const buttons = Array.from(
      container.querySelectorAll('button[data-component="button"]'),
    );
    assert.equal(buttons.length, 3, 'all 3 icon actions must render core Buttons');
    for (const btn of buttons) {
      assert.equal(btn.getAttribute('data-variant'), 'secondary');
      const label = btn.getAttribute('aria-label');
      assert.ok(label && label.trim().length > 0, 'every icon button must have an aria-label');
    }

    await act(async () => {
      assert.ok(buttons[0]);
      buttons[0].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    assert.deepEqual(copiedDigests, ['# Digest']);
    assert.ok(toastMessages.some((m) => /Copied Agentic Digest/i.test(m)));

    await act(async () => {
      assert.ok(buttons[1]);
      buttons[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    assert.deepEqual(rewrittenIds, ['msg-42']);

    await act(async () => {
      root.unmount();
    });
  });
});

test('ThinkBox uses core Button and opens and closes thinking content', async () => {
  const ThinkBox = loadModule<{ default: React.ComponentType<{ content: string; thinkingEnded: boolean }> }>(
    'src/components/ThinkBox.tsx',
  ).default;

  await withDom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        renderWithTheme(
          React.createElement(ThinkBox, {
            content: 'Step 1: verify hypothesis',
            thinkingEnded: true,
          }),
        ),
      );
    });

    const btn = container.querySelector('button[data-component="button"]');
    assert.ok(btn, 'ThinkBox must render a core Button');
    assert.equal(btn.getAttribute('data-variant'), 'secondary');
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.equal(container.textContent?.includes('Step 1: verify hypothesis'), false);

    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    assert.equal(container.textContent?.includes('Step 1: verify hypothesis'), true);

    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.equal(container.textContent?.includes('Step 1: verify hypothesis'), false);

    await act(async () => {
      root.unmount();
    });
  });
});

test('PipelineTrace uses core Button and toggles trace details', async () => {
  const PipelineTrace = loadModule<{ default: React.ComponentType<{ section: { message: { responseBlocks: { type: string; data: { piiRedacted: boolean; piiEntityTypes: string[]; totalDurationMs: number; stages: { name: string; status: string; durationMs: number }[]; reranked: boolean; mode: string; sources: string[]; sourceCount: number; scraperBackends: string[]; outputTokensApprox: number } }[] } } }> }>(
    'src/components/MessageActions/PipelineTrace.tsx',
  ).default;

  await withDom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);

    const section = {
      message: {
        responseBlocks: [
          {
            type: 'trace',
            data: {
              piiRedacted: false,
              piiEntityTypes: [],
              totalDurationMs: 1200,
              stages: [{ name: 'search', status: 'ok', durationMs: 300 }],
              reranked: false,
              mode: 'balanced',
              sources: ['web'],
              sourceCount: 3,
              scraperBackends: [],
              outputTokensApprox: 150,
            },
          },
        ],
      },
    };

    await act(async () => {
      root.render(
        renderWithTheme(React.createElement(PipelineTrace, { section })),
      );
    });

    const btn = container.querySelector('button[data-component="button"]');
    assert.ok(btn, 'PipelineTrace must render a core Button');
    assert.equal(btn.getAttribute('data-variant'), 'secondary');
    assert.equal(btn.getAttribute('aria-expanded'), 'false');

    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    assert.ok(container.textContent?.includes('balanced'));

    await act(async () => {
      root.unmount();
    });
  });
});

test('MessageBox renders Related suggestion buttons using core Button', async () => {
  const stub = () => null;
  const stubMod = { __esModule: true, default: stub };
  const sent: string[] = [];
  const MessageBox = loadModule<{ default: React.ComponentType<{ section: { message: { messageId: string; query: string; responseBlocks: { type: string; data: string }[] }; parsedTextBlocks: string[]; speechMessage: string; widgets: never[]; suggestions: string[] }; sectionIndex: number; dividerRef: React.RefObject<HTMLDivElement | null>; isLast: boolean; loading: boolean }> }>(
    'src/components/MessageBox.tsx',
    {
      'markdown-to-jsx': {
        __esModule: true,
        default: ({ children }: { children?: React.ReactNode }) =>
          React.createElement('div', null, children),
        RuleType: { codeInline: 0, codeBlock: 1 },
      },
      './MessageActions/Copy': stubMod,
      './MessageActions/CopyAgenticDigest': stubMod,
      './MessageActions/Rewrite': stubMod,
      './MessageActions/SaveToResearchKB': stubMod,
      './MessageActions/PipelineTrace': stubMod,
      './MessageActions/ReadAloud': stubMod,
      './MessageSources': stubMod,
      './SearchImages': stubMod,
      './SearchVideos': stubMod,
      './ThinkBox': stubMod,
      '@/lib/hooks/useChat': {
        useChat: () => ({
          loading: false,
          researchEnded: true,
          sendMessage: (q: string) => sent.push(q),
          rewrite: () => {},
          chatHistory: [],
        }),
      },
      './MessageRenderer/Citation': stubMod,
      './AssistantSteps': stubMod,
      './Widgets/Renderer': stubMod,
      './MessageRenderer/CodeBlock': stubMod,
      './GenerativeUI/UIBlockRenderer': stubMod,
      './GenerativeUI/MermaidBlock': stubMod,
      '@/lib/agents/deep/uiSchemas': {
        validateRichUIBlock: () => ({ valid: false }),
      },
    },
  ).default;

  await withDom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);

    const section = {
      message: {
        messageId: 'm1',
        query: 'What is AF?',
        responseBlocks: [{ type: 'text', data: 'AF is Agent Fabric.' }],
      },
      parsedTextBlocks: ['AF is Agent Fabric.'],
      speechMessage: 'AF is Agent Fabric.',
      widgets: [],
      suggestions: ['Tell me more about AF'],
    };

    await act(async () => {
      root.render(
        renderWithTheme(
          React.createElement(MessageBox, {
            section,
            sectionIndex: 0,
            dividerRef: { current: null },
            isLast: true,
            loading: false,
          }),
        ),
      );
    });

    const btn = container.querySelector('button[data-component="button"]');
    assert.ok(btn, 'MessageBox suggestion must render a core Button');
    assert.equal(btn.getAttribute('data-variant'), 'secondary');

    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    assert.deepEqual(sent, ['Tell me more about AF']);

    await act(async () => {
      root.unmount();
    });
  });
});

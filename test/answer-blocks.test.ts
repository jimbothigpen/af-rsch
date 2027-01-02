import { onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import React, { act } from 'react';
// Native require cannot load this package's CommonJS build; import can.
import * as phosphorIcons from '@phosphor-icons/react';
import { JSDOM } from 'jsdom';
import { ThemeProvider } from '@agent-fabric/core/ui';
// Native require cannot load this app's TypeScript sources; tsx's can.
import { require as tsxRequire } from 'tsx/cjs/api';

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
    if (specifier === '@phosphor-icons/react') return phosphorIcons;
    if (specifier.startsWith('@/')) {
      return tsxRequire(join(REPO_ROOT, 'src', specifier.slice(2)), import.meta.url);
    }
    if (specifier === './CodeBlockDarkTheme' || specifier === './CodeBlockLightTheme') {
      return { default: {} };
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

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    input.ownerDocument.defaultView!.HTMLInputElement.prototype,
    'value',
  )?.set;
  assert.ok(setter, 'HTMLInputElement value setter must exist');
  setter.call(input, value);
  input.dispatchEvent(new input.ownerDocument.defaultView!.Event('input', { bubbles: true }));
}

const TARGET_FILES = [
  'src/components/GenerativeUI/ArtifactCard.tsx',
  'src/components/GenerativeUI/ComparisonTableBlock.tsx',
  'src/components/GenerativeUI/MermaidBlock.tsx',
  'src/components/MessageRenderer/CodeBlock/index.tsx',
];

test('answer block components use @agent-fabric/core/ui without raw button/input/table elements', () => {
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
    assert.equal(
      /<input[\s/>]/.test(src),
      false,
      `${relPath} must not contain raw <input> elements`,
    );
    assert.equal(
      /<table[\s>]/.test(src),
      false,
      `${relPath} must not contain raw <table> elements`,
    );
  }
});

test('ComparisonTableBlock uses core DataTable and Input, and filters and sorts as before', async () => {
  const ComparisonTableBlock = loadModule<{ default: React.ComponentType<{ data: { title: string; columns: { key: string; label: string; align: string }[]; rows: Record<string, string>[] } }> }>(
    'src/components/GenerativeUI/ComparisonTableBlock.tsx',
    {
      '@agent-fabric/core/ui': {
        ...require('@agent-fabric/core/ui'),
        toast: { success() {}, error() {} },
      },
    },
  ).default;

  const data = {
    title: 'Model Pricing',
    columns: [
      { key: 'name', label: 'Model', align: 'left' },
      { key: 'price', label: 'Price', align: 'right' },
    ],
    rows: [
      { name: 'Gamma', price: '$20' },
      { name: 'Alpha', price: '$5' },
      { name: 'Beta', price: '$100' },
      { name: 'Delta', price: '$12' },
    ],
  };

  await withDom(async (dom, createRoot) => {
    const rootEl = dom.window.document.getElementById('root')!;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(renderWithTheme(React.createElement(ComparisonTableBlock, { data })));
    });

    assert.ok(
      rootEl.querySelector('[data-component="data-table"]'),
      'ComparisonTableBlock must render core DataTable',
    );

    const buttons = [...rootEl.querySelectorAll('button[data-component="button"]')];
    assert.ok(buttons.length >= 2, 'MD and CSV buttons must use core Button');

    const filterInput = rootEl.querySelector('input') as HTMLInputElement | null;
    assert.ok(filterInput, 'Filter input must render when rows >= 4');

    const getFirstColumnOrder = () =>
      [...rootEl.querySelectorAll('tbody tr')].map(
        (tr) => tr.querySelector('td')?.textContent?.trim() ?? '',
      );

    // Sort by Price ascending ($5, $12, $20, $100) then descending ($100, $20, $12, $5)
    const priceSortBtn = [...rootEl.querySelectorAll('th button')].find((b) =>
      b.textContent?.includes('Price'),
    ) as HTMLButtonElement | undefined;
    assert.ok(priceSortBtn, 'Price column must have a sort button');

    await act(async () => {
      priceSortBtn.click();
    });
    assert.deepEqual(getFirstColumnOrder(), ['Alpha', 'Delta', 'Gamma', 'Beta']);

    await act(async () => {
      priceSortBtn.click();
    });
    assert.deepEqual(getFirstColumnOrder(), ['Beta', 'Gamma', 'Delta', 'Alpha']);

    // Filter rows
    await act(async () => {
      setNativeInputValue(filterInput, 'alp');
    });
    assert.deepEqual(getFirstColumnOrder(), ['Alpha']);

    await act(async () => {
      root.unmount();
    });
  });
});

test('MermaidBlock shows its text when a diagram cannot be drawn and uses core Buttons', async () => {
  const MermaidBlock = loadModule<{ default: React.ComponentType<{ data: { title: string; diagramType: string; code: string } }> }>(
    'src/components/GenerativeUI/MermaidBlock.tsx',
    {
      mermaid: {
        __esModule: true,
        default: {
          initialize() {},
          render: async () => {
            throw new Error('Syntax error in diagram');
          },
        },
      },
      '@agent-fabric/core/ui': {
        ...require('@agent-fabric/core/ui'),
        toast: { success() {}, error() {} },
      },
    },
  ).default;

  const data = {
    title: 'Broken Flow',
    diagramType: 'flowchart',
    code: 'graph TD\n  A --> B\n  invalid syntax here',
  };

  await withDom(async (dom, createRoot) => {
    const rootEl = dom.window.document.getElementById('root')!;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(renderWithTheme(React.createElement(MermaidBlock, { data })));
      await new Promise((r) => setTimeout(r, 20));
    });

    const pre = rootEl.querySelector('pre');
    assert.ok(pre, 'Fallback <pre> must be rendered when diagram fails');
    assert.match(pre.textContent ?? '', /invalid syntax here/);
    assert.match(rootEl.textContent ?? '', /Syntax error in diagram/);

    const coreButtons = rootEl.querySelectorAll('button[data-component="button"]');
    assert.ok(coreButtons.length >= 2, 'Source and Copy buttons must use core Button');

    await act(async () => {
      root.unmount();
    });
  });
});

test('ArtifactCard uses core Buttons and copies artifact content', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const ArtifactCard = loadModule<{ default: React.ComponentType<{ data: { title: string; artifactType: string; content: string } }> }>(
    'src/components/GenerativeUI/ArtifactCard.tsx',
    {
      '@agent-fabric/core/ui': {
        ...require('@agent-fabric/core/ui'),
        toast: { success() {}, error() {} },
      },
    },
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
      value: dom.window.navigator,
    });

    const rootEl = dom.window.document.getElementById('root')!;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        renderWithTheme(
          React.createElement(ArtifactCard, {
            data: {
              title: 'Config',
              artifactType: 'json',
              content: '{"ok":true}',
            },
          }),
        ),
      );
    });

    const coreButtons = [...rootEl.querySelectorAll('button[data-component="button"]')];
    assert.equal(coreButtons.length, 4, 'ArtifactCard must render 4 core Buttons');

    const copyBtn = coreButtons.find((b) => b.textContent?.includes('Copy')) as HTMLButtonElement;
    assert.ok(copyBtn, 'Copy button must exist');

    await act(async () => {
      copyBtn.click();
    });
    assert.deepEqual(copiedTexts, ['{"ok":true}']);

    await act(async () => {
      root.unmount();
    });
  });
});

test('CodeBlock uses core Button with a label and copies code', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const CodeBlock = loadModule<{ default: React.ComponentType<{ language: string; children?: React.ReactNode }> }>(
    'src/components/MessageRenderer/CodeBlock/index.tsx',
    {
      'react-syntax-highlighter': ({ children }: { children: string }) =>
        React.createElement('pre', null, children),
    },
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
      value: dom.window.navigator,
    });

    const rootEl = dom.window.document.getElementById('root')!;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        renderWithTheme(
          React.createElement(CodeBlock, { language: 'ts' }, 'const x = 42;'),
        ),
      );
    });

    const btn = rootEl.querySelector('button[data-component="button"]') as HTMLButtonElement | null;
    assert.ok(btn, 'CodeBlock copy button must use core Button');
    assert.ok(btn.getAttribute('aria-label'), 'CodeBlock copy button must have an aria-label');

    await act(async () => {
      btn.click();
    });

    assert.deepEqual(copiedTexts, ['const x = 42;']);
    assert.match(btn.getAttribute('aria-label') ?? '', /copied/i);

    await act(async () => {
      root.unmount();
    });
  });
});

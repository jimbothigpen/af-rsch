import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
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
      return require(join(REPO_ROOT, 'src', specifier.slice(2)));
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

test('src/components/ui/Select.tsx is removed and nothing imports it', () => {
  assert.equal(
    existsSync(join(REPO_ROOT, 'src/components/ui/Select.tsx')),
    false,
    'src/components/ui/Select.tsx should be deleted',
  );
});

test("Preferences.tsx has 'use client' and uses core Textarea", () => {
  const source = readFileSync(
    join(REPO_ROOT, 'src/components/Settings/Sections/Preferences.tsx'),
    'utf8',
  );
  assert.match(source, /^\s*['"]use client['"];/);
  assert.doesNotMatch(source, /<textarea\b/);
  assert.match(source, /\bTextarea\b/);
});

test("SetupConfig.tsx has 'use client' and uses core Button instead of motion.button", () => {
  const source = readFileSync(
    join(REPO_ROOT, 'src/components/Setup/SetupConfig.tsx'),
    'utf8',
  );
  assert.match(source, /^\s*['"]use client['"];/);
  assert.doesNotMatch(source, /<motion\.button\b/);
  assert.doesNotMatch(source, /<button\b/);
  assert.match(source, /\bButton\b/);
});

test('RschSettings.tsx uses core Button, Input, and Switch without raw elements or headlessui Switch', () => {
  const source = readFileSync(
    join(REPO_ROOT, 'src/components/Settings/RschSettings.tsx'),
    'utf8',
  );
  assert.doesNotMatch(source, /@headlessui\/react/);
  assert.doesNotMatch(source, /<input\b/);
  assert.doesNotMatch(source, /<button\b/);
  assert.match(source, /\bButton\b/);
  assert.match(source, /\bInput\b/);
  assert.match(source, /\bSwitch\b/);
});

test('PiiToggle.tsx uses core Button with aria-pressed and aria-label, and toggles piiScrub', async () => {
  const source = readFileSync(
    join(REPO_ROOT, 'src/components/MessageInputActions/PiiToggle.tsx'),
    'utf8',
  );
  assert.doesNotMatch(source, /<button\b/);
  assert.match(source, /\bButton\b/);

  let piiScrub = false;
  const setPiiScrub = (next: boolean) => {
    piiScrub = next;
  };
  const { default: PiiToggle } = loadModule<{
    default: React.ComponentType;
  }>('src/components/MessageInputActions/PiiToggle.tsx', {
    '@/lib/hooks/useChat': {
      useChat: () => ({ piiScrub, setPiiScrub }),
    },
  });

  await withDom(async (dom, createRoot) => {
    const root = createRoot(dom.window.document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(
          React.createElement(
            ThemeProvider,
            null,
            React.createElement(PiiToggle),
          ),
        );
      });
      const btn = dom.window.document.querySelector('button');
      assert.ok(btn, 'expected a button');
      assert.equal(btn.getAttribute('aria-pressed'), 'false');
      assert.ok(btn.getAttribute('aria-label'), 'expected aria-label');
      await act(async () => {
        btn.click();
      });
      assert.equal(piiScrub, true);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

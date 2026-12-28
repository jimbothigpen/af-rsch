import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { ThemeProvider, ThemeToggleButton } from '@agent-fabric/core/ui';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const LAYOUT_PATH = path.join(REPO_ROOT, 'src/app/layout.tsx');

function extractMigrationScript(layoutSource: string): string {
  const match = layoutSource.match(
    /id="af-theme-migration"[\s\S]*?__html:\s*(`[\s\S]*?`|'[\s\S]*?'|"[\s\S]*?")/,
  );
  assert.ok(match, 'src/app/layout.tsx must include #af-theme-migration inline script');
  // Evaluate the string literal safely to unescape it.
  return new Function(`return (${match[1]});`)() as string;
}

async function withThemeDom(
  options: {
    legacyTheme?: string;
    afTheme?: string;
    prefersDark?: boolean;
  },
  fn: (ctx: { dom: JSDOM; rootEl: HTMLElement }) => Promise<void> | void,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/',
    runScripts: 'dangerously',
  });

  if (options.legacyTheme !== undefined) {
    dom.window.localStorage.setItem('theme', options.legacyTheme);
  }
  if (options.afTheme !== undefined) {
    dom.window.localStorage.setItem('af-theme', options.afTheme);
  }

  Object.defineProperty(dom.window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: query === '(prefers-color-scheme: dark)' ? Boolean(options.prefersDark) : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const layoutSource = fs.readFileSync(LAYOUT_PATH, 'utf8');
  const scriptCode = extractMigrationScript(layoutSource);
  dom.window.eval(scriptCode);

  const { createRoot } = await import('react-dom/client');
  const rootEl = dom.window.document.getElementById('root')!;
  const root = createRoot(rootEl);

  try {
    await act(async () => {
      root.render(
        React.createElement(
          ThemeProvider,
          { darkMode: 'class', defaultMode: 'dark' } as React.ComponentProps<typeof ThemeProvider>,
          React.createElement(ThemeToggleButton),
        ),
      );
    });
    await fn({ dom, rootEl });
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      localStorage: prevLocalStorage,
      IS_REACT_ACT_ENVIRONMENT: prevAct,
    });
    dom.window.close();
  }
}

test('legacy theme components are removed and callers use @agent-fabric/core/ui', () => {
  for (const rel of [
    'src/components/theme/Provider.tsx',
    'src/components/theme/Switcher.tsx',
    'src/components/theme/ThemeToggleButton.tsx',
  ]) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, rel)),
      false,
      `${rel} should be deleted`,
    );
  }

  for (const rel of [
    'src/components/Navbar.tsx',
    'src/components/EmptyChat.tsx',
    'src/components/PageHeader.tsx',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(src, /from '@agent-fabric\/core\/ui'/, `${rel} should import from @agent-fabric/core/ui`);
    assert.doesNotMatch(src, /components\/theme|theme\/ThemeToggleButton/, `${rel} must not import deleted theme files`);
  }
});

test('old saved light theme is taken over once into af-theme and applies light look', async () => {
  await withThemeDom({ legacyTheme: 'light', prefersDark: true }, ({ dom }) => {
    assert.equal(dom.window.localStorage.getItem('af-theme'), 'light');
    assert.equal(dom.window.localStorage.getItem('theme'), null);
    assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
    assert.equal(dom.window.document.documentElement.classList.contains('dark'), false);
  });
});

test('old saved dark theme is taken over once into af-theme and applies dark look', async () => {
  await withThemeDom({ legacyTheme: 'dark', prefersDark: false }, ({ dom }) => {
    assert.equal(dom.window.localStorage.getItem('af-theme'), 'dark');
    assert.equal(dom.window.localStorage.getItem('theme'), null);
    assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
    assert.equal(dom.window.document.documentElement.classList.contains('dark'), true);
  });
});

test('old saved system theme stays system in af-theme and follows dark system preference', async () => {
  await withThemeDom({ legacyTheme: 'system', prefersDark: true }, ({ dom }) => {
    assert.equal(dom.window.localStorage.getItem('af-theme'), 'system');
    assert.equal(dom.window.localStorage.getItem('theme'), null);
    assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
    assert.equal(dom.window.document.documentElement.classList.contains('dark'), true);
  });
});

test('old saved system theme stays system in af-theme and follows light system preference', async () => {
  await withThemeDom({ legacyTheme: 'system', prefersDark: false }, ({ dom }) => {
    assert.equal(dom.window.localStorage.getItem('af-theme'), 'system');
    assert.equal(dom.window.localStorage.getItem('theme'), null);
    assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
    assert.equal(dom.window.document.documentElement.classList.contains('dark'), false);
  });
});

test('existing af-theme is not overwritten by legacy theme', async () => {
  await withThemeDom({ afTheme: 'light', legacyTheme: 'dark' }, ({ dom }) => {
    assert.equal(dom.window.localStorage.getItem('af-theme'), 'light');
    assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
    assert.equal(dom.window.document.documentElement.classList.contains('dark'), false);
  });
});

test('core ThemeToggleButton toggles theme and persists to af-theme', async () => {
  await withThemeDom({}, async ({ dom }) => {
    assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
    const button = dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="Toggle theme"]');
    assert.ok(button, 'ThemeToggleButton should render');
    await act(async () => {
      button.click();
    });
    assert.equal(dom.window.localStorage.getItem('af-theme'), 'light');
    assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
    assert.equal(dom.window.document.documentElement.classList.contains('dark'), false);
  });
});

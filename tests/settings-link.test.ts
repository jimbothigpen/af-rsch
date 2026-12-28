import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React, { act, type ComponentType } from 'react';
import { JSDOM } from 'jsdom';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import { ThemeProvider } from '@agent-fabric/core/ui';
import { chatContext } from '../src/lib/hooks/useChat';

// ChatWindow reaches a component that imports a stylesheet.
require.extensions['.css'] = () => {};

const COMPONENTS = ['ChatWindow', 'EmptyChat', 'Navbar', 'PageHeader'];

test('none of the header components imports from components/Settings', () => {
  for (const name of COMPONENTS) {
    const source = fs.readFileSync(
      path.join(process.cwd(), `src/components/${name}.tsx`),
      'utf8',
    );
    assert.doesNotMatch(source, /from '[^']*\/Settings\//, name);
  }
});

for (const name of COMPONENTS) {
  test(`a click on the settings link in ${name} leads to /settings`, async () => {
    const dom = new JSDOM('<!doctype html><div id="root"></div>', {
      url: 'http://localhost/',
    });
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      self: dom.window,
      Element: dom.window.Element,
      HTMLElement: dom.window.HTMLElement,
      Node: dom.window.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    dom.window.matchMedia = () =>
      ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList;

    const visited: string[] = [];
    const router = {
      push: async (href: string) => visited.push(href) > 0,
      replace: async () => true,
      prefetch: async () => {},
      isLocaleDomain: false,
    };
    // ChatWindow shows its own settings link only when the server is unreachable.
    const chat = {
      ...(chatContext as unknown as { _currentValue: object })._currentValue,
      hasError: name === 'ChatWindow',
    };

    const { createRoot } = await import('react-dom/client');
    const Component = (await import(`../src/components/${name}`))
      .default as ComponentType<Record<string, unknown>>;
    const root = createRoot(dom.window.document.getElementById('root')!);
    try {
      await act(async () =>
        root.render(
          React.createElement(
            RouterContext.Provider,
            { value: router as never },
            React.createElement(
              chatContext.Provider,
              { value: chat as never },
              React.createElement(
                ThemeProvider,
                null,
                React.createElement(Component, {
                  icon: () => null,
                  title: 'Title',
                }),
              ),
            ),
          ),
        ),
      );
      const link = dom.window.document.querySelector<HTMLAnchorElement>(
        'a[aria-label="Settings"]',
      );
      assert.ok(link, 'missing settings link');
      assert.equal(link.getAttribute('href'), '/settings');
      await act(async () => link.click());
      assert.deepEqual(visited, ['/settings']);
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
    }
  });
}

import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { ThemeProvider } from '@agent-fabric/core/ui';
import type { UIConfigField } from '../src/lib/config/types';

afterEach(() => {
  vi.restoreAllMocks();
});

type Call = { url: string; method: string; body?: unknown };
type Page = {
  dom: JSDOM;
  calls: Call[];
  control: (label: string) => HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  button: (name: string) => HTMLButtonElement;
  click: (element: HTMLElement) => Promise<void>;
  type: (element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => Promise<void>;
};

const scraping = {
  backend: 'crawl4ai',
  crawl4aiUrl: 'http://crawl.test',
  crawl4aiApiToken: '',
  markdownMode: 'fit',
  timeoutMs: 30000,
  cacheTtlSeconds: 60,
  failOpenFallback: true,
};

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });

/** Renders one section on its own and runs `check` on it. */
async function onSection(
  path: string,
  fields: UIConfigField[],
  check: (page: Page) => Promise<void>,
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost/settings',
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  dom.window.matchMedia = (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof dom.window.matchMedia;
  const calls: Call[] = [];
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: init.method ?? 'GET',
        body: init.body ? JSON.parse(init.body as string) : undefined,
      });
      return Response.json({ scraping, ok: true });
    }) as never);
  const { createRoot } = await import('react-dom/client');
  const { default: Section } = await import(path);
  const document = dom.window.document;
  const root = createRoot(document.getElementById('root')!);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          ThemeProvider,
          null,
          React.createElement(Section, { fields, values: {} }),
        ),
      ),
    );
    await settle();
    await check({
      dom,
      calls,
      control(text) {
        const label = [...document.querySelectorAll('label')].find(
          (l) => l.textContent === text,
        );
        assert.ok(label, `missing label "${text}"`);
        const found = document.getElementById(label.htmlFor);
        assert.ok(found, `label "${text}" is not tied to a field`);
        return found as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
      },
      button(name) {
        const found = [...document.querySelectorAll('button')].find(
          (b) => b.textContent === name,
        );
        assert.ok(found, `missing button "${name}"`);
        return found;
      },
      async click(element) {
        await act(async () => element.click());
        await settle();
      },
      async type(element, value) {
        await act(async () => {
          element.focus();
          const proto = Object.getPrototypeOf(element);
          Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(
            element,
            value,
          );
          const kind = element.tagName === 'SELECT' ? 'change' : 'input';
          element.dispatchEvent(new dom.window.Event(kind, { bubbles: true }));
        });
        await act(async () => element.blur());
        await settle();
      },
    });
  } finally {
    await act(async () => root.unmount());
    fetchMock.mockRestore();
    dom.window.close();
  }
}

const field = (
  type: string,
  key: string,
  name: string,
  scope: 'client' | 'server',
  extra: object = {},
) =>
  ({
    type,
    key,
    name,
    scope,
    required: false,
    description: `About ${name}`,
    ...extra,
  }) as UIConfigField;

const options = (...values: string[]) => ({
  options: values.map((value) => ({ name: value, value })),
  default: values[0],
});

const sent = (calls: Call[]) =>
  calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body]);

const patched = (calls: Call[]) =>
  calls.filter((c) => c.method === 'PATCH').map((c) => [c.url, c.body]);

test('Search: fields are labelled and saved under search.*', async () => {
  await onSection(
    '../src/components/Settings/Sections/Search',
    [
      field('string', 'searxngURL', 'SearXNG URL', 'server'),
      field('password', 'token', 'Search token', 'server'),
    ],
    async ({ control, button, click, type, calls }) => {
      await type(control('SearXNG URL'), 'http://searx.test');
      const secret = control('Search token');
      assert.equal(secret.type, 'password');
      await click(button('Show'));
      assert.equal(secret.type, 'text');
      await type(secret, '********');
      assert.deepEqual(patched(calls), [
        [
          '/api/settings',
          { search: { searxngURL: 'http://searx.test' } },
        ],
      ]);
    },
  );
});

test('Personalization: fields are labelled and keep their names', async () => {
  await onSection(
    '../src/components/Settings/Sections/Personalization',
    [
      field('select', 'measurementUnits', 'Measurement Units', 'client', {
        ...options('auto', 'metric'),
      }),
      field('textarea', 'systemInstructions', 'System Instructions', 'client'),
      field('string', 'nickname', 'Nickname', 'server'),
    ],
    async ({ control, type, calls }) => {
      await type(control('Measurement Units'), 'metric');
      await type(control('System Instructions'), 'Be brief');
      await type(control('Nickname'), 'Jo');
      assert.equal(localStorage.getItem('measurementUnits'), 'metric');
      assert.equal(localStorage.getItem('systemInstructions'), 'Be brief');
      assert.deepEqual(patched(calls), [
        ['/api/settings', { personalization: { nickname: 'Jo' } }],
      ]);
    },
  );
});

test('Preferences: fields are labelled and keep their names', async () => {
  await onSection(
    '../src/components/Settings/Sections/Preferences',
    [
      field('select', 'theme', 'Theme', 'client', options('dark', 'light')),
      field('switch', 'autoMediaSearch', 'Auto media search', 'client', {
        default: true,
      }),
      field('switch', 'compact', 'Compact', 'server', { default: false }),
    ],
    async ({ dom, control, click, type, calls }) => {
      let changes = 0;
      dom.window.addEventListener('client-config-changed', () => changes++);
      await type(control('Theme'), 'light');
      await click(control('Auto media search'));
      await click(control('Compact'));
      // The theme is stored by core ui-theme, with no second copy of ours.
      assert.equal(localStorage.getItem('theme'), null);
      assert.equal(localStorage.getItem('af-theme'), 'light');
      assert.equal(localStorage.getItem('autoMediaSearch'), 'false');
      assert.equal(changes, 1);
      assert.deepEqual(patched(calls), [
        ['/api/settings', { preferences: { compact: true } }],
      ]);
    },
  );
});

test('Scraping: fields are labelled and saved under the same names', async () => {
  await onSection(
    '../src/components/Settings/Sections/Scraping',
    [],
    async ({ control, button, click, type, calls }) => {
      await type(control('Primary Scraper Backend'), 'fetch');
      await type(control('Crawl4AI Markdown Mode'), 'raw');
      await type(control('Crawl4AI Base URL'), 'http://other.test');
      await type(control('Crawl4AI API Token (optional Bearer token)'), 't');
      await type(control('Request Timeout (ms)'), '5000');
      await type(control('Redis Scrape Cache TTL (seconds, 0 disables)'), '10');
      await click(control('Fail-open fallback chain'));
      await type(control('Test Scrape URL'), 'https://a.test');
      const config = {
        backend: 'fetch',
        crawl4aiUrl: 'http://other.test',
        crawl4aiApiToken: 't',
        markdownMode: 'raw',
        timeoutMs: 5000,
        cacheTtlSeconds: 10,
        failOpenFallback: false,
      };
      await click(button('Test URL'));
      await click(button('Save Scraping Settings'));
      assert.deepEqual(sent(calls), [
        ['/api/admin/scraping/test', { testUrl: 'https://a.test', config }],
        ['/api/admin/scraping', config],
      ]);
    },
  );
});

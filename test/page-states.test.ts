import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { PAGE_GATE, passThroughGate } from './passThroughGate';

const require = createRequire(import.meta.url);
type Stubs = Record<string, unknown>;

const LOADING = '[data-component="request-state"][data-state="loading"]';
const ERROR = '[data-component="request-state"][data-state="error"]';
const EMPTY = '[data-component="empty-state"]';

const Nothing = () => null;
const anyStub = new Proxy({ __esModule: true } as Record<string, unknown>, {
  get: (target, key: string) => (key in target ? target[key] : Nothing),
});
const Link = ({ children, ...props }: { children?: React.ReactNode }) =>
  React.createElement('a', props, children);

/** Loads a component with core's real UI parts and everything local stubbed. */
function load(file: string, stubs: Stubs = {}): React.ComponentType {
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const compiled = { exports: {} as { default: React.ComponentType } };
  const resolve = (name: string) => {
    if (name in stubs) return stubs[name];
    if (name === PAGE_GATE) return passThroughGate;
    if (name === '@agent-fabric/core/ui')
      return {
        ...require(name),
        ThemeToggleButton: Nothing,
        toast: { error() {}, success() {}, info() {} },
      };
    if (name === 'next/link') return { __esModule: true, default: Link };
    if (name === '@/lib/utils')
      return { cn: () => '', formatTimeDifference: () => '' };
    if (
      name === 'react' ||
      name === 'react/jsx-runtime' ||
      name === 'lucide-react'
    )
      return require(name);
    return anyStub;
  };
  new Function('require', 'module', 'exports', code)(
    resolve,
    compiled,
    compiled.exports,
  );
  return compiled.exports.default;
}

type Reply = () => Response | Promise<Response>;
const pending: Reply = () => new Promise<Response>(() => {});
const failed: Reply = () => Response.json({ error: 'boom' }, { status: 500 });
const offline: Reply = () => Promise.reject(new Error('offline'));
const ok =
  (body: unknown): Reply =>
  () =>
    Response.json(body);

async function render(
  component: React.ComponentType,
  reply: Reply,
  check: (document: Document) => void,
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost',
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  globalThis.fetch = async () => reply();
  console.error = () => {};
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => root.render(React.createElement(component)));
    check(dom.window.document);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    console.error = originalError;
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

function shows(selector: string, text?: RegExp) {
  return (document: Document) => {
    const part = document.querySelector(selector);
    assert.ok(part, `${selector} in: ${document.body.innerHTML.slice(0, 300)}`);
    if (text) assert.match(part.textContent!, text);
  };
}

function chatWindow(state: Record<string, unknown>) {
  const useChat = {
    useChat: () => ({
      hasError: false,
      notFound: false,
      messages: [],
      isReady: true,
      ...state,
    }),
  };
  const EmptyChat = load('src/components/EmptyChat.tsx');
  return load('src/components/ChatWindow.tsx', {
    '@/lib/hooks/useChat': useChat,
    './EmptyChat': { __esModule: true, default: EmptyChat },
  });
}

test('chat: loading is core RequestState', async () => {
  await render(chatWindow({ isReady: false }), pending, shows(LOADING));
});
test('chat: empty is core EmptyState', async () => {
  await render(chatWindow({}), pending, shows(EMPTY, /Research begins here/));
});
test('chat: error is core RequestState', async () => {
  await render(
    chatWindow({ hasError: true }),
    pending,
    shows(ERROR, /Failed to connect to the server/),
  );
});
test('chat: missingChatModel is core EmptyState pointing to Settings', async () => {
  await render(
    chatWindow({ missingChatModel: true, isReady: false }),
    pending,
    (document) => {
      shows(EMPTY, /No chat model configured/)(document);
      assert.ok(document.querySelector(`${EMPTY} a[href="/settings"]`));
      assert.equal(document.querySelector(ERROR), null);
    },
  );
});

function search(
  params: () => URLSearchParams = () => new URLSearchParams('q=ocean'),
) {
  return load('src/app/search/SearchClient.tsx', {
    'next/navigation': {
      useRouter: () => ({ replace() {} }),
      useSearchParams: params,
    },
  });
}
const noResults = {
  query: 'ocean',
  page: 1,
  totalReturned: 0,
  durationMs: 1,
  reranked: false,
  results: [],
  suggestions: [],
};

test('search: loading is core RequestState', async () => {
  await render(search(), pending, shows(LOADING, /Searching/));
});
test('search: page fallback is core RequestState', async () => {
  const never = new Promise(() => {});
  await render(
    search(() => {
      throw never;
    }),
    pending,
    shows(LOADING, /Loading search/),
  );
});
test('search: empty is core EmptyState', async () => {
  await render(
    search(),
    ok(noResults),
    shows(EMPTY, /No search results matched “ocean”/),
  );
});
test('search: error is core RequestState', async () => {
  await render(search(), failed, shows(ERROR, /boom/));
});

const library = () => load('src/app/library/LibraryClient.tsx');

test('library: loading is core RequestState', async () => {
  await render(library(), pending, shows(LOADING));
});
test('library: empty is core EmptyState', async () => {
  await render(
    library(),
    ok({ chats: [] }),
    shows(EMPTY, /No chats found.*Start a new chat/),
  );
});
test('library: error is core RequestState', async () => {
  for (const reply of [failed, offline]) {
    await render(library(), reply, (document) => {
      shows(ERROR, /Failed to load chats/)(document);
      assert.equal(document.querySelector(EMPTY), null);
    });
  }
});

const research = () => load('src/app/research/ResearchClient.tsx');

test('research: loading is core RequestState', async () => {
  await render(research(), pending, shows(LOADING, /Loading Research Library/));
});
test('research: empty is core EmptyState', async () => {
  await render(
    research(),
    ok({ collections: [], documents: [] }),
    shows(EMPTY, /No documents yet/),
  );
});
test('research: error is core RequestState', async () => {
  for (const reply of [failed, offline]) {
    await render(research(), reply, (document) => {
      shows(ERROR, /Failed to load/)(document);
      assert.equal(document.querySelector(EMPTY), null);
    });
  }
});

const settings = () => load('src/components/Settings/RschSettings.tsx');

test('settings: loading is core RequestState', async () => {
  await render(settings(), pending, shows(LOADING));
});
test('settings: error is core RequestState', async () => {
  await render(
    settings(),
    failed,
    shows(ERROR, /Failed to load configuration/),
  );
});

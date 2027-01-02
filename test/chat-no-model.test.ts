import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const toastErrorMock = vi.fn();

vi.mock('next/navigation', () => ({
  useParams: () => ({}),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children?: React.ReactNode; href: string }) =>
    React.createElement('a', props, children),
}));

vi.mock('@agent-fabric/core/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-fabric/core/ui')>();
  return {
    ...actual,
    toast: {
      error: (...args: unknown[]) => toastErrorMock(...args),
      success: vi.fn(),
      info: vi.fn(),
    },
  };
});

vi.mock('@/lib/actions', () => ({
  getSuggestions: vi.fn(async () => []),
}));

vi.mock('@/lib/config/clientRegistry', () => ({
  getAutoMediaSearch: () => true,
  getMeasurementUnits: () => 'metric',
  getSystemInstructions: () => '',
}));

vi.mock('@/lib/config/measurementUnits', () => ({
  withMeasurementUnits: (s: string) => s,
}));

vi.mock('@agent-fabric/core/icons', () => ({
  formatPageTitle: (service: string, title?: string) =>
    title ? `${title} - ${service}` : service,
}));

vi.mock('@agent-fabric/core/ui', async () => {
  const actual = await vi.importActual<typeof import('@agent-fabric/core/ui')>(
    '@agent-fabric/core/ui',
  );
  return {
    ...actual,
    ThemeToggleButton: () => null,
  };
});

vi.mock('@/components/Navbar', () => ({ default: () => null }));
vi.mock('@/components/Chat', () => ({ default: () => null }));
vi.mock('@/components/EmptyChat', () => ({
  default: () => React.createElement('div', { 'data-testid': 'empty-chat' }, 'Research begins here.'),
}));

let dom: JSDOM;
let root: Root;
const originalFetch = globalThis.fetch;
const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();

function installDom() {
  dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost:3000/',
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(globals)) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
}

function restoreDom() {
  for (const [key, descriptor] of savedDescriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
  savedDescriptors.clear();
  globalThis.fetch = originalFetch;
  dom?.window.close();
}

async function renderChatWindow(providersReply: () => Promise<Response> | Response) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/api/providers')) {
      return providersReply();
    }
    if (url.includes('/api/mcp-servers')) {
      return Response.json({ servers: [] });
    }
    return Response.json({});
  }) as unknown as typeof fetch;

  const { ChatProvider } = await import('@/lib/hooks/useChat');
  const { default: ChatWindow } = await import('@/components/ChatWindow');

  root = createRoot(dom.window.document.getElementById('root')!);
  await act(async () => {
    root.render(
      React.createElement(ChatProvider, null, React.createElement(ChatWindow)),
    );
  });
  // Flush microtasks/effects from checkConfig
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe('ChatWindow + useChat unconfigured model and error handling', () => {
  beforeEach(() => {
    toastErrorMock.mockReset();
    installDom();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    restoreDom();
  });

  test('fresh database with no providers shows setup EmptyState pointing to /settings, not server error', async () => {
    await renderChatWindow(() => Response.json({ providers: [] }));

    const empty = dom.window.document.querySelector('[data-component="empty-state"]');
    const error = dom.window.document.querySelector('[data-component="request-state"][data-state="error"]');
    expect(error).toBeNull();
    expect(empty).not.toBeNull();
    expect(empty?.textContent).toMatch(/chat model/i);
    expect(empty?.textContent).toMatch(/settings/i);

    const settingsLink = empty?.querySelector('a[href="/settings"]');
    expect(settingsLink).not.toBeNull();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('provider with no chat models shows setup EmptyState pointing to /settings without internal error text', async () => {
    await renderChatWindow(() =>
      Response.json({
        providers: [
          {
            id: 'embed-only',
            name: 'Embed Only',
            chatModels: [],
            embeddingModels: [{ key: 'text-embedding-3-small', name: 'text-embedding-3-small' }],
          },
        ],
      }),
    );

    const empty = dom.window.document.querySelector('[data-component="empty-state"]');
    const error = dom.window.document.querySelector('[data-component="request-state"][data-state="error"]');
    expect(error).toBeNull();
    expect(empty).not.toBeNull();
    expect(empty?.querySelector('a[href="/settings"]')).not.toBeNull();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('chat model configured without embedding model still becomes ready', async () => {
    await renderChatWindow(() =>
      Response.json({
        providers: [
          {
            id: 'chat-only',
            name: 'Chat Only',
            chatModels: [{ key: 'gpt-4o', name: 'gpt-4o' }],
            embeddingModels: [],
          },
        ],
      }),
    );

    const emptyChat = dom.window.document.querySelector('[data-testid="empty-chat"]');
    const error = dom.window.document.querySelector('[data-component="request-state"][data-state="error"]');
    expect(error).toBeNull();
    expect(emptyChat).not.toBeNull();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('real connection failure keeps current message and exposes no internal error text', async () => {
    await renderChatWindow(() => Promise.reject(new Error('ECONNREFUSED 127.0.0.1:5432')));

    const error = dom.window.document.querySelector('[data-component="request-state"][data-state="error"]');
    expect(error).not.toBeNull();
    expect(error?.textContent).toContain('Failed to connect to the server. Please try again later.');
    expect(dom.window.document.body.textContent).not.toContain('ECONNREFUSED');
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('HTTP 500 from /api/providers keeps current message and exposes no internal status text', async () => {
    await renderChatWindow(() => Response.json({ error: 'db down' }, { status: 500 }));

    const error = dom.window.document.querySelector('[data-component="request-state"][data-state="error"]');
    expect(error).not.toBeNull();
    expect(error?.textContent).toContain('Failed to connect to the server. Please try again later.');
    expect(dom.window.document.body.textContent).not.toContain('500');
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('useChat.tsx does not contain the "pleae" typo', () => {
    const src = readFileSync('src/lib/hooks/useChat.tsx', 'utf8');
    expect(src).not.toContain('pleae');
  });
});

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { PAGE_GATE, passThroughGate } from './passThroughGate';

const require = createRequire(import.meta.url);

function loadComponent(file: string): React.ComponentType<{ chatId?: string; chats?: (typeof chat)[]; setChats?: (chats: (typeof chat)[]) => void }> {
  const source = readFileSync(file, 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const compiled = { exports: {} as { default: React.ComponentType<{ chatId?: string; chats?: (typeof chat)[]; setChats?: (chats: (typeof chat)[]) => void }> } };
  new Function('require', 'module', 'exports', code)(
    (name: string) => (name === PAGE_GATE ? passThroughGate : require(name)),
    compiled,
    compiled.exports,
  );
  return compiled.exports.default;
}

const chat = { id: 'chat-1', title: 'Ocean research', createdAt: '', sources: [], files: [] };
const collection = { id: 'col-1', name: 'Ocean collection', slug: 'ocean', description: '', visibility: 'private', allowedGroups: [], updatedAt: '' };
const documentItem = { id: 'doc-1', collectionId: 'col-1', title: 'Ocean note', kind: 'note', tags: [], citations: [], chunkCount: 1, updatedAt: '', crawlStatus: 'ready' };

for (const kind of ['chat', 'collection', 'document'] as const) {
  test(`${kind}: named core dialog gates deletion, cancel preserves item, confirmation deletes once`, async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
    const globals: Record<string, unknown> = {
      window: dom.window, document: dom.window.document, Node: dom.window.Node,
      HTMLElement: dom.window.HTMLElement, HTMLDialogElement: dom.window.HTMLDialogElement,
      MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle,
      IS_REACT_ACT_ENVIRONMENT: true,
      confirm: () => { throw new Error('Native confirm must not be used'); },
    };
    const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    const deleted: string[] = [];
    let finishDelete: (() => void) | undefined;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'DELETE') {
        deleted.push(url);
        await new Promise<void>((resolve) => { finishDelete = resolve; });
        return Response.json({});
      }
      return Response.json(url === '/api/rag/collections' ? { collections: [collection] } : { documents: [documentItem] });
    };
    const root = createRoot(dom.window.document.getElementById('root')!);
    try {
      const Component = loadComponent(kind === 'chat' ? 'src/components/DeleteChat.tsx' : 'src/app/research/ResearchClient.tsx');
      let remaining = [chat];
      await act(async () => root.render(React.createElement(Component, kind === 'chat' ? {
        chatId: chat.id, chats: [chat], setChats: (chats: typeof remaining) => { remaining = chats; },
      } : {})));
      const trigger = () => kind === 'chat'
        ? dom.window.document.querySelector('button')!
        : dom.window.document.querySelector(`button[title="Delete ${kind}"]`)!;
      const click = async (button: Element) => act(async () => {
        assert.ok(button, 'button exists');
        (button as HTMLElement).click();
      });
      assert.equal(dom.window.document.querySelector('dialog[open]'), null);
      if (kind === 'chat') assert.match(readFileSync('src/components/DeleteChat.tsx', 'utf8'), /<ConfirmDialog\b/);
      await click(trigger());
      assert.deepEqual(deleted, []);
      let dialog = dom.window.document.querySelector('dialog[open]');
      assert.ok(dialog, 'core native dialog is open');
      assert.match(dialog.textContent!, new RegExp(kind === 'chat' ? chat.title : kind === 'collection' ? collection.name : documentItem.title));
      const buttonNamed = (name: RegExp) => [...dialog!.querySelectorAll('button')].find((button) => name.test(button.textContent!))!;
      await click(buttonNamed(/^Cancel$/));
      assert.deepEqual(deleted, []);
      assert.equal(dom.window.document.querySelector('dialog[open]'), null);
      await click(trigger());
      dialog = dom.window.document.querySelector('dialog[open]');
      const confirmButton = buttonNamed(/^Delete/);
      await click(confirmButton);
      const endpoint = kind === 'chat' ? '/api/chats/chat-1' : kind === 'collection' ? '/api/rag/collections/col-1' : '/api/rag/documents/doc-1';
      assert.deepEqual(deleted, [endpoint]);
      assert.equal((confirmButton as HTMLButtonElement).disabled, true);
      await click(confirmButton);
      assert.deepEqual(deleted, [endpoint]);
      await act(async () => finishDelete!());
      assert.equal(dom.window.document.querySelector('dialog[open]'), null);
      if (kind === 'chat') assert.deepEqual(remaining, []);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = originalFetch;
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      dom.window.close();
    }
  });
}

test('deletion components use core ConfirmDialog and src has no native confirm calls', () => {
  for (const file of ['src/components/DeleteChat.tsx', 'src/app/research/ResearchClient.tsx']) {
    assert.match(readFileSync(file, 'utf8'), /import\s*\{[^}]*\bConfirmDialog\b[^}]*\}\s*from\s*['"]@agent-fabric\/core\/ui['"]/);
  }
  for (const file of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (/\.tsx?$/.test(file)) assert.doesNotMatch(readFileSync(join('src', file), 'utf8'), /\bconfirm\s*\(/, file);
  }
});

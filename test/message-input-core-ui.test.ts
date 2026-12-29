import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
// Native require cannot load this app's TypeScript sources; tsx's can.
import { require as tsxRequire } from 'tsx/cjs/api';
import ts from 'typescript';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const files = [
  'MessageInput',
  'EmptyChatMessageInput',
  'MessageInputActions/Attach',
  'MessageInputActions/AttachSmall',
  'MessageInputActions/ChatModelSelector',
  'MessageInputActions/ThinkingLevel',
  'MessageInputActions/VoiceInput',
];

test('chat input controls use core UI', () => {
  for (const file of files) {
    const source = readFileSync(`src/components/${file}.tsx`, 'utf8');
    assert.match(source, /from ['"]@agent-fabric\/core\/ui['"]/);
    assert.doesNotMatch(source, /<button\b|<textarea\b|<select\b|<input\b/);
  }
});

type ChatStub = {
  loading: boolean;
  files: unknown;
  fileIds: unknown;
  thinkingLevel: unknown;
  chatModelProvider?: unknown;
  sendMessage: (message: string) => number;
  sent: string[];
  setFiles?: (value: unknown) => void;
  setFileIds?: (value: unknown) => void;
  setThinkingLevel?: (value: unknown) => void;
  setChatModelProvider?: (value: unknown) => void;
  onTranscript?: (text: string) => void;
};

function load(
  file: string,
  chat: ChatStub,
): React.ComponentType {
  const source = readFileSync(`src/components/${file}.tsx`, 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const compiled = { exports: {} as { default: React.ComponentType } };
  new Function('require', 'module', 'exports', code)(
    (id: string) => {
      if (id === '@/lib/hooks/useChat') return { useChat: () => chat };
      if (id === './MessageInputActions/VoiceInput')
        return {
          __esModule: true,
          default: (props: { onTranscript: (text: string) => void }) => {
            chat.onTranscript = props.onTranscript;
            return null;
          },
        };
      if (id.startsWith('./MessageInputActions/'))
        return { __esModule: true, default: () => null };
      return id.startsWith('@/')
        ? tsxRequire(`${process.cwd()}/src/${id.slice(2)}`, import.meta.url)
        : require(id);
    },
    compiled,
    compiled.exports,
  );
  return compiled.exports.default;
}

async function mount(
  file: string,
  run: (
    document: Document,
    chat: ChatStub,
    render: () => Promise<void>,
  ) => Promise<void>,
) {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { url: 'http://localhost' },
  );
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Node: dom.window.Node,
    Element: dom.window.Element,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    KeyboardEvent: dom.window.KeyboardEvent,
    Event: dom.window.Event,
    File: dom.window.File,
    FormData: dom.window.FormData,
    HTMLSpanElement: dom.window.HTMLSpanElement,
    SVGElement: dom.window.SVGElement,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  const saved = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  const sent: string[] = [];
  const chat: ChatStub = {
    loading: false,
    files: [],
    fileIds: [],
    thinkingLevel: 'auto',
    sendMessage: (message: string) => sent.push(message),
    sent,
  };
  chat.setFiles = (value: unknown) => {
    chat.files = value;
  };
  chat.setFileIds = (value: unknown) => {
    chat.fileIds = value;
  };
  chat.setThinkingLevel = (value: unknown) => {
    chat.thinkingLevel = value;
  };
  chat.setChatModelProvider = (value: unknown) => {
    chat.chatModelProvider = value;
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    Response.json(
      String(url) === '/api/providers'
        ? {
            providers: [
              {
                id: 'provider',
                name: 'Provider',
                chatModels: [{ key: 'model', name: 'Model' }],
              },
            ],
          }
        : {
            files: [
              { fileId: 'file', fileName: 'note.txt', fileExtension: '.txt' },
            ],
          },
    );
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    const Component = load(file, chat);
    const render = async () => {
      await act(async () => root.render(React.createElement(Component)));
    };
    await render();
    await run(dom.window.document, chat, render);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
}

for (const file of ['MessageInput', 'EmptyChatMessageInput'])
  test(`${file}: Enter sends, Shift+Enter preserves draft, slash focuses`, async () => {
    await mount(file, async (document, chat) => {
      const textarea = document.querySelector('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(textarea, 'Question');
        textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
        textarea.dispatchEvent(new window.Event('change', { bubbles: true }));
      });
      await act(async () =>
        textarea.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Enter',
            shiftKey: true,
            bubbles: true,
          }),
        ),
      );
      assert.deepEqual(chat.sent, []);
      await act(async () =>
        textarea.dispatchEvent(
          new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        ),
      );
      assert.deepEqual(chat.sent, ['Question']);
      assert.equal(textarea.value, '');
      textarea.blur();
      await act(async () =>
        document.dispatchEvent(
          new window.KeyboardEvent('keydown', { key: '/', bubbles: true }),
        ),
      );
      assert.equal(document.activeElement, textarea);
    });
  });

for (const file of ['Attach', 'AttachSmall'])
  test(`${file}: upload and clear attachments`, async () => {
    await mount(
      `MessageInputActions/${file}`,
      async (document, chat, render) => {
        localStorage.setItem('embeddingModelProviderId', 'provider');
        localStorage.setItem('embeddingModelKey', 'embedding');
        const attachButton = document.querySelector(
          'button[aria-label="Attach files"]',
        ) as HTMLButtonElement;
        const input = document.querySelector(
          'input[type="file"]',
        ) as HTMLInputElement;
        assert.ok(attachButton);
        assert.ok(input);
        assert.equal(
          attachButton.contains(input),
          false,
          'hidden file input must be rendered beside the button',
        );
        let opened = 0;
        const originalClick = input.click;
        input.click = () => {
          opened += 1;
        };
        await act(async () => attachButton.click());
        assert.equal(opened, 1);
        input.click = originalClick;
        Object.defineProperty(input, 'files', {
          value: [new File(['note'], 'note.txt')],
        });
        await act(async () =>
          input.dispatchEvent(new window.Event('change', { bubbles: true })),
        );
        assert.deepEqual(chat.fileIds, ['file']);
        await render();
        await act(async () =>
          (
            document.querySelector(
              'button[aria-label="Attached files"]',
            ) as HTMLElement
          ).click(),
        );
        const add = [...document.querySelectorAll('button')].find((button) =>
          button.textContent?.includes('Add'),
        )!;
        const popoverInput = document.querySelector(
          'input[type="file"]',
        ) as HTMLInputElement;
        assert.ok(add);
        assert.ok(popoverInput);
        assert.equal(
          add.contains(popoverInput),
          false,
          'popover file input must be rendered beside the Add button',
        );
        let popoverOpened = 0;
        const originalPopoverClick = popoverInput.click;
        popoverInput.click = () => {
          popoverOpened += 1;
        };
        await act(async () => add.click());
        assert.equal(popoverOpened, 1);
        popoverInput.click = originalPopoverClick;
        const clear = [...document.querySelectorAll('button')].find((button) =>
          button.textContent?.includes('Clear'),
        )!;
        assert.ok(clear);
        await act(async () => clear.click());
        assert.deepEqual(chat.files, []);
        assert.deepEqual(chat.fileIds, []);
      },
    );
  });

test('model search and selection preserve provider and model keys', async () => {
  await mount(
    'MessageInputActions/ChatModelSelector',
    async (document, chat) => {
      await act(async () =>
        (
          document.querySelector(
            'button[aria-label="Choose model"]',
          ) as HTMLElement
        ).click(),
      );
      assert.ok(document.querySelector('input[aria-label="Search models"]'));
      const model = [...document.querySelectorAll('button')].find(
        (button) => button.textContent === 'Model',
      )!;
      await act(async () => model.click());
      assert.deepEqual(chat.chatModelProvider, {
        providerId: 'provider',
        key: 'model',
      });
      assert.equal(localStorage.getItem('chatModelKey'), 'model');
    },
  );
});

test('thinking level keeps slider and direct selection keyboard controls', async () => {
  await mount('MessageInputActions/ThinkingLevel', async (document, chat) => {
    await act(async () =>
      (
        document.querySelector(
          'button[aria-label="Thinking level"]',
        ) as HTMLElement
      ).click(),
    );
    assert.ok(
      document.querySelector(
        'input[type="range"][aria-label="Thinking level"]',
      ),
    );
    const high = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'High',
    )!;
    await act(async () => high.click());
    assert.equal(chat.thinkingLevel, 'high');
  });
});

// JSDOM has no layout: model scrollHeight as 20px per row plus 16px padding,
// never smaller than the `rows` attribute or an explicit pixel height.
function fakeLayout(textarea: HTMLTextAreaElement) {
  Object.defineProperty(textarea, 'scrollHeight', {
    configurable: true,
    get: () => {
      const lines = textarea.value
        .split('\n')
        .reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 40)), 0);
      return Math.max(
        Math.max(lines, textarea.rows) * 20 + 16,
        parseFloat(textarea.style.height) || 0,
      );
    },
  });
}

async function type(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(textarea, value);
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

const pressEnter = (textarea: HTMLTextAreaElement) =>
  act(async () => {
    textarea.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });

for (const file of ['MessageInput', 'EmptyChatMessageInput']) {
  test(`${file}: sending a 5-line message restores the initial height`, async () => {
    await mount(file, async (document) => {
      const textarea = document.querySelector('textarea')!;
      fakeLayout(textarea);
      // Establish the initial size under the fake layout.
      await type(textarea, 'a');
      await type(textarea, '');
      const initialHeight = textarea.style.height;
      const initialRows = textarea.rows;
      await type(textarea, '1\n2\n3\n4\n5');
      assert.equal(textarea.style.height, '116px');
      const form = document.querySelector('form')!;
      if (file === 'MessageInput')
        assert.match(form.className, /flex-col rounded-2xl/);
      await pressEnter(textarea);
      assert.equal(textarea.value, '');
      assert.equal(textarea.style.height, initialHeight);
      assert.equal(textarea.rows, initialRows);
      if (file === 'MessageInput')
        assert.match(form.className, /flex-row rounded-full/);
    });
  });

  test(`${file}: a long transcript grows the textarea`, async () => {
    await mount(file, async (document, chat) => {
      const textarea = document.querySelector('textarea')!;
      fakeLayout(textarea);
      await type(textarea, 'a');
      await type(textarea, '');
      const initialHeight = parseFloat(textarea.style.height);
      await act(async () => chat.onTranscript!('dictated words '.repeat(12)));
      assert.equal(textarea.style.height, '116px');
      assert.ok(116 > initialHeight);
      if (file === 'MessageInput')
        assert.match(
          document.querySelector('form')!.className,
          /flex-col rounded-2xl/,
        );
    });
  });
}

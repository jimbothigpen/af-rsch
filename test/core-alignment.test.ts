import assert from 'node:assert/strict';
import { createNavIconSvg } from '@agent-fabric/core/icons';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, test, vi } from 'vitest';
import ChartBlock from '../src/components/GenerativeUI/ChartBlock';

afterEach(() => vi.unstubAllGlobals());

async function render(element: React.ReactElement, stored: Record<string, string> = {}) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost' });
  for (const [key, value] of Object.entries(stored)) dom.window.localStorage.setItem(key, value);
  dom.window.matchMedia = (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof dom.window.matchMedia;
  for (const [name, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) vi.stubGlobal(name, value);
  const root = createRoot(dom.window.document.getElementById('root')!);
  await act(async () => root.render(element));
  return { dom, unmount: () => act(async () => root.unmount()) };
}

test("ChartBlock's title icon is rendered by core suite-icons", async () => {
  const { dom, unmount } = await render(
    React.createElement(ChartBlock, {
      data: {
        kind: 'chart',
        chartType: 'horizontal_bar',
        title: 'Heat',
        series: [{ name: 's', points: [{ label: 'a', value: 1 }] }],
      },
    }),
  );
  const expected = dom.window.document.createElement('span');
  expected.innerHTML = createNavIconSvg('graph');
  const icon = dom.window.document.querySelector('h4')!.previousElementSibling!;
  assert.equal(icon.innerHTML, expected.innerHTML);
  await unmount();
});

test('instrumentation register() installs core sigterm-drain in nodejs runtime', async () => {
  const prevRuntime = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = 'nodejs';
  vi.resetModules();
  const installDrain = vi.fn();
  vi.doMock('@agent-fabric/core/ops', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@agent-fabric/core/ops')>();
    return { ...actual, installDrain };
  });
  vi.doMock('../src/lib/db/client', () => ({
    assertRschHaTopology: () => {
      throw new Error('stop_after_drain');
    },
  }));
  try {
    const { register } = await import('../src/instrumentation');
    await assert.rejects(register(), /stop_after_drain/);
    assert.equal(installDrain.mock.calls.length, 1);
  } finally {
    vi.doUnmock('@agent-fabric/core/ops');
    vi.doUnmock('../src/lib/db/client');
    vi.resetModules();
    if (prevRuntime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = prevRuntime;
  }
});

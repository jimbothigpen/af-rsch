import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { toast } from '@agent-fabric/core/ui';
import SubagentBoard from '../src/components/GenerativeUI/SubagentBoard';
import ResearchPlanCard from '../src/components/GenerativeUI/ResearchPlanCard';

afterEach(() => {
  vi.restoreAllMocks();
});

const REFUSAL = { error: 'conflict', message: 'Job is no longer actively running' };

/** Renders the element, clicks the titled button, and returns the error toast texts. */
async function clickAndCollectToasts(
  element: React.ReactElement,
  title: string,
  body: Record<string, unknown>,
): Promise<unknown[]> {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json(body, { status: 409 }));
  const toastMock = vi.spyOn(toast, 'error').mockImplementation(() => '');
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => root.render(element));
    const button = dom.window.document.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
    assert.ok(button, `missing button "${title}"`);
    await act(async () => {
      button.click();
    });
    return toastMock.mock.calls.map((call) => call[0]);
  } finally {
    await act(async () => root.unmount());
    fetchMock.mockRestore();
    toastMock.mockRestore();
    dom.window.close();
  }
}

function board(status: 'running' | 'failed') {
  return React.createElement(SubagentBoard, {
    isLive: true,
    data: {
      kind: 'subagent_board',
      jobId: 'job_1',
      maxConcurrency: 1,
      subagents: [
        { id: 'a1', specialist: 'web_researcher', goal: 'g', status, modelRole: 'fast', stepsUsed: 0, pagesRead: 0, maxSteps: 3 },
      ],
    },
  });
}

const plan = React.createElement(ResearchPlanCard, {
  isLive: true,
  data: { kind: 'plan', jobId: 'job_1', title: 't', effort: 'deep', status: 'running', steps: [] },
});

for (const [name, element, title] of [
  ['SubagentBoard cancel', board('running'), 'Cancel subagent'],
  ['SubagentBoard retry', board('failed'), 'Retry subagent'],
  ['ResearchPlanCard stop', plan, 'Cancel research job'],
] as const) {
  test(`${name}: a refusal shows body.message, not the error code`, async () => {
    assert.deepEqual(await clickAndCollectToasts(element, title, REFUSAL), [REFUSAL.message]);
  });

  test(`${name}: a refusal without message falls back to body.error`, async () => {
    assert.deepEqual(
      await clickAndCollectToasts(element, title, { error: 'Control action failed' }),
      ['Control action failed'],
    );
  });
}

import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Every af- service has these parts, so none of them may be declared absent.
test('af-verify.json claims no noPlace for A2A, reranking, speech or OCR', () => {
  const verify = JSON.parse(
    fs.readFileSync(new URL('../af-verify.json', import.meta.url), 'utf8'),
  ) as { alignment?: { noPlace?: Record<string, string> } };
  const claimed = ['a2a-server', 'reranking', 'models-rerank', 'model-specialists'].filter(
    (id) => verify.alignment?.noPlace?.[id] !== undefined,
  );
  assert.deepEqual(claimed, []);
});

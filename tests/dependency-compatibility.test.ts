import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import officeParser from 'officeparser';
import UploadManager from '../src/lib/uploads/manager';
import TransformerEmbedding from '../src/lib/models/providers/transformers/transformerEmbedding';

const fixture = fs.readFileSync(
  path.join(process.cwd(), 'tests/fixtures/officeparser-synthetic.docx'),
);
const docxMime =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const expectedText = 'Office parser compatibility regression text.';

test('officeparser 8 produces plain text through upload and RAG extraction paths', async () => {
  const fixturePath = path.join(
    process.cwd(),
    'tests/fixtures/officeparser-synthetic.docx',
  );
  const parsed = await officeParser.parseOffice(fixturePath);
  assert.equal((await parsed.to('text')).value.trim(), expectedText);

  const manager = new UploadManager({
    embeddingModel: { embedText: async () => [[1]] } as any,
  });
  const chunks = await (manager as any).extractChunksAndEmbed(
    fixture,
    docxMime,
    'docx',
    'compatibility.docx',
  );
  assert.equal(chunks[0].content, expectedText);
});

test('RAG DOCX path uses officeparser 8 text conversion', () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), 'src/lib/rag/service.ts'),
    'utf8',
  );
  assert.match(source, /return \(await parsed\.to\('text'\)\)\.value;/);
});

test('transformers 4 feature extraction invocation remains compatible offline', async () => {
  const embedding = new TransformerEmbedding({ model: 'offline-test-model' });
  let received: unknown;
  (embedding as any).pipelinePromise = Promise.resolve(async (texts: string[], options: unknown) => {
    received = { texts, options };
    return { tolist: () => [[0.25, 0.75]] };
  });

  assert.deepEqual(await embedding.embedText(['offline input']), [[0.25, 0.75]]);
  assert.deepEqual(received, {
    texts: ['offline input'],
    options: { pooling: 'mean', normalize: true },
  });
});

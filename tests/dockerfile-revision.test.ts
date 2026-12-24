import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('ec47e2a5: every Dockerfile passes GIT_COMMIT into APP_REVISION in the final stage', () => {
  for (const name of ['Dockerfile', 'Dockerfile.full', 'Dockerfile.slim']) {
    const source = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
    const finalStage = source.split(/^FROM .*$/m).at(-1) as string;
    const lines = finalStage.split('\n').map((line) => line.trim());

    const arg = lines.indexOf('ARG GIT_COMMIT=');
    const env = lines.indexOf('ENV APP_REVISION=$GIT_COMMIT');
    assert.notEqual(arg, -1, `${name}: final stage lacks ARG GIT_COMMIT=`);
    assert.ok(env > arg, `${name}: final stage lacks ENV APP_REVISION=$GIT_COMMIT after the ARG`);
  }
});

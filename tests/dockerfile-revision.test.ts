import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('ec47e2a5: every Dockerfile passes BUILD_VERSION and GIT_COMMIT into the final stage', () => {
  for (const name of ['Dockerfile', 'Dockerfile.full', 'Dockerfile.slim']) {
    const source = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
    const finalStage = source.split(/^FROM .*$/m).at(-1) as string;
    const lines = finalStage.split('\n').map((line) => line.trim());

    for (const setting of ['BUILD_VERSION', 'GIT_COMMIT']) {
      const arg = lines.indexOf(`ARG ${setting}=`);
      const env = lines.findIndex((line) => line.includes(`${setting}=$${setting}`));
      assert.notEqual(arg, -1, `${name}: final stage lacks ARG ${setting}=`);
      assert.ok(env > arg, `${name}: final stage lacks ${setting}=$${setting} after the ARG`);
    }
  }
});

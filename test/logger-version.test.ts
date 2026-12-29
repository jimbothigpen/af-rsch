import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test('every log record carries the service version', async () => {
  vi.stubEnv('SERVICE_VERSION', '9.8.7-test');
  vi.resetModules();
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });

  const { logger } = await import('../src/lib/logger');
  logger.error('parent');
  logger.child({ step: 'x' }).error('child');

  assert.deepEqual(
    lines.map((line) => JSON.parse(line).version),
    ['9.8.7-test', '9.8.7-test'],
  );
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, test, vi } from 'vitest';
import { createDbConfigStore } from '@agent-fabric/core/config';

const { rootTmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const rootTmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'af-rsch-983-config-guard-'),
  );
  process.env.DATA_DIR = rootTmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  process.env.AUTH_MODE = 'open-dev';
  process.env.OIDC_ENABLED = 'false';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.APP_ENCRYPTION_KEY = 'config-migration-guard-test-key-012345';
  return { rootTmpDir };
});

import configManager from '../src/lib/config';
import { closeDbConnections, getCoreDbClient } from '../src/lib/db/client';
import { resetMigrationsState } from '../src/lib/db/migrate';
import { logger } from '../src/lib/logger';

afterEach(() => {
  vi.restoreAllMocks();
});

async function setupCaseDir(name: string): Promise<{
  caseDir: string;
  dataDir: string;
  configPath: string;
}> {
  await closeDbConnections();
  resetMigrationsState();

  const caseDir = path.join(rootTmpDir, name);
  const dataDir = path.join(caseDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(dataDir, 'config.json');

  process.env.DATA_DIR = caseDir;
  configManager.configPath = configPath;
  (configManager as unknown as { loaded: boolean }).loaded = false;

  return { caseDir, dataDir, configPath };
}

async function assertUntouchedAndNotPersisted(
  dataDir: string,
  configPath: string,
  expectedContent: string,
) {
  assert.equal(fs.existsSync(configPath), true, 'config.json must still exist');
  assert.equal(
    fs.readFileSync(configPath, 'utf-8'),
    expectedContent,
    'config.json contents must be untouched',
  );

  const retired = fs
    .readdirSync(dataDir)
    .filter((entry) => entry.startsWith('config.json.before-core'));
  assert.deepEqual(retired, [], 'config.json must not be retired to .before-core');

  const rows = await createDbConfigStore(getCoreDbClient()).loadAll();
  assert.deepEqual(
    rows,
    [],
    'persist() must not write any settings rows when config.json fails to load',
  );
}

afterAll(async () => {
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(rootTmpDir, { recursive: true, force: true });
});

test('empty data/config.json refuses to migrate, logs error, and is never retired or overwritten', async () => {
  const { dataDir, configPath } = await setupCaseDir('empty');
  fs.writeFileSync(configPath, '', 'utf-8');

  const errorSpy = vi.spyOn(logger, 'error');

  await configManager.hydrateFromDatabase(true);

  assert.equal(errorSpy.mock.calls.length >= 1, true, 'logger.error should be called');
  await assertUntouchedAndNotPersisted(dataDir, configPath, '');

  await assert.rejects(
    () => configManager.updateConfig('preferences.theme', 'light'),
    (err: unknown) => err instanceof SyntaxError,
  );
  await assertUntouchedAndNotPersisted(dataDir, configPath, '');
});

test('truncated data/config.json refuses to migrate, logs error, and is never retired or overwritten', async () => {
  const { dataDir, configPath } = await setupCaseDir('truncated');
  const truncated = '{"version": 1, "setupComplete":';
  fs.writeFileSync(configPath, truncated, 'utf-8');

  const errorSpy = vi.spyOn(logger, 'error');

  await configManager.hydrateFromDatabase(true);

  assert.equal(errorSpy.mock.calls.length >= 1, true, 'logger.error should be called');
  await assertUntouchedAndNotPersisted(dataDir, configPath, truncated);

  await assert.rejects(
    () => configManager.updateConfig('preferences.theme', 'light'),
    (err: unknown) => err instanceof SyntaxError,
  );
  await assertUntouchedAndNotPersisted(dataDir, configPath, truncated);
});

test('unreadable data/config.json refuses to migrate, logs error, and is never retired or overwritten', async () => {
  const { dataDir, configPath } = await setupCaseDir('unreadable');
  const originalContent = '{"version": 1, "setupComplete": true}';
  fs.writeFileSync(configPath, originalContent, 'utf-8');

  const errorSpy = vi.spyOn(logger, 'error');
  const origReadFileSync = fs.readFileSync;
  let blockRead = true;
  vi.spyOn(fs, 'readFileSync').mockImplementation((filePath: fs.PathOrFileDescriptor, options?: unknown) => {
      if (blockRead && filePath === configPath) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origReadFileSync(filePath, options as Parameters<typeof fs.readFileSync>[1]);
    });

  await configManager.hydrateFromDatabase(true);

  assert.equal(errorSpy.mock.calls.length >= 1, true, 'logger.error should be called');
  blockRead = false;
  await assertUntouchedAndNotPersisted(dataDir, configPath, originalContent);

  blockRead = true;
  await assert.rejects(
    () => configManager.updateConfig('preferences.theme', 'light'),
    (err: unknown) => (err as NodeJS.ErrnoException).code === 'EACCES',
  );
  blockRead = false;
  await assertUntouchedAndNotPersisted(dataDir, configPath, originalContent);
});

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const spies = vi.hoisted(() => ({ resolve: vi.fn() }));

vi.mock('@agent-fabric/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-fabric/core/config')>();
  spies.resolve.mockImplementation(actual.resolveBootstrapPath);
  return {
    ...actual,
    resolveBootstrapPath: spies.resolve,
  };
});

import {
  getBootstrapConfig,
  getBootstrapConfigPath,
  getDbInfraStore,
  hydrateInfraConfig,
} from '../src/lib/config/bootstrap';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState } from '../src/lib/db/migrate';
import { logger } from '../src/lib/logger';

const saved = { ...process.env };
let dir: string;
let file: string;

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(AF_BOOTSTRAP_PATH|APP_ENCRYPTION_KEY|INFRA_CONFIG_LOCKED|DB_|DATABASE_|REDIS_|S3_)/.test(key)) {
      delete process.env[key];
    }
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-bootstrap-core-'));
  process.env.DATA_DIR = dir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.APP_ENCRYPTION_KEY = 'bootstrap-core-test-key-0123456789abcdef';
  file = path.join(dir, 'data', 'bootstrap.json');
  vi.clearAllMocks();
});

afterEach(async () => {
  await closeDbConnections();
  resetMigrationsState();
  vi.restoreAllMocks();
  process.env = { ...saved };
  getBootstrapConfig(true);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('bootstrap config and db infra store handling', () => {
  test('resolves the DATA_DIR path through core, ignoring AF_BOOTSTRAP_PATH', () => {
    process.env.AF_BOOTSTRAP_PATH = path.join(dir, 'other.json');
    expect(getBootstrapConfigPath()).toBe(file);
    expect(spies.resolve).toHaveBeenCalledWith({ path: file });
  });

  test('saves through createDbInfraStore with encrypted secrets and hydrates config', async () => {
    await getDbInfraStore().save({
      s3: { secretKey: 'clear-s3-secret', bucket: 'b1' },
    });
    expect(fs.existsSync(file)).toBe(false);
    const config = await hydrateInfraConfig();
    expect(config.s3).toMatchObject({ secretKey: 'clear-s3-secret', bucket: 'b1' });
  });

  test('an invalid bootstrap.json falls back to env seeds and logs warning without file content', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"s3": {"secretKey": leaked-secret');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const config = await hydrateInfraConfig();
    expect(config.s3.bucket).toBe('af-rsch');
    expect(warn).toHaveBeenCalledWith(
      'Failed to import bootstrap.json into database',
      expect.objectContaining({ errorKind: expect.any(String) }),
    );
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain('leaked-secret');
  });
});

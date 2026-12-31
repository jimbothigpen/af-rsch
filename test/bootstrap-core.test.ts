import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const spies = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn(), resolve: vi.fn() }));

vi.mock('@agent-fabric/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-fabric/core/config')>();
  spies.load.mockImplementation(actual.loadBootstrapConfig);
  spies.save.mockImplementation(actual.saveBootstrapConfig);
  spies.resolve.mockImplementation(actual.resolveBootstrapPath);
  return {
    ...actual,
    loadBootstrapConfig: spies.load,
    saveBootstrapConfig: spies.save,
    resolveBootstrapPath: spies.resolve,
  };
});

import {
  getBootstrapConfig,
  getBootstrapConfigPath,
  saveBootstrapConfig,
} from '../src/lib/config/bootstrap';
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
  process.env.APP_ENCRYPTION_KEY = 'bootstrap-core-test-key-0123456789abcdef';
  file = path.join(dir, 'data', 'bootstrap.json');
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('bootstrap config file handling', () => {
  test('resolves the DATA_DIR path through core, ignoring AF_BOOTSTRAP_PATH', () => {
    process.env.AF_BOOTSTRAP_PATH = path.join(dir, 'other.json');
    expect(getBootstrapConfigPath()).toBe(file);
    expect(spies.resolve).toHaveBeenCalledWith({ path: file });
  });

  test('saves through core: owner-only file, secrets encrypted, service fields kept', () => {
    saveBootstrapConfig({ s3: { secretKey: 'clear-s3-secret', bucket: 'b1' } as never });
    expect(spies.save).toHaveBeenCalledWith(expect.anything(), { path: file });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('clear-s3-secret');
    const config = getBootstrapConfig(true);
    expect(spies.load).toHaveBeenCalledWith({ path: file });
    expect(config.s3).toMatchObject({ secretKey: 'clear-s3-secret', bucket: 'b1' });
  });

  test('an invalid file falls back to env seeds and logs no file content', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"s3": {"secretKey": leaked-secret');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    expect(getBootstrapConfig(true).s3.bucket).toBe('af-rsch');
    expect(spies.load).toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      'Failed to parse bootstrap config, using env seeds',
      { filePath: file, errorKind: 'SyntaxError' },
    );
  });
});

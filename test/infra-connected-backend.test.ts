import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test, vi } from 'vitest';

const { tmpDir } = vi.hoisted(() => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-connected-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  return { tmpDir };
});

import configManager from '../src/lib/config';
import { getBootstrapConfig, hydrateInfraConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections, getCoreDbClient, getDbBackend } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

for (const locked of [false, true]) {
  test(`hydration preserves connected database settings (locked=${locked})`, async () => {
    await runMigrations();
    const started = structuredClone(getBootstrapConfig());
    assert.equal(getCoreDbClient().backend, 'sqlite');
    const previous = { ...process.env };
    try {
      process.env.DB_BACKEND = 'postgres';
      process.env.DATABASE_URL = 'postgresql://changed.invalid/other';
      process.env.DB_HOST = 'changed.invalid';
      process.env.DB_NAME = 'other';
      process.env.INFRA_CONFIG_LOCKED = String(locked);
      await hydrateInfraConfig();
      assert.equal(getDbBackend(), getCoreDbClient().backend);
      assert.equal(getBootstrapConfig().dbBackend, started.dbBackend);
      assert.deepEqual(getBootstrapConfig().postgres, started.postgres);
      await configManager.hydrateFromDatabase(true);
      assert.equal(configManager.loadFailed, false);
      assert.equal(getDbBackend(), getCoreDbClient().backend);
      assert.deepEqual(getBootstrapConfig().postgres, started.postgres);
    } finally {
      process.env = previous;
    }
  });
}

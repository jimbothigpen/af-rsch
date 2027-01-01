import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const repoRoot = process.cwd();
const repoImport = (rel: string) => pathToFileURL(path.join(repoRoot, rel)).href;

test('DATA_DIR: SQLite database, uploads, blobs, and bootstrap config land below DATA_DIR', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-datadir-'));
  try {
    // Run in a fresh Node process so module-level DATA_DIR bindings (e.g.
    // UploadManager.uploadsDir) and DB singletons pick up the isolated DATA_DIR
    // without copying drizzle/ into DATA_DIR (matching container layout where
    // WORKDIR is /app and DATA_DIR is /data).
    const script = `
      import fs from 'node:fs';
      import path from 'node:path';
      import assert from 'node:assert/strict';
      import { connectDb, getCoreDbClient } from ${JSON.stringify(repoImport('src/lib/db/client.ts'))};
      import { runMigrations } from ${JSON.stringify(repoImport('src/lib/db/migrate.ts'))};
      import { getBootstrapConfigPath } from ${JSON.stringify(repoImport('src/lib/config/bootstrap.ts'))};
      import { getBlobStorage } from ${JSON.stringify(repoImport('src/lib/storage/index.ts'))};
      import UploadManagerMod from ${JSON.stringify(repoImport('src/lib/uploads/manager.ts'))};

      const UploadManager = UploadManagerMod.default ?? UploadManagerMod;
      const embeddingModel = {
        embedText: async (texts) => texts.map(() => [0.1, 0.2]),
        embedChunks: async (chunks) => chunks.map(() => [0.1, 0.2]),
      };

      const dataDir = process.env.DATA_DIR;
      assert.equal(getBootstrapConfigPath(), path.join(dataDir, 'data', 'bootstrap.json'));
      assert.equal(UploadManager.uploadsDir, path.join(dataDir, 'data', 'uploads'));

      await runMigrations();
      await connectDb();
      const coreDb = getCoreDbClient();
      const sqlitePath = path.join(dataDir, 'data', 'db.sqlite');
      assert.equal(fs.existsSync(sqlitePath), true, 'expected SQLite file at DATA_DIR/data/db.sqlite');

      const drizzleRows = coreDb.sqlite.prepare("SELECT id FROM ran_migrations WHERE id LIKE 'af_rsch_schema_drizzle_%'").all();
      assert.equal(drizzleRows.length >= 3, true, 'expected drizzle SQL migrations to run from WORKDIR/drizzle');

      const manager = new UploadManager({ embeddingModel });
      const file = new File(['hello data dir'], 'note.txt', { type: 'text/plain' });
      const [uploaded] = await manager.processFiles([file]);
      assert.ok(uploaded?.fileId, 'expected processFiles to return fileId');

      const rows = coreDb.sqlite.prepare('SELECT local_path AS localPath FROM upload_files WHERE id = ? OR external_id = ?').all(uploaded.fileId, uploaded.fileId);
      assert.equal(rows.length, 1);
      const blobRoot = path.join(dataDir, 'data', 'blobs');
      assert.equal(fs.existsSync(blobRoot), true, 'expected blobs directory under DATA_DIR/data/blobs');
      assert.ok(rows[0].localPath, 'expected localPath to be recorded');
      assert.equal(
        fs.existsSync(path.join(blobRoot, rows[0].localPath)),
        true,
        'expected uploaded blob to land under DATA_DIR/data/blobs',
      );
      await coreDb.close();
    `;
    const scriptPath = path.join(dataDir, 'verify-datadir.mts');
    fs.writeFileSync(scriptPath, script);

    execFileSync(process.execPath, ['--import', 'tsx', scriptPath], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        DB_BACKEND: 'sqlite',
        APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Container files use /app with data/uploads and no /data volume or DATA_DIR', () => {
  const legacyPath = '/home/' + 'af-rsch';
  for (const file of ['Dockerfile', 'Dockerfile.full', 'Dockerfile.slim']) {
    const content = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    assert.equal(content.includes(legacyPath), false, `${file} must not reference legacy home path`);
    assert.match(content, /WORKDIR\s+\/app/);
    assert.doesNotMatch(content, /DATA_DIR=\/data/);
    assert.doesNotMatch(content, /^\s*(?:ONBUILD\s+)?VOLUME\b/im);
    assert.match(content, /data\/uploads/);
    assert.match(content, /ENTRYPOINT\s+\["\/entrypoint\.sh"\]/);
  }

  const compose = fs.readFileSync(path.join(repoRoot, 'compose.yaml'), 'utf8');
  assert.equal(compose.includes(legacyPath), false, 'compose.yaml must not reference legacy home path');
  assert.doesNotMatch(compose, /af_rsch_data:\/data\/data/);
  assert.doesNotMatch(compose, /af_rsch_uploads:\/data\/data\/uploads/);
  assert.doesNotMatch(compose, /DATA_DIR/);
});

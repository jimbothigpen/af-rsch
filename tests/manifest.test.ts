import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createManifest } from '@agent-fabric/core/icons';
import manifest from '../src/app/manifest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const LEGACY_MANIFEST_PATH = ['/manifest', '.json'].join('');
const LEGACY_PUBLIC_MANIFEST = ['public/manifest', '.json'].join('');

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test('src/app/manifest.ts derives manifest from core createManifest and keeps name, icons, and start_url', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'src/app/manifest.ts'), 'utf8');
  assert.match(source, /createManifest/);

  const coreBase = createManifest('af-rsch', {
    name: 'af-rsch - Agent Fabric Research',
    shortName: 'af-rsch',
    startUrl: '/',
  });
  const result = manifest();

  assert.equal(result.name, 'af-rsch - Agent Fabric Research');
  assert.equal(result.short_name, 'af-rsch');
  assert.equal(result.start_url, '/');
  assert.equal(result.display, coreBase.display);
  assert.equal(result.background_color, coreBase.background_color);
  assert.equal(result.theme_color, coreBase.theme_color);

  const iconSrcs = (result.icons ?? []).map((icon) => icon.src);
  assert.deepEqual(iconSrcs, ['/favicon.svg', '/icons/icon-192.png', '/icons/icon-512.png']);
});

test('legacy public manifest is removed and layout/sw point to /manifest.webmanifest', () => {
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, LEGACY_PUBLIC_MANIFEST)),
    false,
    'legacy public manifest file must be deleted',
  );

  const layoutSource = fs.readFileSync(path.join(REPO_ROOT, 'src/app/layout.tsx'), 'utf8');
  assert.match(layoutSource, /manifest:\s*['"]\/manifest\.webmanifest['"]/);
  assert.equal(layoutSource.includes(LEGACY_MANIFEST_PATH), false);

  const swSource = fs.readFileSync(path.join(REPO_ROOT, 'public/sw.js'), 'utf8');
  assert.match(swSource, /const CACHE_NAME = ['"]af-rsch-pwa-v2['"]/);
  assert.ok(swSource.includes("'/manifest.webmanifest'"));
  assert.equal(swSource.includes(LEGACY_MANIFEST_PATH), false);
});

test('nothing in src, public, or tests references legacy manifest path', () => {
  const roots = ['src', 'public', 'tests'].map((dir) => path.join(REPO_ROOT, dir));
  const offenders: string[] = [];

  for (const root of roots) {
    for (const file of collectFiles(root)) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes(LEGACY_MANIFEST_PATH) || content.includes(LEGACY_PUBLIC_MANIFEST)) {
        offenders.push(path.relative(REPO_ROOT, file));
      }
    }
  }

  assert.deepEqual(offenders, []);
});

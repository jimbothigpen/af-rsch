import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIconPngSet, createIconSvg } from '@agent-fabric/core/icons';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const publicDir = path.join(repoRoot, 'public');
const iconsDir = path.join(publicDir, 'icons');

fs.mkdirSync(iconsDir, { recursive: true });
fs.writeFileSync(path.join(publicDir, 'icon.svg'), createIconSvg('af-rsch'), 'utf8');

for (const [filename, png] of Object.entries(createIconPngSet())) {
  fs.writeFileSync(path.join(iconsDir, filename), png);
}

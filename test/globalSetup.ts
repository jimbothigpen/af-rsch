import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * F26 drives a real browser. The scraper launches a configured path or
 * /usr/bin/chromium when present; otherwise this installs Playwright's headless
 * shell, which returns at once when it is already there.
 */
export default function setup(): void {
  if (
    process.env.AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    process.env.AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH_FILE ||
    fs.existsSync('/usr/bin/chromium')
  ) {
    return;
  }
  const require = createRequire(import.meta.url);
  const cli = path.join(path.dirname(require.resolve('playwright/package.json')), 'cli.js');
  try {
    execFileSync(process.execPath, [cli, 'install', '--only-shell', 'chromium'], {
      stdio: 'inherit',
      timeout: 600_000,
    });
  } catch (error) {
    // Let the rest of the suite run offline; F26 reports the missing browser.
    console.warn('Chromium install failed:', error);
  }
}

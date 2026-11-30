import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('..', import.meta.url));

// A checkout of a small project that is tested with ShoTest: a config and a
// test of its own, unless `files` (contents by path) has others.
export function checkout(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotest-checkout-'));
  files = {
    '.gitignore': 'node_modules\ntest-results\n',
    'package.json': '{ "type": "module" }\n',
    'playwright.config.js': `import { defineConfig } from 'shotest';
export default defineConfig({ testDir: 'tests', use: { screenshot: 'off' } });
`,
    'tests/hello.spec.js': `import { test, expect } from 'shotest';
test('hello', async ({ page }) => {
  await page.setContent('<h1>Hello</h1>');
  await expect(page.getByText('Hello')).toBeVisible();
});
`,
    ...files,
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.symlinkSync(root, path.join(dir, 'node_modules', 'shotest'));
  fs.symlinkSync(path.join(root, 'node_modules', '@playwright'), path.join(dir, 'node_modules', '@playwright'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

// A shotest command there, natively: `test` runs in the browser this test
// itself runs in.
export function shotest(dir, cache, command) {
  const { SHOTEST_RUN_ALL, ...env } = process.env;
  return execFileSync(process.execPath, [path.join(root, 'build', 'cli.js'), command, '--no-container'], {
    cwd: dir,
    encoding: 'utf-8',
    env: { ...env, SHOTEST_CACHE_DIR: cache },
  });
}

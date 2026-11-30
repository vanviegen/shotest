import { expect, test } from 'shotest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkout, shotest } from './checkout.js';

// The test's record and its screenshots, by file name.
function results(dir) {
  const resultsDir = path.join(dir, 'test-results');
  return Object.fromEntries(fs.readdirSync(resultsDir)
    .filter((file) => /^[^.].*\.(json|png)$/.test(file))
    .map((file) => [file, fs.readFileSync(path.join(resultsDir, file)).toString('base64')]));
}

test('a test that passed on a source tree is not run again, in another checkout either', () => {
  test.setTimeout(60_000);
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'shotest-cache-'));
  const first = checkout();
  expect(shotest(first, cache, 'test')).toContain('1 passed');
  expect(Object.keys(results(first))).toHaveLength(2);

  const second = checkout();
  expect(shotest(second, cache, 'test')).toContain('1 skipped');
  expect(results(second)).toEqual(results(first));
  // Testing leaves the files git tracks alone.
  expect(fs.existsSync(path.join(second, 'test-accepted'))).toBe(false);

  // Restoring ahead of a run tells which spec files still need one.
  const third = checkout();
  expect(shotest(third, cache, 'restore')).toBe('');
  expect(results(third)).toEqual(results(first));
  fs.appendFileSync(path.join(third, 'tests', 'hello.spec.js'), '// changed\n');
  expect(shotest(third, cache, 'restore')).toBe('tests/hello.spec.js\n');

  for (const dir of [cache, first, second, third]) fs.rmSync(dir, { recursive: true, force: true });
});

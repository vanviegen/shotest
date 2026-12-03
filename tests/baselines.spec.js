import { expect, test } from 'shotest';
import fs from 'node:fs';
import path from 'node:path';
import { checkout, shotest } from './checkout.js';

test('baselines that 2.13 stored in regions are deleted, parts and all', () => {
  const part = '0123456789abcdef';
  const dir = checkout({
    'test-accepted/hello-spec-hello-00000000.json': JSON.stringify({ version: 4, file: 'tests/hello.spec.js', title: 'hello',
      steps: [{ image: 'fedcba9876543210', regions: [{ name: 'main', image: part, x: 0, y: 0, width: 1, height: 1 }] }] }),
    [`test-accepted/${part}.webp`]: '',
  });
  shotest(dir, dir, 'gc');
  expect(fs.readdirSync(path.join(dir, 'test-accepted'))).toEqual([]);
  fs.rmSync(dir, { recursive: true, force: true });
});

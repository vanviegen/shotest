import { expect, test } from 'shotest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkout, root, shotest } from './checkout.js';
import { test as reviewTest } from './review-app.js';

const { composePixels, decodePixels, hashPixels } = await import(path.join(root, 'build', 'hash.js'));

// Two pages with the same header and menu, and one with neither.
const spec = `import { test, expect } from 'shotest';
const layout = (text) => \`<style>body { margin: 0 } header { height: 40px; background: navy }
  nav { position: fixed; top: 40px; bottom: 0; width: 100px; background: teal }</style>
  <header></header><nav></nav><main style="margin-left: 100px">\${text}</main>\`;
for (const text of ['One', 'Two']) {
  test(text, async ({ page }) => {
    await page.setContent(layout(text));
    await expect(page.getByText(text)).toBeVisible();
  });
}
test('bare', async ({ page }) => {
  await page.setContent('<p>Bare</p>');
  await expect(page.getByText('Bare')).toBeVisible();
});
`;

const config = `import { defineConfig } from 'shotest';
export default defineConfig({ testDir: 'tests', use: { screenshot: 'off', regions: [
  { name: 'header', selector: 'header', side: 'top' },
  { name: 'menu', selector: 'nav', side: 'left' },
] } });
`;

test('screenshots are stored in regions, which shared parts share', async () => {
  test.setTimeout(60_000);
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'shotest-cache-'));
  const dir = checkout({ 'playwright.config.js': config, 'tests/hello.spec.js': spec });
  expect(shotest(dir, cache, 'test')).toContain('3 passed');

  const results = path.join(dir, 'test-results');
  const step = (title) => {
    const file = fs.readdirSync(results).find((file) => file.endsWith('.json') && file.includes(title.toLowerCase()));
    return JSON.parse(fs.readFileSync(path.join(results, file), 'utf-8')).steps[0];
  };
  const [one, two, bare] = ['One', 'Two', 'bare'].map(step);

  expect(one.regions.map(({ name, x, y, width, height }) => ({ name, x, y, width, height }))).toEqual([
    { name: 'header', x: 0, y: 0, width: 1280, height: 40 },
    { name: 'menu', x: 0, y: 40, width: 100, height: 680 },
    { name: 'main', x: 100, y: 40, width: 1180, height: 680 },
  ]);
  expect(two.regions.map((region) => region.image).slice(0, 2)).toEqual(one.regions.map((region) => region.image).slice(0, 2));
  expect(two.regions[2].image).not.toBe(one.regions[2].image);

  // Only the parts are stored, and together they are the screenshot.
  for (const { image, regions } of [one, two]) {
    expect(fs.existsSync(path.join(results, image + '.png'))).toBe(false);
    const tiles = await Promise.all(regions.map(async (region) => ({ ...region, pixels: await decodePixels(path.join(results, region.image + '.png')) })));
    expect(hashPixels(composePixels(tiles))).toBe(image);
  }

  // A page that has none of the regions is stored whole.
  expect(bare.regions).toBeUndefined();
  expect(fs.existsSync(path.join(results, bare.image + '.png'))).toBe(true);

  for (const removed of [cache, dir]) fs.rmSync(removed, { recursive: true, force: true });
});

const readRecord = (dir, title) => JSON.parse(fs.readFileSync(path.join(dir,
  fs.readdirSync(dir).find((file) => file.startsWith(`hello-spec-${title.toLowerCase()}-`) && file.endsWith('.json'))), 'utf-8'));

// A review of a project of `config` whose one spec file was `before` when its
// baseline was taken, and is `after` now.
const reviewOf = (before, after) => reviewTest.extend({
  reviewDir: async ({}, use) => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'shotest-cache-'));
    const dir = checkout({ 'playwright.config.js': config, 'tests/hello.spec.js': before });
    shotest(dir, cache, 'test');
    fs.cpSync(path.join(dir, 'test-results'), path.join(dir, 'test-accepted'), {
      recursive: true,
      filter: (source) => !path.basename(source).startsWith('.') && !/\.html$/.test(source),
    });
    fs.writeFileSync(path.join(dir, 'tests', 'hello.spec.js'), after);
    shotest(dir, cache, 'test');
    fs.rmSync(cache, { recursive: true, force: true });
    await use(dir);
  },
});

// A shop: three pages for its customers and two for its admins, each part
// with a header and a menu of its own. Every page has two screenshots: before
// and after pressing its button. The options change its looks between runs.
const shop = ({ color = '#1f3a8a', menu = ['Home', 'Orders', 'Settings'], orders = 'You have no open orders.' } = {}) => {
  const style = `<style>
    body { margin: 0; font: 15px/1.5 sans-serif; color: #222 }
    header { display: flex; justify-content: space-between; align-items: center; height: 48px; padding: 0 20px; box-sizing: border-box; background: ${color}; color: white }
    header strong { font-size: 18px }
    nav { position: fixed; top: 48px; bottom: 0; width: 160px; padding: 12px 20px; box-sizing: border-box; background: #eef1f8 }
    nav a { display: block; padding: 6px 0; color: #1f3a8a; text-decoration: none }
    main { margin-left: 160px; padding: 12px 32px }
    button { padding: 6px 14px }
  </style>`;
  const part = (name, items) => `${style}<header><strong>${name}</strong><span>Signed in as Alex</span></header>`
    + `<nav>${items.map((item) => `<a href="#">${item}</a>`).join('')}</nav>`;
  const customer = part('Shop', menu);
  const admin = part('Shop admin', ['Users', 'Reports']);
  const pages = [
    ['Home', customer, 'Welcome back, Alex! Three new products arrived this week.', 'Show products'],
    ['Orders', customer, orders, 'Refresh'],
    ['Settings', customer, 'Choose how we reach you about your orders.', 'Save'],
    ['Users', admin, 'There are 3 users, of whom 1 is an admin.', 'Invite a user'],
    ['Reports', admin, 'Sales are up 12% on last month.', 'Download'],
  ];
  return `import { test, expect } from 'shotest';
for (const [title, layout, text, action] of ${JSON.stringify(pages)}) {
  test(title, async ({ page }) => {
    await page.setContent(layout + '<main><h1>' + title + '</h1><p>' + text + '</p><button onclick="this.disabled = true">' + action + '</button></main>');
    await page.getByRole('button', { name: action }).click();
    await expect(page.getByRole('button', { name: action })).toBeDisabled();
  });
}
`;
};

const testPath = (title) => '/test/' + Buffer.from(JSON.stringify(['tests/hello.spec.js', title])).toString('base64url');

// Both headers changed color, keeping their text, and the orders page has
// news as well.
const headerReview = reviewOf(shop(), shop({ color: '#0f766e', orders: 'Your order #1042 is on its way.' }));

headerReview('header changes are accepted in every screenshot that has them', async ({ page, review }) => {
  test.setTimeout(60_000);
  await page.goto('/');
  await expect(page.getByText('Start reviewing (5)')).toBeVisible();
  // One change per header, each in every screenshot of its pages.
  await expect(page.getByText(/^in \d+ screenshots? of \d+ tests?$/)).toHaveText(['in 6 screenshots of 3 tests', 'in 4 screenshots of 2 tests']);
  await page.getByRole('button', { name: 'Accept', exact: true }).first().click();
  await expect(page.getByText('Start reviewing (3)')).toBeVisible();
  await page.getByRole('button', { name: 'Accept', exact: true }).click();

  // That is all that changed, but on the orders page.
  await page.getByText('Start reviewing (1)').click();
  await expect(page.getByRole('heading', { name: 'Orders' })).toBeVisible();
  await expect(page.getByText('header accepted')).toHaveCount(2);
  await page.goto(testPath('Users'));
  await expect(page.getByText('its changes are accepted on the overview')).toBeVisible();

  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Review applied')).toBeVisible();
  expect(await review.exited).toBe(1);

  // The other tests take their new screenshots; the orders page keeps its old
  // ones, but for the header.
  const results = path.join(review.dir, 'test-results');
  for (const title of ['Home', 'Settings', 'Users', 'Reports']) {
    expect(readRecord(review.accepted, title).steps.map((step) => step.image)).toEqual(readRecord(results, title).steps.map((step) => step.image));
  }
  const current = readRecord(results, 'Orders').steps;
  for (const [i, { image, regions }] of readRecord(review.accepted, 'Orders').steps.entries()) {
    const [header, menu, main] = regions;
    expect([header.image, menu.image]).toEqual(current[i].regions.slice(0, 2).map((region) => region.image));
    expect(main.image).not.toBe(current[i].regions[2].image);
    const tiles = await Promise.all(regions.map(async (region) => {
      const file = fs.readdirSync(review.accepted).find((file) => file.startsWith(region.image + '.'));
      return { ...region, pixels: await decodePixels(path.join(review.accepted, file)) };
    }));
    expect(hashPixels(composePixels(tiles))).toBe(image);
  }
});

// The customers' menu got an item: every screenshot of their pages changed,
// in the menu alone.
const menuReview = reviewOf(shop(), shop({ menu: ['Home', 'Orders', 'Invoices', 'Settings'] }));

menuReview('a changed menu is accepted once, rather than in every test', async ({ page, review }) => {
  test.setTimeout(60_000);
  await page.goto('/');
  await expect(page.getByText('Start reviewing (3)')).toBeVisible();
  // One change to decide on, shown before and after.
  await expect(page.getByText(/^in \d+ screenshots? of \d+ tests?$/)).toHaveText(['in 6 screenshots of 3 tests']);
  await expect(page.getByText('menu', { exact: true })).toBeVisible();
  // The box below it, scrolled into view, brings the change into view whole.
  await expect(page.getByText('Keyboard shortcuts')).toBeVisible();
  await page.getByRole('button', { name: 'Accept', exact: true }).click();

  // That leaves nothing to review.
  await expect(page.getByText('Every change is decided on')).toBeVisible();
  await page.goto(testPath('Orders'));
  await expect(page.getByText('its changes are accepted on the overview')).toBeVisible();
  await expect(page.getByText('menu accepted')).toHaveCount(2);

  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Review applied')).toBeVisible();
  expect(await review.exited).toBe(0);

  // Every test takes its new screenshots, all sharing the one new menu.
  const results = path.join(review.dir, 'test-results');
  const menus = new Set();
  for (const title of ['Home', 'Orders', 'Settings']) {
    const { steps } = readRecord(review.accepted, title);
    expect(steps.map((step) => step.image)).toEqual(readRecord(results, title).steps.map((step) => step.image));
    for (const step of steps) menus.add(step.regions.find((region) => region.name === 'menu').image);
  }
  expect(menus.size).toBe(1);
});

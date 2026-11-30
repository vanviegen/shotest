import { defineConfig } from 'shotest';

// Every test runs against a review server of its own: see tests/review-app.js.
export default defineConfig({
  testDir: './tests',
  testIgnore: 'review-fixture/**',
  timeout: 20000,
  workers: 1,
  retries: 0,
  use: {
    viewport: { width: 1000, height: 700 },
    screenshot: 'off',
    headless: true,
    // The review app's top bar and test list, stored once for the many
    // screenshots that share them.
    regions: [
      { name: 'header', selector: '.s-main > header', side: 'top' },
      { name: 'nav', selector: 'nav.s-nav-panel', side: 'left' },
    ],
  }
});

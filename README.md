# ShoTest


**ShoTest 2 is here** 🎉 — screenshots are now content-hashed, tests run in a pinned container for pixel-exact comparison, and the review app was redesigned around per-screen event lists with a pixel-diff view.

ShoTest is a small wrapper around Playwright Test that acts as a drop-in replacement and provides:

- Automatic screenshots at every step of your test, with the actions taken and elements verified logged as events alongside each screenshot.
- A local web app for browsing test results, comparing changes against the stored baseline, accepting intentional changes and commenting on the others.
- Deterministic rendering: tests run in the official Playwright container image by default, so screenshot comparison can be exact.
- HTML snapshots at every step, for debugging (by coding agents).
- Helpers for recording demo videos with visible interactions and natural delays.

![ShoTest review screenshot](screenshot.png)

## Setup

Install `shotest` (*instead* of installing `@playwright/test` directly) and install a browser:

```bash
npm install -D shotest
npx shotest install chromium
```

Create a `tests/` directory, in which your tests will live as `.spec.ts` files.

Add the `test-results` directory to `.gitignore`.

Create a `playwright.config.ts`, that may look something like this:

```ts
import { defineConfig } from 'shotest';

export default defineConfig({
  use: {
    baseURL: 'https://automationexercise.com/', // set to your app URL
    screenshot: 'off', // ShoTest captures its own screenshots
    viewport: { width: 450, height: 800 },
  },
  timeout: 5000, // ms before a test fails
  workers: 1, // set this if your app has state
  webServer: [ // start your test-servers here (optional)
    // { 
    //   command: 'exec npm run dev -- --port 25833',
    //   port: 25833,
    // },
  ]
});
```

If you use Claude Code, GitHub Copilot or another AI agent that supports Skills, the npm package includes a `skill/` directory with these docs, for in-context guidance while writing tests. To set it up:

```bash
mkdir -p .claude/skills
ln -s ../../node_modules/shotest/skill .claude/skills/shotest
```

## Basic usage

ShoTest re-exports the full Playwright Test API, which you can use like normal. For example:

```ts
// tests/example.spec.ts
import { test } from 'shotest';

test('view and buy a product', async ({ page }) => {
    await page.goto('/');

    await page
        .locator('.product-image-wrapper', { hasText: 'Fancy Green Top' })
        .getByRole('link', { name: 'View Product' })
        .click();

    await page.getByRole('heading', { name: 'Fancy Green Top' }).waitFor();
    await page.getByRole('button', { name: /add to cart/i }).click();
    await page.getByRole('link', { name: /view cart/i }).click();
});
```

Most common page and locator actions are wrapped so that a screenshot is taken automatically during the test. Run the tests using:

```sh
npx shotest test
```

This writes results to `test-results/`: one JSON file per test, plus the screenshots and HTML snapshots, named by a hash of their pixel content (so identical frames share a single file). What happened at each moment — clicks, assertions, navigations — is recorded as *events* in the JSON, each with a message, source line and the viewport box of the element involved. Steps that don't change the page share a single screenshot carrying the whole list of events.

An uncaught exception in the page fails the test, once it has run to its end, with the first such error as its message. Set the `failOnPageError` test option to `'console'` to fail on `console.error` output as well, or to `false` to only record errors as events.

The `shotest` command forwards arguments to Playwright, so `npx shotest test --ui` maps to `playwright test --ui`.

### Skipping unchanged tests

The result of every test that passed is kept in a cache, by the source tree it ran on: every file git would see — uncommitted and untracked ones included, ignored ones not — except `test-results/`, `test-accepted/` and what `SHOTEST_IGNORE` names. When `npx shotest test` runs on a tree that a test has a cached result for, it skips that test and puts the cached result, screenshots included, in `test-results/`. Change any file and everything runs again; `npx shotest test --all` (or `SHOTEST_RUN_ALL=1`) runs everything regardless. Outside a git work tree nothing is skipped, and neither is a run that records video.

The cache is `~/.cache/shotest` (or `$XDG_CACHE_HOME/shotest`; set `SHOTEST_CACHE_DIR` for another place), outside the project: every checkout of it on the machine shares the cache, so a tree tested in one git worktree is not tested again in another, and running tests never changes a file git tracks. Results are also kept apart by what rendered them (the container image, or the Playwright version of a native run), and whether a result matches its baseline is decided in the checkout that uses it. What goes unused for a month is removed.

A runner that sets up something costly per spec file before Playwright starts (an app container with its own database, say) can skip that for spec files with nothing left to run: `npx shotest restore [spec files...]` puts the cached results of the tests in those files (all, if none are given) into `test-results/`, as `npx shotest test` would, and prints the files that still have a test without one, one per line, relative to the project. Run those only; within them, `npx shotest test` skips the tests that have a result. It lists the tests natively with Playwright (loading the spec files, running nothing), and takes the renderer to be the one `npx shotest test` would use, so pass `--no-container` where that run gets it. As Playwright empties `test-results/` when a run starts, restore again after the last run.

`npx shotest collect` summarizes the results on disk (failed tests and visual changes), cleans up unreferenced files, and exits with 0 (all good), 1 (failed tests) or 2 (tests passed, but visual changes await review) — use it after a test run, e.g. to gate CI on visual consistency.

## Deterministic screenshots

Screenshot comparison is exact: two steps match only when their pixel hashes do, with no tolerance threshold. What makes that workable is a pinned rendering environment — rendering is a function of the browser build plus the OS font stack — so by default `npx shotest test` runs Playwright inside the official Playwright image matching your installed version, using `podman` or `docker` (in that order), with your project mounted at its real path. Results land in `test-results/` as usual. (ShoTest also launches Chromium with the determinism flags its own pixel tests use — including `--disable-lcd-text`, since subpixel text anti-aliasing varies with compositor state, and `--disable-gpu`, since even without a GPU device Chromium routes raster through its GPU process, whose under-load fallbacks change pixels — so output is stable across runs, load levels and same-architecture machines.)

Timing is pinned as well: transitions and animations are fast-forwarded to their end the moment they start (so tests never wait on them, while `transitionend`/`animationend` still fire and apps clean up as usual), and every capture additionally waits for DOM mutations, new animations and scrolling to go quiet. Captures therefore land on settled page states instead of racing the app's own rendering, animations and cleanup. Actions settle the same way before they run, so where a click lands (and whether it needs to scroll first) is decided on a page at rest. The mouse stays where the last click (or hover) left it, keeping its `:hover` styling, until the page changes under it: once the clicked element's parent is gone or covered (a page change, a modal), the mouse is moved off the page, so no hover lands on an element nobody pointed at.

What is painted is pinned too. Chromium paints an element again only when something invalidates it, and not everything it paints from does: under an image it knows to be opaque (a placeholder color behind a photo, say) it leaves the background color out, but it knows only once the image is decoded, and the decode makes it repaint nothing. Until something else does, the color shows through the image's anti-aliased edges (a rounded corner, an edge at a fractional pixel), so those pixels would depend on what happened to repaint the element before the capture. Every capture therefore has the settled page painted afresh, after its images are decoded: a screenshot shows the page's current state, whatever led up to it.

A page that never goes quiet within the settle cap (500ms) — an effect rewriting an element's style on every animation frame, a scroll loop, a busy marker that never clears — fails the test at that capture, with a message naming what was last seen moving (`the DOM kept mutating (last: attribute "style" on div.glow)`). A frame of such a page is a matter of timing and can never match a baseline, so the failure points at the cause instead of showing up as random flakiness later; the step is still recorded, with the error, for the review app. Fix the cause (stop the effect under test, or mark it busy — see below), or wrap that part in `suppressScreenshots()`: nothing is captured there, so nothing fails, and an explicit `screenshot(page, name)` inside it captures anyway and is merely flagged *unstable* in the review app.

Some frames can never be still without any DOM ever changing: an animated GIF or WebP (which `getAnimations()` does not cover, and nothing pauses), a playing video, a canvas drawn every frame. To find them all in one run instead of after several, set `SHOTEST_DETECT_UNSTABLE=1` (or the `detectUnstable` test option): every frame is then captured twice, 150ms apart, and a difference fails the test the same way, with the changed area outlined on the screenshot. A number instead of `1` sets the interval in milliseconds. The only fix for such a frame is to stop capturing it, so leave this off in regular runs — it doubles the capture work.

When several changes arrive in an undefined order — two websocket pushes, another browser in the same test — the screenshots between their awaits depend on timing. Await them inside a `suppressScreenshots()` block (see below) instead; the step after it shows the settled result.

When the app knows something is on its way that hasn't rendered yet, mark such busy states ("… is typing", a pending photo swap) with classes of your own and name them in the `busySelector` test option — `use: { busySelector: '.test_typing' }` in the config, or `test.use()` per file. Captures wait while it matches.

The container part is handled by `shotest-playwright`, a plain shell script also installed as a command: it runs the Playwright CLI in the pinned image, falling back to a native run. You can invoke it directly in dev environments that have no Node.js — node only has to exist inside the image — and follow up with `npx shotest collect` elsewhere (e.g. CI) for the summary and exit code.

- Pass `--no-container` (or set `SHOTEST_NO_CONTAINER=1`) to run natively. That is the CI pattern: make the Playwright image the job's own image (GitHub Actions: `container: mcr.microsoft.com/playwright:v1.59.1-noble` on the job) and run `npx shotest test --no-container`. A machine with no container runner gets a warning and a native run.
- Set `SHOTEST_IMAGE` to override the image, e.g. to pin a digest for byte-for-byte reproducibility.

A Playwright upgrade means a browser upgrade, which typically means re-accepting baselines once. Two caveats: baselines are only comparable when everyone (developers and CI) generates them from the same image on the same CPU architecture, and the bind-mounted `node_modules` must be loadable inside the Linux container — true on Linux hosts, but macOS/Windows hosts install their own platform's native modules, so there prefer a devcontainer, or let CI produce `test-results/` and review that.

## Step descriptions and skipping screenshots

Attach a one-line hint to what happens next; the review tool shows it as a header above the events that follow it:

```ts
page.describe('Create lunch talk event');
await page.getByRole('button', { name: 'New event' }).click();
```

Routine flows that reoccur in many tests (logging in, seeding data) would otherwise produce countless screenshots. Wrap them in `suppressScreenshots(description, fn)` to skip capture — the review tool shows a placeholder with your description (and the line it was called from) instead, and the wrapped part runs faster too:

```ts
import { test, suppressScreenshots } from 'shotest';

test('create event', async ({ page }) => {
  await suppressScreenshots('Log in as admin', async () => {
    await page.goto('/login');
    await page.getByLabel('Email').fill('admin@example.com');
    await page.getByRole('button', { name: 'Log in' }).click();
  });
  // ...the part this test is actually about, with screenshots as usual
});
```

`forceScreenshots(fn)` does the opposite: inside it screenshots are always captured, overriding `suppressScreenshots` blocks around it and within it alike. Typical use: wrapping a call to a helper that suppresses its own screenshots, in the one test where that routine flow is the actual functionality under test. A failure inside a suppressed block still captures an error screenshot, and explicit `screenshot(page, name)` calls always capture.

## Reviewing and accepting visual changes

To review test results, compare changes against the baseline, and accept intentional changes:

```bash
npx shotest review
```

This serves a web app on localhost and opens it in your default browser.

A test shows its changed screenshots, with the unchanged ones right before and after each for context; other runs of unchanged screenshots are folded into a block that unfolds on a click. Beneath each screenshot, badges sum up its recorded events: where the test failed, browser errors and warnings, slow events, and how many there are. Hovering them shows the events, color-coded by type and prefixed with source line — browser console output included. Hovering an event (or tapping it, to pin it) outlines the viewport area it involved on the image. When a step changed, the accepted and current versions are cross-faded, each with its own event list, and buttons on the step's status tag pin either side or show the changed pixels as an amplified diff. An unchanged step shows the current run's events only.

For each test with changes, either press 'Accept' (or `a`) to take its new screenshots as the baseline, or leave comments on the screenshots that are not right. A test you leave alone stays undecided. Nothing is written until you press 'Apply' in the top bar; 'Discard' drops the whole review instead. Applying accepts the marked tests: their screenshots are copied into `test-accepted/` (configurable through `SHOTEST_ACCEPTED_DIR`) and become the new baseline. Commit this directory to version control (unlike `test-results/`). To keep it small, accepted images are recompressed to lossless WebP — starting as soon as a test is marked accepted, so applying has little left to wait for; hashes are computed from pixels, not file bytes, so names don't change.

Comments are stored in `test-accepted/` too (as `<test>.comments.json`), so they reach whoever works on the next round, in whichever checkout. They stay until they are removed, one by one or when accepting the test, which asks which comments the new screenshots resolve. Comments kept stay open on the new baseline: the test still needs attention, and its next review shows what changed since. A later run puts each comment on the step showing the same screenshot, or else on the step with the same actions and checks; comments on screenshots a run no longer has are shown above the test's steps.

Baselines whose test is gone (renamed or deleted) are listed separately at the bottom, under *tests that are gone*. To tell them from tests that a run of only some tests left out, the review asks Playwright which tests there are (`playwright test --list`, with the project's default config). ShoTest never removes such a baseline on its own: selecting the entry shows what would be deleted, and 'Delete baseline' marks it for deletion.

A test that ran on code that has changed since (any file git sees, uncommitted ones included) is marked with a clock: what it shows may no longer be how it looks. Run the tests again to be sure.

### Waiting for the reviewer

`npx shotest review` ends once the review is applied or discarded — or right away, when there are no changes and no comments to look at. It then prints every test whose changes were not accepted or that has comments, with each comment, the step it is on and the paths of that step's screenshots, and exits with 0 when nothing is left (1 otherwise). Waiting for the command is thus waiting for a human's verdict, which is how an AI agent can hand its visual changes over and pick up the comments.

## Storing screenshots in regions

When most screenshots share parts (a header, a menu), the `regions` test option stores each screenshot in those parts instead of as a whole. Shared parts are then stored once, and a change to the header adds one new file to `test-accepted/` and to git, not a copy of every screenshot:

```ts
use: {
  regions: [
    { name: 'header', selector: 'body > header', side: 'top' },
    { name: 'menu', selector: 'nav.sidebar', side: 'left' },
  ],
}
```

Each region takes a strip off one side of what the regions before it left of the screen, up to the opposite edge of the first element its selector matches: the header takes everything above the header element's bottom edge, then the menu takes everything left of the nav's right edge, below the header. What is left is the region named `main`. A region whose element is missing (a login page without a menu) takes nothing, and a screenshot that no region takes a part of is stored whole. As the parts always cover the screen exactly, this changes how screenshots are stored, never how they compare: turning it on (or changing the regions) makes no screenshot count as changed, and baselines take the new form as their tests get accepted. The review app puts the parts back together. Older ShoTest versions cannot show baselines stored this way.

Regions also make for a quicker review when something many screenshots share has changed. The review app's overview lists each region change that several screenshots have in common (the same region, in the same place, changed from the same pixels to the same pixels), showing the part of the region that changed, before and after. Accepting one accepts it in every screenshot that has it: a test with no other changes then counts as accepted, and the others keep it in their baseline once the review is applied (with the rest of their screenshots as they were), so their next review shows only what else changed.

## Garbage collection

`npx shotest gc` deletes pool images (and HTML snapshots) in `test-results/` and `test-accepted/` that are no longer referenced by any of the JSON files there. You'll rarely need it: `test-results/` is cleaned by every `npx shotest collect`, and `test-accepted/` whenever a review is applied.

### Pruning baselines from git history

Superseded baselines leave the working tree, but not the repository: every commit that once held them keeps them alive, so the `.git` directory grows with each accepted change. Git only frees objects that no commit references, and the only way to change what a commit references is to rewrite it. This does exactly that, then garbage-collects:

```bash
npx shotest-prune-history
```

It removes `test-accepted/` (or `SHOTEST_ACCEPTED_DIR`) from every commit on every local branch and tag, except the most recent commits of each branch: just the tip by default, or the last `--keep <n>`. Commit hashes change from the first affected commit onwards, like after a rebase; authors, dates, messages and merges are preserved, signatures are not. `--dry-run` shows what would happen.

Since the rewritten branches have to be force-pushed, and everybody else has to re-clone or reset onto them, this is something to do sparingly and in a quiet moment. Until you push, the remote still holds the old history, which is your way back (`git fetch` and `git reset --hard origin/main`) — and also the reason the space is not reclaimed locally yet: the remote-tracking refs keep the old objects alive. After the push, run `npx shotest-prune-history` once more; it finds nothing to rewrite and just collects the garbage.

If rewriting is not an option, clone size can still be tamed without it: `git clone --filter=blob:none` fetches only the files of commits that are actually checked out, and `--depth 1` skips history altogether — both good fits for CI.

## Multi-user tests

ShoTest can label screenshots per browser page, which makes multi-user interaction tests practical to script and review. Call `splitIntoRoles(page, ...)` before the first interaction you want attributed to a role: it repurposes the current `page` for the first role and creates additional labeled browser sessions for the later roles, opened on the same URL.

```ts
import { test, expect, splitIntoRoles } from 'shotest';

test('buyer sees seller status update', async ({ page }) => {
  await page.goto('/orders');

  const { seller, buyer } = await splitIntoRoles(page, 'seller', 'buyer');

  await seller.getByRole('button', { name: 'Mark as shipped' }).click();
  await buyer.getByText('Shipped').waitFor();

  await expect(buyer.getByText('Shipped')).toBeVisible();
});
```

Repeating a role name within a test returns the same page instead of creating a duplicate session. In the review app, each role's screenshots throw a drop shadow in that role's colour, so the browser windows are easy to tell apart. Extra pages are closed automatically at the end of the test.

## Recording demo videos

ShoTest includes helper functions for recording demonstration videos with visible interactions and natural delays:

- `demoTap(page, locator, delayMs?)` — tap with a visible touch ripple.
- `demoType(page, locator, text, charDelayMs?)` — type character-by-character with natural timing.
- `demoPause(page, ms?)` — pause so viewers can take in the current state.
- `demoSwipe(page, locator, direction, distancePx?)` — swipe (`'up' | 'down' | 'left' | 'right'`) with a visible touch indicator.

```ts
import { test, expect, demoTap, demoType, demoPause } from 'shotest';

test('demo', async ({ page }) => {
  await page.goto('http://localhost:3000');
  await demoTap(page, page.getByRole('button', { name: 'Open settings' }));
  await demoType(page, page.getByLabel('Name'), 'Living room');
  await demoPause(page, 1200);
});
```

These helpers only apply their delays and touch effects when *demo mode* is active; otherwise they run as fast as possible, so demo scripts can be part of your regular test suite without an outsized impact on runtime. Demo mode activates automatically when Playwright video recording is enabled or when running headed; override it by setting `SHOTEST_DEMO` to `on` or `off`.

A convenient way to record demo videos for a run:

```sh
SHOTEST_VIDEO=on npx shotest test
```

This uses Playwright's normal video output handling, so the videos are written to the standard per-test output directory under `test-results/`.

## Environment variables

For test recording:

- `SHOTEST_CAPTURE_HTML`: Set to `false` to skip capturing DOM HTML alongside screenshots (captured by default)
- `SHOTEST_DETECT_UNSTABLE`: Capture every frame twice and fail on frames that differ from themselves (see *Deterministic screenshots*). `1` uses a 150ms interval, a number sets it in milliseconds.
- `SHOTEST_VIDEO`: Enables Playwright video recording for the run. Set it to `on`, `retain-on-failure`, or `on-first-retry`; set it to `off` to disable it.
- `SHOTEST_DEMO`: Whether the demo helper functions emulate user behavior (`on` or `off`, defaults to auto-detecting video recording or headed mode)
- `SHOTEST_NO_CONTAINER`: Set to `1` to run tests natively instead of in the Playwright container
- `SHOTEST_RUN_ALL`: Set to `1` to run tests that already passed on the current source tree too (like `--all`)
- `SHOTEST_CACHE_DIR`: Where to keep the results of tests that passed, by source tree (defaults to `~/.cache/shotest`)
- `SHOTEST_IGNORE`: Files and directories that no test depends on, separated by `:` (`;` on Windows): they are not part of the source tree, so changing them does not make tests run again
- `SHOTEST_IMAGE`: Container image to run tests in (defaults to the Playwright image matching your installed version)

For the review server:

- `SHOTEST_OUTPUT_DIR`: Where to read test results (defaults to `test-results`)
- `SHOTEST_ACCEPTED_DIR`: Where to store accepted baseline images (defaults to `test-accepted`)
- `SHOTEST_PORT`: Preferred web server TCP port (defaults to `3847`; if unavailable, ShoTest tries the next 9 ports)

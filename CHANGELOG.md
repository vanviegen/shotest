# Changelog

## 2.15.0 (2026-12-16)

- Text in screenshots shows its weight: Chromium renders `system-ui` in Roboto, which has every weight, where the Playwright image had only a CJK face with a regular weight, so 500, 600 and 700 all looked like regular text. Expect most screenshots to change once after upgrading, as with a Playwright upgrade: review and accept them. Set `FONTCONFIG_FILE` in your config's `launchOptions.env` to bring fonts of your own (see *Deterministic screenshots* in the README).
- Results cached by earlier versions are not reused, as they were rendered with the old fonts.

## 2.14.0 (2026-12-03)

- The `regions` test option is gone, and with it the overview's list of region changes: every screenshot is stored as one image again. It saved little: most changes are in a page's own content, which was stored anew for every screenshot all the same. Remove the option from your config.
- Baselines that were stored in regions are deleted when ShoTest next runs, so their tests show up as new in the review: accept them once more.
- The TPS guide (`TPS.md` in the skill) has agents start the review app in the background and request the merge, rather than wait for the user's review through `ask-human`. `tps.test` still uses `ask-human`.

## 2.13.0 (2026-12-01)

- A test in the review app shows its changes and the screenshots right around them; other runs of unchanged screenshots fold into a block that opens on a click. It no longer scrolls to the first change.
- Beneath each screenshot, badges sum up its events (where the test failed, browser errors and warnings, slow events); hovering them shows the event list, which no longer fills the page.
- Accepting a test with comments asks which of them the new screenshots resolve. Those kept stay open on the new baseline, so the test still needs attention, and its next review shows what changed since.
- Screenshots with comments stand out with a red outline and badge, and are never folded away. Comments are typed in a multi-line box, and wrap to the width of their screenshot.
- The overview no longer shows the changed screenshots of all tests to accept at once: accept tests on their own pages.
- The `regions` test option stores screenshots in parts (a header, a menu, the rest), cut at the edges of elements you name, so that what screenshots share is stored once: a changed header no longer adds a new copy of every screenshot to `test-accepted/` and git.
- The review app's overview lists the region changes that several screenshots share, showing the part that changed before and after, and accepts each of them everywhere at once: tests with no other changes count as accepted, and the others take it into their baseline, so their next review shows only the rest.
- Every screenshot shows a fresh paint of the page. Chromium keeps what it painted before an image was decoded until something repaints that element (a background color under an opaque photo shows in its rounded corners and fractional edges), which made such screenshots flip between two variants from run to run. Screenshots that caught the stale paint change once.

## 2.12.2 (2026-11-24)

- Looking up cached results no longer reads every file in the project when ShoTest runs in a container that sees the files under another owner (a bind mount under rootless podman, say): it takes a fraction of a second there too.
- Working out the source tree no longer writes anything into the project's `.git` directory, so running as another user (root in a container, say) leaves no files there that you cannot write to.
- When git refuses the repository (as it does for one owned by another user), ShoTest warns that the result cache goes unused, instead of quietly running every test.

## 2.12.1 (2026-11-24)

- Working out the source tree to look up cached results takes a fraction of a second again, instead of reading every file in the project each time: `shotest test`, `restore` and `review` start much faster in large projects.

## 2.12.0 (2026-11-24)

- `npx shotest restore [spec files...]` puts the cached results of those files' tests in `test-results/` without running anything, and prints the files that still have tests to run: for runners that set up something costly per spec file.
- A `suppressScreenshots()` placeholder in the review app shows the line it was called from.

## 2.11.0 (2026-11-23)

- With fewer than 15 changed screenshots to decide on, the review app's overview shows them all, each with links to the tests and steps it appears in, and accepts them in one go.
- In a test, `n` and `p` scroll to the next and previous changed screenshot.
- Opening a test scrolls to its first change only once the screenshots above it have loaded, so it no longer stops short of it.
- Screenshots are shown at 60% by default, down from 80%.

## 2.10.4 (2026-11-20)

- The TPS setup (`TPS.md` in the skill) has `ask-human` show the review app and wait for its verdict, in place of `show-user-text`.

## 2.10.3 (2026-11-17)

- Screenshots after `waitFor`, `expect` and the like no longer depend on how far the page had rendered when the element was found: the element is scrolled into view only once the page has settled, as actions already did.

## 2.10.2 (2026-11-14)

- The mouse is also moved off the page when the page changes under it later than the first screenshot after a click (a slow server's answer, say), so that page no longer shows hover styling at random.

## 2.10.1 (2026-11-13)

- The progress bar shown while a review is applied now fills up, instead of staying empty.

## 2.10.0 (2026-11-13)

- A review is applied in one go: mark tests as accepted or comment on their screenshots, then press Apply to write it all to `test-accepted/`, or Discard to drop it.
- Comments on screenshots are kept in `test-accepted/` until the test is accepted, so they reach whoever fixes it.
- `shotest review` ends once the review is applied or discarded, printing the tests that were not accepted and their comments. This replaces `--close-on-accept`. Reverting a baseline from the review app is gone.
- Tests that already passed on the same code are skipped. Their results come from a cache (`~/.cache/shotest`, or `SHOTEST_CACHE_DIR`) that every checkout of the project shares, so running tests never changes a file git tracks. `npx shotest test --all` runs them anyway.
- `SHOTEST_IGNORE` names files that no test depends on: changing them does not make tests run again.
- The review only offers to delete the baselines of tests that no longer exist. After running just a few tests, it used to offer those of every other test.
- The review app marks tests that ran on code that has changed since with a clock.
- Baselines are stored as one JSON file per test, so branches that accept different tests merge without conflicts. Older baselines are converted automatically.
- New command `shotest-prune-history`: removes old baseline images from git history, to shrink the repository.
- The skill for AI agents has a document of its own (`TPS.md`) on setting ShoTest up in TPS and working with it there.

## 2.9.0 (2026-11-04)

- A test now fails when its page throws an uncaught error. The new `failOnPageError` test option can make it fail on `console.error` output as well (`'console'`), or only record errors (`false`).
- The review app shows an unchanged step with the events of the current run only.

## 2.8.0 (2026-10-19)

- After a click, the mouse is moved off the page when the page changes under it, so screenshots no longer show hover styling on whatever landed under the pointer.
- The test container also runs on rootless, proxied and locked-down docker sockets.
- The review app outlines an event's element on the screenshot only while its row is hovered or pinned.

## 2.7.0 (2026-09-13)

- A screenshot of a page that never comes to rest now fails the test, naming what kept moving, instead of producing a frame that can never match its baseline.
- Scrolling counts as movement to wait for before a screenshot.
- `SHOTEST_DETECT_UNSTABLE` (or the `detectUnstable` test option) takes every screenshot twice and fails the test when the two differ: it finds animated images, videos and canvases that are drawn every frame.

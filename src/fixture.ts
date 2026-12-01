import { test as baseTest, expect, type JSHandle, type Locator, type Page, type TestInfo } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { stripPngMetadata } from './png.js';
import { cropPixels, decodePixels, diffImageBox, encodePng, hashPixels, type Pixels } from './hash.js';
import { cacheResultsDir, restoreResult, storeResult } from './cache.js';
import { testTitle, writeTestRecord, type RegionRecord, type StepEventRecord, type StepRecord, type TestRecord } from './manifest.js';

export { expect };
export type { Page };
export type { StepEventRecord, StepRecord, TestRecord };

/** The page handed to tests: Playwright's Page plus ShoTest's describe(). */
export interface ShotestPage extends Page {
    /**
     * Attach a one-line hint to what happens next; the review tool shows it
     * as a header above the following events in the step's event list.
     */
    describe(text: string): void;
}

/** ShoTest's test options, set in the config's `use` block or via test.use(). */
export interface ShotestTestOptions {
    /**
     * While this matches an element (a busy state the app marks with a class
     * of its own — "… is typing", a pending photo swap), captures wait.
     */
    busySelector: string;
    /**
     * Capture every frame twice, some time apart, and fail the test when the
     * two differ — finding in one run the frames that can never be still (an
     * animated GIF, a playing video, a canvas drawn every frame), which no
     * wait can fix: stop capturing them (suppressScreenshots) instead. `true`
     * puts 150ms between the two captures; a number sets the interval in
     * milliseconds. Defaults to the SHOTEST_DETECT_UNSTABLE environment
     * variable, read the same way.
     */
    detectUnstable: boolean | number;
    /**
     * Fail a test that the page raised an error during: an uncaught
     * exception (`true`, the default), console.error output as well
     * (`'console'`), or nothing (`false`). The test still runs to its end;
     * the failure names the first error.
     */
    failOnPageError: boolean | 'console';
    /**
     * Store screenshots in parts, so that what many of them share (a header,
     * a menu) is stored once. Each region takes a strip off one side of what
     * earlier regions left of the screen, up to the opposite edge of the
     * first element its selector matches: `{ name: 'header', selector:
     * 'body > header', side: 'top' }` takes everything above the header's
     * bottom edge. A region whose element is missing or empty takes nothing;
     * what is left in the end is the region named 'main'.
     */
    regions: Region[];
}

/** A part of the screen to store screenshots in: see ShotestTestOptions.regions. */
export interface Region {
    name: string;
    selector: string;
    side: 'top' | 'bottom' | 'left' | 'right';
}

// ── Configuration ──────────────────────────────────────────────────

const captureHtml = process.env.SHOTEST_CAPTURE_HTML !== 'false';

// Cap on the settle wait before every capture — see settlePage.
const SETTLE_TIMEOUT_MS = 500;
// A busy marker may hold captures longer, but not hang the test forever.
const BUSY_TIMEOUT_MS = 10000;
// The interval between the two captures of a detectUnstable check.
const DETECT_UNSTABLE_INTERVAL_MS = 150;

/** `true`/`1`/`on` → the default interval, a number → that many ms, else off. */
function parseDetectUnstable(value: boolean | number | string | undefined): number {
    if (typeof value === 'number') return value > 0 ? value : 0;
    const text = String(value ?? '').trim().toLowerCase();
    if (!text || text === '0' || text === 'false' || text === 'off') return 0;
    const ms = Number(text);
    return Number.isFinite(ms) ? ms : DETECT_UNSTABLE_INTERVAL_MS;
}

type VideoMode = 'on' | 'retain-on-failure' | 'on-first-retry';

export function getVideoModeOverride(): VideoMode | null {
    const override = process.env.SHOTEST_VIDEO?.trim().toLowerCase();
    if (!override || override === 'off' || override === 'false' || override === '0') {
        return null;
    }
    if (override === 'retain-on-failure' || override === 'on-first-retry') {
        return override;
    }
    return 'on';
}

export function detectVideoMode(testInfo: TestInfo): boolean {
    const override = process.env.SHOTEST_DEMO;
    if (override === 'on') return true;
    if (override === 'off') return false;

    if (getVideoModeOverride()) return true;

    const use = (testInfo as any).project?.use;
    const videoConfig = use?.video;
    if (videoConfig === 'on' || (typeof videoConfig === 'object' && videoConfig?.mode === 'on')) {
        return true;
    }

    if (use?.headless === false) return true;

    return false;
}

const VIDEO_INIT_CSS = `
    .shotest-touch-ripple {
        position: fixed;
        border: 4px solid rgba(255, 255, 255, 0.95);
        border-radius: 50%;
        pointer-events: none;
        z-index: 10000000;
        background: rgba(255, 255, 255, 0.15);
        box-shadow: 0 0 20px rgba(255, 255, 255, 0.5);
        animation: shotest-ripple-expand 600ms ease-out forwards;
    }
    @keyframes shotest-ripple-expand {
        0% { width: 20px; height: 20px; opacity: 1; margin-left: -10px; margin-top: -10px; }
        100% { width: 140px; height: 140px; opacity: 0; margin-left: -70px; margin-top: -70px; }
    }
    .shotest-swipe-indicator {
        position: fixed;
        width: 44px; height: 44px;
        margin-left: -22px; margin-top: -22px;
        border: 3px solid rgba(255, 255, 255, 0.85);
        border-radius: 50%;
        pointer-events: none;
        z-index: 10000000;
        background: rgba(255, 255, 255, 0.12);
        box-shadow: 0 0 16px rgba(255, 255, 255, 0.4);
        transition: opacity 350ms ease-out, transform 350ms ease-out;
    }
    .shotest-swipe-indicator.fade-out {
        opacity: 0;
        transform: scale(2.2);
    }
`;

// ── Stack trace helpers ────────────────────────────────────────────

type SourceLocation = { file: string; line: number };

function getLocationFromStack(stack: string): SourceLocation | null {
    const frames = stack.split('\n');

    // Look for test/spec files first
    for (const frame of frames) {
        const match = frame.match(/([^\s(]+\.(spec|test)\.[jt]sx?):(\d+):\d+/);
        if (match) {
            let file = match[1];
            file = file.replace(/^file:\/\//, '');
            return { file, line: parseInt(match[3]) };
        }
    }

    // Fallback: first non-internal frame
    for (const frame of frames) {
        if (frame.includes('node_modules')) continue;
        const match = frame.match(/(?:at .+? \()?([^()\s]+):(\d+):\d+\)?$/);
        if (match && !match[1].includes('/shotest/')) {
            let file = match[1];
            file = file.replace(/^file:\/\//, '');
            return { file, line: parseInt(match[2]) };
        }
    }

    return null;
}

function getCallerLocation(): SourceLocation {
    return getLocationFromStack(new Error().stack || '') || { file: 'unknown', line: 0 };
}



// ── Deterministic rasterization ────────────────────────────────────

// Screenshot comparison is exact, so rendering must be a pure function of the
// page — but stock Chromium trades exactness for speed in ways that leak
// frame-timing into the pixels. The proven one: partial raster re-rasterizes
// only the damaged rect into a cached tile, and anti-aliased edges crossing
// the damage boundary come out ±1–6/255 different from a full raster —
// whether a given capture gets the partial or the full version depends on
// how invalidations landed in frames, i.e. on timing. The rest of the set
// pins other environment-dependent inputs, following Chromium's own pixel
// tests: checker-imaging rasters a placeholder while an image decodes
// (decode timing → pixels), image-animation resync ties animated images to
// the wall clock, Skia runtime opts pick SIMD code paths by CPUID (two
// machines, same container image, different pixels), and the color profile
// converts every color through whatever the host claims to display.
// LCD text is the measured one: subpixel text anti-aliasing silently turns
// off for any element the compositor promotes to its own layer (will-change,
// a running animation, overlap with one), so the same text renders two ways
// depending on the layer tree at capture time — grayscale AA is layer-blind.
// Disabling the GPU pins which raster path runs at all: even without a GPU
// device, raster goes through the GPU process (SwiftShader), whose under-load
// allocation failures drop an instance to a slightly different Skia path —
// measured as text-only drift that never reproduces in a solo run. Font
// hinting is host fontconfig state, pinned off like the color profile.
const CHROMIUM_DETERMINISM_ARGS = [
    '--disable-partial-raster',
    '--disable-checker-imaging',
    '--disable-image-animation-resync',
    '--disable-skia-runtime-opts',
    '--disable-lcd-text',
    '--disable-gpu',
    '--font-render-hinting=none',
    '--force-color-profile=srgb',
];

// ── Stability CSS ──────────────────────────────────────────────────

// Nothing is ever injected into the page for screenshots themselves — they
// are clean captures, and what happened (clicks, assertions) is recorded as
// step events in the test JSON instead. Animations keep their author CSS
// (the fast-forward loop below runs them to their end instead); this CSS
// pins only what that loop cannot reach. Smooth scrolling: a scroll glide is
// not an Animation, so it cannot be run to its end — it must not start at
// all. And the `::details-content` (a <details> unfold) and `::backdrop`
// (a <dialog> fade) pseudo-elements: Chromium's getAnimations() omits their
// transitions (measured — `::before`/`::after` are included), so they would
// animate right through a capture. Those two get `none` outright; instant is
// also what focus logic needs on entry, and nothing waits for a
// pseudo-element's transitionend.
// They stay *separate* rules, not items in one selector list, because a
// browser that doesn't know a pseudo-element drops the whole rule it
// appears in.
const STABILITY_STYLE = `
    html, body, * {
        scroll-behavior: auto !important;
    }
    *::details-content {
        transition: none !important;
        animation: none !important;
    }
    *::backdrop {
        transition: none !important;
        animation: none !important;
    }
`;

/** What a settle wait found: quiet, or what kept the page moving. */
interface SettleResult {
    settled: boolean;
    /** When not settled: the last thing seen moving, e.g. 'the DOM kept mutating (last: attribute "style" on div.glow)'. */
    unrest: string;
}

const SETTLED: SettleResult = { settled: true, unrest: '' };

/**
 * Wait for the page to be visually stable enough to screenshot.
 *
 * Playwright's actionability waits and auto-retrying assertions cover the
 * "is the element there" half; this covers the "has the page stopped moving"
 * half. In order:
 *   1. Web fonts (briefly): text reflows when a font lands mid-shot.
 *   2. A settle loop: finish any animation that started since the injected
 *      fast-forward loop's last pass, then wait until a frame passes with no
 *      DOM mutations, no new animations and no scrolling — the window in
 *      which end-event handlers do their cleanup (removing exited elements,
 *      dropping will-change). Without this, captures race the app's own
 *      async rendering and cleanup, and the loser is an extra step showing a
 *      half-settled page — or the same page in a subtly different compositor
 *      state, which shifts text anti-aliasing and gradient dithering by a
 *      few channel values ("changes" no reviewer can spot).
 *   3. Two quiet frames in a row, so the settled DOM is painted and a late
 *      mutation burst (an app rendering asynchronously) is caught.
 * Scrolling is neither a DOM mutation nor an Animation — `el.scrollTop = y`
 * in a requestAnimationFrame loop, a chat log re-anchoring itself a tick
 * after a message lands — so the loop also listens for scroll events, which
 * the browser dispatches (for every scroller, captured at the document) in
 * the frame after the scroll, ahead of the rAF callbacks the loop hops on.
 *
 * The whole wait is capped by `timeoutMs`. The result says whether the page
 * went quiet and, if not, what was last seen moving — which the capture turns
 * into a test failure naming the culprit, since a frame of a page that never
 * settles cannot be compared against anything.
 *
 * While the busySelector test option matches an element, the page is not
 * settled — covering changes no DOM observer sees, like an <img> still
 * decoding. Busy waits get their own, longer cap.
 *
 * A settled page is left freshly painted (see `repaint` below). `capture:
 * false` is for a settle that precedes no capture: it leaves both the busy
 * marker and the fresh paint out.
 */
async function settlePage(page: Page, { timeoutMs = SETTLE_TIMEOUT_MS, capture = true }: { timeoutMs?: number; capture?: boolean } = {}): Promise<SettleResult> {
    const settleInPage = async ({ timeout, busyTimeout, busySelector, capture }: { timeout: number; busyTimeout: number; busySelector: string; capture: boolean }): Promise<SettleResult> => {
        let deadline = performance.now() + timeout;
        const busyDeadline = performance.now() + busyTimeout;
        const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

        // Chromium repaints an element only when something invalidates its
        // paint, and some of what it paints from changes without doing so: it
        // leaves out a background color under an image it knows to be opaque,
        // which it knows only once the image is decoded — at raster, after
        // the paint that showed it first. The color shows in the image's
        // anti-aliased edges (a rounded corner, a fractional position) until
        // whatever paints that element again, so the pixels tell how the
        // page got here rather than what it is. This has every element
        // painted again, at the next frame: a property that only painting
        // reads (inherited, so it reaches shadow trees too) changes for all
        // of them — through a constructed stylesheet, which is no DOM
        // mutation, and gone again before the page or a frame can see it.
        const repaint = () => {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync('*, ::before, ::after { paint-order: markers !important }');
            document.adoptedStyleSheets.push(sheet);
            getComputedStyle(document.documentElement).paintOrder; // the change counts only once styles are computed with it
            document.adoptedStyleSheets.pop();
        };

        // 'div#log.chat.open': enough to find the element in the app.
        const describe = (node: unknown): string => {
            if (node === document || node === window) return 'the document';
            const el = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
            if (!el) return 'an unknown element';
            const classes = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
            return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + classes.map((c) => '.' + c).join('');
        };
        const describeMutation = (record: MutationRecord): string =>
            record.type === 'attributes' ? `attribute ${JSON.stringify(record.attributeName)} on ${describe(record.target)}`
                : record.type === 'characterData' ? `text in ${describe(record.target)}`
                    : `children of ${describe(record.target)}`;
        const describeAnimation = (animation: Animation): string => {
            const name = (animation as CSSAnimation).animationName ?? (animation as CSSTransition).transitionProperty;
            const target = (animation.effect as KeyframeEffect | null)?.target;
            return (name ? `${name} on ` : '') + describe(target);
        };

        const fonts = (document as Document & { fonts?: { ready: Promise<unknown>; status?: string } }).fonts;
        if (fonts && fonts.status !== 'loaded') {
            await Promise.race([
                fonts.ready.catch(() => { }),
                new Promise((r) => setTimeout(r, timeout)),
            ]);
        }

        let mutation = null as MutationRecord | null;
        let scrolled = null as EventTarget | null;
        // Reset from a function: an assignment in the loop body would narrow
        // both to null for the rest of the iteration, callbacks unseen.
        const reset = () => { mutation = null; scrolled = null; };
        const observer = new MutationObserver((records) => { mutation = records[records.length - 1]; });
        observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        const onScroll = (event: Event) => { scrolled = event.target; };
        document.addEventListener('scroll', onScroll, { capture: true, passive: true });
        try {
            let quietFrames = 0;
            let lastUnrest = '';
            while (quietFrames < 2) {
                if (performance.now() >= deadline) return { settled: false, unrest: lastUnrest };
                reset();
                let animations: Animation[] = [];
                // Lingering finished animations (forwards fill) hold still:
                // no finishing needed, and no reason to count them as unrest.
                try { animations = document.getAnimations().filter((a) => a.playState !== 'finished'); } catch { }
                for (const animation of animations) {
                    // As in the injected fast-forward loop: run to the end,
                    // cancel the endless.
                    try { animation.finish(); } catch { try { animation.cancel(); } catch { } }
                }
                // A repaint ahead of an image's decode paints the color again,
                // and frames passing do not mean the decode is done: a frame
                // only waits for the one before it to be rastered (its images
                // decoded) when it has something new to show. Repainting for
                // the settle's last frame as well makes that one wait, so the
                // repaint after it finds every image decoded that the page
                // showed before.
                if (capture && quietFrames === 1) repaint();
                await frame();
                // Apps batch DOM work behind setTimeout(0) (render queues,
                // event debouncing), and a timer queued before this hop runs
                // ahead of it — so work already scheduled gets to mutate, and
                // be seen, before the frame counts as quiet. rAF hops alone
                // can declare quiet with such a timer still pending.
                await new Promise((r) => setTimeout(r, 0));
                let busy = false;
                if (busySelector) { try { busy = !!document.querySelector(busySelector); } catch { } }
                // Busyness postpones the cap: a fresh settle window once it clears.
                if (busy && performance.now() < busyDeadline) deadline = performance.now() + timeout;
                const unrest = mutation ? `the DOM kept mutating (last: ${describeMutation(mutation)})`
                    : animations.length > 0 ? `animations kept starting (last: ${describeAnimation(animations[animations.length - 1])})`
                        : scrolled ? `scrolling kept going (last: ${describe(scrolled)})`
                            : busy ? `busySelector ${JSON.stringify(busySelector)} kept matching`
                                : '';
                if (unrest) lastUnrest = unrest;
                quietFrames = unrest ? 0 : quietFrames + 1;
            }
            if (capture) repaint();
            return { settled: true, unrest: '' };
        } finally {
            observer.disconnect();
            document.removeEventListener('scroll', onScroll, { capture: true });
        }
    };

    const params = { timeout: timeoutMs, busyTimeout: BUSY_TIMEOUT_MS, busySelector: capture ? currentBusySelector : '', capture };
    const settle = async (): Promise<SettleResult> => {
        // A navigation mid-wait destroys the execution context — and the new
        // document is what the capture will show, so settle that one instead.
        // Losing it twice reads as the page not holding still either.
        for (let attempt = 0; ; attempt++) {
            try {
                return await page.evaluate(settleInPage, params);
            } catch {
                if (page.isClosed()) return SETTLED; // nothing left to capture; the capture reports that
                if (attempt > 0) return { settled: false, unrest: 'the page kept navigating' };
            }
        }
    };
    const result = await settle();
    return result.settled && await releaseStaleHover(page) ? settle() : result;
}

/** Where the last pointer action left the mouse, and the parent of the element it acted on. */
interface PointerTarget {
    parent: JSHandle<HTMLElement | null>;
    x: number;
    y: number;
}

const pointerTargets = new WeakMap<Page, PointerTarget>();

/**
 * Locate a pointer action's target before it runs: the point Playwright will
 * act on (the centre of the box, or `position` within it) and the target's
 * parent. `box` is the target's, if already measured with the target in view.
 */
async function pointerTarget(locator: Locator, box: EventBox | null, position?: { x: number; y: number }): Promise<PointerTarget | null> {
    if (!box) {
        await locator.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
        box = await locator.boundingBox({ timeout: 1000 }).catch(() => null);
    }
    const parent = await locator.evaluateHandle((el) => el.parentElement, undefined, { timeout: 1000 }).catch(() => null);
    if (!box || !parent) return null;
    return { parent, x: box.x + (position?.x ?? box.width / 2), y: box.y + (position?.y ?? box.height / 2) };
}

/**
 * Playwright leaves the mouse where its last pointer action put it, and the
 * browser keeps applying :hover to whatever is under it. Once the page has
 * moved on there — the acted-on element's parent gone, or no longer what is
 * under the pointer (a page change, a modal on top) — that hover lands on an
 * element nobody pointed at, so the mouse is moved off the page. While the
 * parent is still there, the hover is the one a user would see, and stays
 * (as does a hover menu opened by it). Checked on every settled page until
 * found stale or replaced by the next pointer action — a slow server can
 * change the page well after the first capture — by what is at the pointer:
 * Chromium styles :hover but does not report it to matches(). Resolves to
 * whether the mouse was moved.
 */
async function releaseStaleHover(page: Page): Promise<boolean> {
    const actualPage = (page as any)._shotestActualPage ?? page;
    const target = pointerTargets.get(actualPage);
    if (!target) return false;
    const stale = await target.parent.evaluate((parent, [x, y]) =>
        !parent?.isConnected || !parent.contains(document.elementFromPoint(x, y)), [target.x, target.y]).catch(() => true);
    if (!stale) return false;
    pointerTargets.delete(actualPage);
    target.parent.dispose().catch(() => {});
    await page.mouse.move(-1, -1).catch(() => {});
    return true;
}

/**
 * Wait for the page to settle (see settlePage), for tests that measure or
 * capture the page themselves. Resolves to whether it did within the cap: a
 * page that never goes quiet is reported, not waited on forever.
 */
export async function waitForVisualStability(page: Page, timeoutMs: number = SETTLE_TIMEOUT_MS): Promise<boolean> {
    return (await settlePage(page, { timeoutMs })).settled;
}

function stripAnsi(text: string): string {
    return text.replace(/\u001b\[[0-9;]*m/g, '');
}

// ── Step events ────────────────────────────────────────────────────

type EventBox = NonNullable<StepEventRecord['box']>;

function roundBox(box: EventBox): EventBox {
    return {
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
    };
}

function makeEvent(type: StepEventRecord['type'], message: string, loc: SourceLocation, box?: EventBox | null): StepEventRecord {
    return {
        type,
        message: stripAnsi(message),
        box: box ? roundBox(box) : undefined,
        source: `${path.relative(process.cwd(), loc.file)}:${loc.line}`,
    };
}

/**
 * Settle the page, then scroll `locator` into view, then settle again:
 * whether scrolling is needed at all is decided on the page's final layout
 * (content still rendering above the element, or an expansion still opening,
 * would answer it differently from run to run), and what is measured next is
 * the element at rest, where the screenshot shows it. Resolves to the last
 * settle's verdict, for the capture to act on.
 */
async function settleInView(locator: Locator, page: Page, scrollTimeoutMs: number): Promise<SettleResult> {
    let settle = await settlePage(page);
    if (settle.settled) {
        await locator.scrollIntoViewIfNeeded({ timeout: scrollTimeoutMs }).catch(() => {});
        settle = await settlePage(page);
    }
    return settle;
}

/**
 * Locate the element an event is about, scrolled into view so it shows in the
 * screenshot (see settleInView). The underlying operation has already
 * completed here, so the element is either present now or never will be (e.g.
 * after a successful negative assertion like not.toBeVisible). A bounded wait
 * keeps the absent case from stalling for the full default timeout; the event
 * then simply carries no box.
 */
async function locatorEventBox(locator: Locator, page: Page): Promise<{ box: EventBox | null; settle: SettleResult }> {
    const settle = await settleInView(locator, page, 1000);
    const box = await locator.boundingBox({ timeout: 1000 }).catch(() => null);
    return { box, settle };
}

function truncate(text: string, max: number): string {
    return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

/** The expected value(s) an expect() carried, e.g. `"Welcome"`, `/\d+/`, `3`. */
function formatExpected(options: any): string {
    if (Array.isArray(options?.expectedText)) {
        return options.expectedText
            .map((value: { string?: string; regexSource?: string; regexFlags?: string }) =>
                value.regexSource !== undefined
                    ? `/${value.regexSource}/${value.regexFlags ?? ''}`
                    : JSON.stringify(value.string ?? ''))
            .join(', ');
    }
    if (typeof options?.expectedNumber === 'number') return String(options.expectedNumber);
    return '';
}

/**
 * A one-line label for a passed expect(), e.g. 'expect not visible' or
 * `expect text "Welcome"` — built from Playwright's internal expression
 * ("to.have.text") plus the negation flag and expected values it passes along.
 */
function describeExpectation(method: string, options: any): string {
    // "to.have.attribute.value" → "attribute value"; the ".array" suffix says
    // nothing the listed values don't.
    let what = method.replace(/\.array$/, '').replace(/^to\.(?:be\.|have\.|contain\.)?/, '').replace(/\./g, ' ');
    // toBeChecked() folds its variants into options rather than the method.
    if (method === 'to.be.checked') {
        if (options?.expectedValue?.indeterminate) what = 'indeterminate';
        else if (options?.expectedValue?.checked === false) what = 'unchecked';
    }
    let label = `expect ${options?.isNot ? 'not ' : ''}${what}`;
    // The attribute/CSS-property name for toHaveAttribute(name, ...) etc.
    if (typeof options?.expressionArg === 'string') label += ' ' + JSON.stringify(options.expressionArg);
    const expected = formatExpected(options);
    if (expected) label += ' ' + truncate(expected, 100);
    return label;
}

/**
 * With no box to point at the element (typical for a passed negative
 * assertion — the element is hidden or gone), name the target in the message
 * instead, so the event row still says what it was about.
 */
function withTarget(message: string, box: EventBox | null, locator: Locator): string {
    return box ? message : `${message} (${truncate(String(locator), 80)})`;
}

function describeLocatorInspection(method: string, args: any[]): string {
    if (method === 'getAttribute' && typeof args[0] === 'string') {
        return `getAttribute ${JSON.stringify(args[0])}`;
    }
    return method;
}

// ── Screenshot capture ─────────────────────────────────────────────

let currentPoolDir = '';
let currentBusySelector = '';
let currentDetectUnstable = 0; // ms between the two captures, 0 = off
let currentRegions: Region[] = [];
let currentSteps: StepRecord[] = [];
let lastStepLocation: SourceLocation | null = null;
let pendingFailureText = '';
// Events waiting for the next capture to attach to (e.g. a page-level command
// like goto, which by itself does not screenshot: the frame right after it is
// rarely interesting, and the next step shows where it led).
let pendingEvents: StepEventRecord[] = [];
// Positive: inside suppressScreenshots. forceScreenshots subtracts a million,
// so within it the depth stays negative no matter how many suppress blocks
// are entered — force wins regardless of nesting order.
let suppressDepth = 0;
let failureCaptured = false;

function screenshotsSuppressed(): boolean {
    return suppressDepth > 0;
}

function setPageRole(page: Page, role: string): void {
    const actualPage = (page as any)._shotestActualPage ?? page;
    (actualPage as any)._shotestRole = role;
}

function getPageRole(page: Page): string | undefined {
    return (page as any)._shotestRole;
}

function normalizeConsoleSource(source: { url?: string; lineNumber?: number; columnNumber?: number } | undefined): string | undefined {
    const url = source?.url?.trim();
    if (!url) return undefined;
    const lineNumber = typeof source?.lineNumber === 'number' ? source.lineNumber + 1 : undefined;
    const columnNumber = typeof source?.columnNumber === 'number' ? source.columnNumber + 1 : undefined;
    const normalizedUrl = url.startsWith(process.cwd()) ? path.relative(process.cwd(), url) : url;
    if (lineNumber && columnNumber) return `${normalizedUrl}:${lineNumber}:${columnNumber}`;
    if (lineNumber) return `${normalizedUrl}:${lineNumber}`;
    return normalizedUrl;
}

// Console output rides the same pending queue as goto/describe, so it lands
// in a step's event list right between the events it arrived between.
function recordConsoleEvent(consoleType: string, text: string, source?: string): void {
    pendingEvents.push({ type: 'console', consoleType, message: text, source });
}

/**
 * Run `fn` without producing screenshots for the wrapped actions and
 * assertions, recording a single placeholder ("gap") step with the given
 * one-line description instead. Use it for routine flows that reoccur across
 * many tests (logging in, seeding data) to keep reviews focused — it also
 * skips the capture work, so the wrapped part runs faster. (Actions still
 * settle first.) Also use it to await changes arriving in an undefined
 * order (websocket pushes): no capture then falls between the arrivals.
 *
 * A failure inside the block still captures an error screenshot, and explicit
 * `screenshot(page, name)` calls and forceScreenshots() blocks still capture.
 */
export async function suppressScreenshots<T>(description: string, fn: () => Promise<T> | T): Promise<T> {
    // Only push the gap placeholder when this call actually turns capture
    // off: inside forceScreenshots (depth negative) suppression is inert,
    // and real screenshots will document the block instead.
    if (suppressDepth === 0) {
        const loc = getCallerLocation();
        currentSteps.push({ gap: String(description), source: `${path.relative(process.cwd(), loc.file)}:${loc.line}` });
    }
    suppressDepth++;
    try {
        return await fn();
    } finally {
        suppressDepth--;
    }
}

/**
 * Run `fn` with screenshots always captured, overriding suppressScreenshots()
 * blocks around it and within it alike. The common use is wrapping a helper
 * that suppresses its own screenshots (logging in, seeding data), in the one
 * test where that routine flow is the actual functionality under test.
 */
export async function forceScreenshots<T>(fn: () => Promise<T> | T): Promise<T> {
    suppressDepth -= 1000000;
    try {
        return await fn();
    } finally {
        suppressDepth += 1000000;
    }
}

/**
 * A capture that could not be taken at rest: the page never settled, or (with
 * detectUnstable) two captures of it differed. Thrown after the frame has
 * been recorded — with an error event naming the cause — so the review app
 * shows what the page looked like.
 */
export class StabilityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'StabilityError';
    }
}

// Playwright points its report at the first frame it finds in the test file,
// so ShoTest's own frames only get in the way. Matched by the installed
// package path and by this file's own directory (a linked checkout).
const ownDir = path.dirname(fileURLToPath(import.meta.url));
function stripShotestFrames(error: any): void {
    if (typeof error?.stack === 'string') {
        error.stack = error.stack.split('\n')
            .filter((line: string) => !/shotest\//.test(line) && !line.includes(ownDir))
            .join('\n');
    }
}

/**
 * Settle (unless `settle` says the caller already did), capture and record
 * a step. A capture of a page that never went quiet still gets recorded —
 * the reviewer wants to see it — but then fails the test, unless screenshots
 * are suppressed there: the escape hatch for frames that cannot be still.
 * Error captures never fail on this; a failing test has its own message.
 */
async function takeScreenshot(
    actualPage: Page,
    event: StepEventRecord | null,
    settle: SettleResult | null = null,
    stepStartTimeMs: number = Date.now(),
    force: boolean = false,
): Promise<void> {
    if (screenshotsSuppressed() && !force) return;

    settle ??= await settlePage(actualPage);

    const capture = await captureStep(actualPage);
    if (!capture) return; // page closed (e.g. test timed out) — keep pending events queued

    if (event) event.duration = Math.max(0, Date.now() - stepStartTimeMs);
    const events = pendingEvents;
    pendingEvents = [];
    if (event) events.push(event);

    let failure: StepEventRecord | null = null;
    let unstable = settle.settled ? '' : `Page did not settle within ${SETTLE_TIMEOUT_MS}ms: ${settle.unrest || 'it kept moving'}`;
    if (!unstable && capture.changedBox !== undefined) {
        unstable = `Unstable frame: a second capture ${currentDetectUnstable}ms later differed` +
            (capture.changedBox ? ' within the marked area' : ' in size');
    }
    if (unstable && !screenshotsSuppressed() && event?.type !== 'error') {
        failure = {
            type: 'error',
            message: unstable + '. Find what keeps the page moving and stop it under test, or ' +
                'wrap this part in suppressScreenshots() to capture nothing here.',
            source: event?.source,
            box: capture.changedBox ?? undefined,
        };
        events.push(failure);
    }
    appendStep(actualPage, capture, events, unstable || undefined);

    if (failure) {
        pendingFailureText = failure.message;
        failureCaptured = true;
        const error = new StabilityError(failure.message);
        stripShotestFrames(error);
        throw error;
    }
}

/**
 * Record a captured frame as a step. Consecutive captures of an unchanged
 * page hash identically; their events are folded onto the existing step, so
 * a run of checks (usually ending with the action that changes the page)
 * shows as one screenshot with a list of events in the review app.
 */
function appendStep(actualPage: Page, { hash, regions }: Capture, events: StepEventRecord[], unstable?: string): void {
    const role = getPageRole(actualPage);
    const last = currentSteps[currentSteps.length - 1];

    if (last && !('gap' in last) && last.image === hash && last.role === role) {
        if (events.length > 0) last.events = [...(last.events ?? []), ...events];
        if (unstable) last.unstable = unstable;
        return;
    }

    currentSteps.push({
        image: hash,
        viewport: actualPage.viewportSize() ?? undefined,
        regions,
        events: events.length > 0 ? events : undefined,
        role,
        unstable,
    });
}

/**
 * Take an explicitly named screenshot, recorded as a 'screenshot' event
 * carrying the name. If the page looks the same as the previous step, the
 * event simply joins that step's list. Captures even inside a
 * suppressScreenshots() block.
 */
export async function screenshot(page: Page, name: string): Promise<void> {
    await takeScreenshot(page, makeEvent('screenshot', name, getCallerLocation()), null, Date.now(), true);
}

export async function splitIntoRoles<const Names extends readonly string[]>(page: Page, ...names: Names): Promise<{ [K in Names[number]]: ShotestPage }> {
    if (names.length === 0) throw new Error('splitIntoRoles(page, ...) requires at least one role name');
    const browser = page.context().browser();
    if (!browser) throw new Error('ShoTest could not access a browser instance for splitIntoRoles(page, ...)');
    let currentUrl = 'about:blank';
    try { currentUrl = page.url(); } catch { }
    const result: Partial<Record<Names[number], ShotestPage>> = {};
    const splitPages = new Map<string, Page>();
    for (let i = 0; i < names.length; i++) {
        const role = String(names[i]).trim() as Names[number];
        if (!splitPages.has(role)) {
            if (splitPages.size === 0 && i === 0) splitPages.set(role, page);
            else {
                const clone = await browser.newPage();
                if (currentUrl && currentUrl !== 'about:blank') await clone.goto(currentUrl).catch(() => { });
                splitPages.set(role, wrapPage(clone));
            }
        }
        const rolePage = splitPages.get(role)!;
        setPageRole(rolePage, role);
        result[role] = rolePage as ShotestPage;
    }
    return result as { [K in Names[number]]: ShotestPage };
}

/**
 * Screenshot the page, write it to the pool under its pixel-content hash, and
 * return the hash. Identical frames — within this test or across tests — end
 * up as one file. HTML snapshots are keyed by the same hash.
 */
interface Capture {
    hash: string;
    /** How the screenshot is stored, when the regions test option split it. */
    regions?: RegionRecord[];
    /**
     * detectUnstable only: where a second capture differed from this one —
     * a box in CSS pixels, null when the two were not even the same size —
     * or undefined when they matched (or no check ran).
     */
    changedBox?: EventBox | null;
}

async function shoot(page: Page): Promise<Buffer | null> {
    try {
        // The stability stylesheet can't reach Web-Animations-API animations
        // (element.animate() knows no CSS); this finishes those before the
        // shot — finite ones jump to their end state, infinite ones are
        // canceled — so a mid-flight frame can't wobble the pixels.
        return stripPngMetadata(await page.screenshot({ fullPage: false, animations: 'disabled' }));
    } catch {
        return null; // page closed (e.g. test timed out)
    }
}

async function captureStep(page: Page): Promise<Capture | null> {
    const pngBuffer = await shoot(page);
    if (!pngBuffer) return null;
    const pixels = await decodePixels(pngBuffer);
    const hash = hashPixels(pixels);

    let changedBox: EventBox | null | undefined;
    if (currentDetectUnstable > 0) {
        // A frame that cannot hold still — an animated image, a video, a
        // canvas drawn every frame — passes every DOM-based check above;
        // only a second look tells. The box comes out in device pixels.
        await new Promise((r) => setTimeout(r, currentDetectUnstable));
        const again = await shoot(page);
        if (!again) return null;
        const diff = await diffImageBox(pngBuffer, again);
        if (diff === null) changedBox = null;
        else if (diff) {
            const viewport = page.viewportSize();
            const scale = viewport ? viewport.width / diff.imageWidth : 1;
            changedBox = roundBox({ x: diff.x * scale, y: diff.y * scale, width: diff.width * scale, height: diff.height * scale });
        }
    }

    const regions = currentRegions.length > 0 ? await splitIntoRegions(page, pixels) : undefined;
    if (regions) {
        for (const region of regions) await writePoolImage(region.image, () => encodePng(cropPixels(pixels, region)));
    } else {
        await writePoolImage(hash, async () => pngBuffer);
    }

    const basePath = path.join(currentPoolDir, hash);
    if (captureHtml && !fs.existsSync(basePath + '.body.html')) {
        try {
            const { body, head } = await page.evaluate(() => ({
                body: document.body.outerHTML.replace(/<path .*?<\/path>/g, ''),
                head: document.head.outerHTML,
            }));
            fs.writeFileSync(basePath + '.body.html', body, 'utf-8');
            fs.writeFileSync(basePath + '.head.html', head, 'utf-8');
        } catch { }
    }

    return { hash, regions, changedBox };
}

// Write-then-rename: a concurrent worker producing the same hash is writing
// the same bytes, and rename keeps readers from seeing either copy half-done.
async function writePoolImage(hash: string, encode: () => Promise<Buffer>): Promise<void> {
    const filePath = path.join(currentPoolDir, hash + '.png');
    if (fs.existsSync(filePath)) return;
    const tmpPath = filePath + '.tmp' + process.pid;
    fs.writeFileSync(tmpPath, await encode());
    fs.renameSync(tmpPath, filePath);
}

/**
 * The tiles the regions test option cuts a screenshot into, peeling strips
 * off the sides at the edges of the regions' elements; undefined when no
 * region took a part, leaving the screenshot whole.
 */
async function splitIntoRegions(page: Page, pixels: Pixels): Promise<RegionRecord[] | undefined> {
    const { viewportWidth, rects } = await page.evaluate((selectors) => ({
        viewportWidth: window.innerWidth,
        rects: selectors.map((selector) => {
            const rect = document.querySelector(selector)?.getBoundingClientRect();
            return rect && rect.width > 0 && rect.height > 0 ? { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right } : null;
        }),
    }), currentRegions.map((region) => region.selector));

    // In image pixels, rounded to whole ones; tiles stay within what is left.
    const scale = pixels.width / viewportWidth;
    const rest = { top: 0, left: 0, bottom: pixels.height, right: pixels.width };
    const edge = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value * scale)));
    const boxes: Array<Omit<RegionRecord, 'image'>> = [];
    const add = (name: string, left: number, top: number, right: number, bottom: number) => {
        if (right > left && bottom > top) boxes.push({ name, x: left, y: top, width: right - left, height: bottom - top });
    };
    currentRegions.forEach(({ name, side }, i) => {
        const rect = rects[i];
        if (!rect) return;
        if (side === 'top') {
            const at = edge(rect.bottom, rest.top, rest.bottom);
            add(name, rest.left, rest.top, rest.right, at);
            rest.top = at;
        } else if (side === 'bottom') {
            const at = edge(rect.top, rest.top, rest.bottom);
            add(name, rest.left, at, rest.right, rest.bottom);
            rest.bottom = at;
        } else if (side === 'left') {
            const at = edge(rect.right, rest.left, rest.right);
            add(name, rest.left, rest.top, at, rest.bottom);
            rest.left = at;
        } else {
            const at = edge(rect.left, rest.left, rest.right);
            add(name, at, rest.top, rest.right, rest.bottom);
            rest.right = at;
        }
    });
    add('main', rest.left, rest.top, rest.right, rest.bottom);
    if (boxes.length < 2) return undefined;
    return boxes.map((box) => ({ ...box, image: hashPixels(cropPixels(pixels, box)) }));
}

// ── Locator wrapping ───────────────────────────────────────────────

function wrapLocator(actualLocator: Locator, actualPage: Page): Locator {
    const wrapped = Object.create(actualLocator) as any;

    const actionMethods = ['click', 'fill', 'type', 'press', 'check', 'uncheck', 'selectOption', 'hover', 'dblclick', 'clear'];
    // Actions that leave the mouse on their target (see releaseStaleHover).
    const pointerMethods = ['click', 'dblclick', 'check', 'uncheck', 'hover'];
    for (const method of actionMethods) {
        wrapped[method] = async function (...args: any[]) {
            const loc = getCallerLocation();
            const stepStartTimeMs = Date.now();
            lastStepLocation = loc;
            const short = typeof args[0] === 'string' ? method + ' ' + JSON.stringify(args[0]) : method;
            const failureText = `Locator ${actualLocator} failed ${short}`;
            pendingFailureText = failureText;
            try {
                let box: EventBox | null = null;
                if (!screenshotsSuppressed()) {
                    // Capture *before* the action runs: the shot shows the
                    // page the action found, with the event box marking what
                    // it targeted. The action's effect shows in the next step.
                    // The box marks the element at rest (see settleInView),
                    // where both the shot and the action find it: Playwright's
                    // own actionability wait only covers the element holding
                    // still, not the page.
                    const settle = await settleInView(actualLocator, actualPage, 3000);
                    box = await actualLocator.boundingBox().catch(() => null);
                    if (!box) {
                        throw new Error(failureText);
                    }
                    await takeScreenshot(actualPage, makeEvent('action', short, loc, box), settle, stepStartTimeMs);
                } else {
                    // Skip the capture, not the settling: an action on a
                    // still-moving page can land beside its target. Nothing
                    // is captured here, so a busy marker — which holds
                    // captures — is not waited on.
                    await settlePage(actualPage, { capture: false });
                }
                const pointer = pointerMethods.includes(method) ? await pointerTarget(actualLocator, box, args[0]?.position) : null;
                const result = await (actualLocator as any)[method](...args);
                if (pointer) {
                    pointerTargets.get(actualPage)?.parent.dispose().catch(() => {});
                    pointerTargets.set(actualPage, pointer);
                }
                pendingFailureText = '';
                return result;
            } catch (error: any) {
                if (!(error instanceof StabilityError)) {
                    await takeScreenshot(actualPage, makeEvent('error', failureText, loc), null, stepStartTimeMs, true).catch(() => {});
                    failureCaptured = true;
                    stripShotestFrames(error);
                }
                throw error;
            }
        };
    }

    wrapped._expect = async function (method: string, options: any) {
        const loc = getCallerLocation();
        const stepStartTimeMs = Date.now();
        lastStepLocation = loc;
        const label = describeExpectation(method, options);
        const failureText = `${label} failed`;
        pendingFailureText = failureText;
        try {
            const result = await (actualLocator as any)._expect(method, options);
            if (!screenshotsSuppressed()) {
                const { box, settle } = await locatorEventBox(actualLocator, actualPage);
                await takeScreenshot(actualPage, makeEvent('assert', withTarget(label, box, actualLocator), loc, box), settle, stepStartTimeMs);
            }
            pendingFailureText = '';
            return result;
        } catch (error: any) {
            if (!(error instanceof StabilityError)) {
                const { box, settle } = await locatorEventBox(actualLocator, actualPage);
                await takeScreenshot(actualPage, makeEvent('error', withTarget(failureText, box, actualLocator), loc, box), settle, stepStartTimeMs, true).catch(() => {});
                failureCaptured = true;
            }
            throw error;
        }
    };

    wrapped.waitFor = async function (options?: any) {
        const loc = getCallerLocation();
        const stepStartTimeMs = Date.now();
        lastStepLocation = loc;
        await (actualLocator as any).waitFor(options);
        if (!screenshotsSuppressed()) {
            const { box, settle } = await locatorEventBox(actualLocator, actualPage);
            const label = options?.state ? `waitFor ${options.state}` : 'waitFor';
            await takeScreenshot(actualPage, makeEvent('check', withTarget(label, box, actualLocator), loc, box), settle, stepStartTimeMs);
        }
    };

    const inspectionMethods = ['textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isChecked', 'isEditable'];
    for (const method of inspectionMethods) {
        wrapped[method] = async function (...args: any[]) {
            const loc = getCallerLocation();
            const stepStartTimeMs = Date.now();
            lastStepLocation = loc;
            const label = describeLocatorInspection(method, args);
            const failureText = `Locator ${actualLocator} failed ${label}`;
            pendingFailureText = failureText;
            try {
                const result = await (actualLocator as any)[method](...args);
                if (!screenshotsSuppressed()) {
                    const { box, settle } = await locatorEventBox(actualLocator, actualPage);
                    await takeScreenshot(actualPage, makeEvent('check', withTarget(label, box, actualLocator), loc, box), settle, stepStartTimeMs);
                }
                pendingFailureText = '';
                return result;
            } catch (error) {
                if (!(error instanceof StabilityError)) {
                    const { box, settle } = await locatorEventBox(actualLocator, actualPage);
                    await takeScreenshot(actualPage, makeEvent('error', failureText, loc, box), settle, stepStartTimeMs, true).catch(() => {});
                    failureCaptured = true;
                }
                throw error;
            }
        };
    }

    const locatorReturning = ['locator', 'filter', 'nth', 'first', 'last', 'getByText', 'getByRole', 'getByPlaceholder', 'getByLabel', 'getByTestId', 'getByAltText', 'getByTitle'];
    for (const method of locatorReturning) {
        wrapped[method] = function (...args: any[]) {
            const sub = (actualLocator as any)[method](...args);
            return wrapLocator(sub, actualPage);
        };
    }

    return wrapped;
}

// ── Page wrapping ──────────────────────────────────────────────────

function wrapPage(actualPage: Page): ShotestPage {
    const wrapped = Object.create(actualPage) as any;
    wrapped._shotestActualPage = actualPage;

    const locatorReturning = ['locator', 'getByText', 'getByRole', 'getByPlaceholder', 'getByLabel', 'getByTestId', 'getByAltText', 'getByTitle'];
    for (const method of locatorReturning) {
        wrapped[method] = function (...args: any[]) {
            const loc = (actualPage as any)[method](...args);
            return wrapLocator(loc, actualPage);
        };
    }

    wrapped.describe = function (text: string) {
        // A pending event, like goto: it attaches to the next capture, right
        // before the events that follow it — which is where the header
        // belongs, even when that capture merges into the previous step.
        pendingEvents.push(makeEvent('describe', String(text), getCallerLocation()));
    };

    // Page-level commands (navigation, viewport) take no screenshot of their
    // own: the frame right after them is rarely interesting, and the next
    // primitive's capture shows where they led. Each queues a pending 'page'
    // event that lands beneath that capture — reading as "how the page got
    // here", which is why the review app renders these rows dimmed.
    const pageCommands: Record<string, (args: any[]) => string> = {
        goto: (args) => 'goto ' + args[0],
        reload: () => 'reload',
        goBack: () => 'goBack',
        goForward: () => 'goForward',
        setViewportSize: (args) => `setViewportSize ${args[0]?.width}×${args[0]?.height}`,
    };
    for (const [method, message] of Object.entries(pageCommands)) {
        wrapped[method] = async function (...args: any[]) {
            const loc = getCallerLocation();
            lastStepLocation = loc;
            const result = await (actualPage as any)[method](...args);
            if (!screenshotsSuppressed()) {
                pendingEvents.push(makeEvent('page', message(args), loc));
            }
            return result;
        };
    }

    wrapped.waitForTimeout = async function (timeout: number) {
        const loc = getCallerLocation();
        const stepStartTimeMs = Date.now();
        lastStepLocation = loc;
        await actualPage.waitForTimeout(timeout);
        if (!screenshotsSuppressed()) {
            await takeScreenshot(actualPage, makeEvent('wait', `waitForTimeout ${timeout}ms`, loc), null, stepStartTimeMs);
        }
    };

    return wrapped as ShotestPage;
}

// ── Test fixture ───────────────────────────────────────────────────

function getTestTitle(testInfo: TestInfo): string {
    return testTitle(testInfo.titlePath, testInfo.project.name, testInfo.file);
}

// The source tree this run is on, as hashed by `shotest test` (see
// sourceTreeHash); unset when it could not tell.
const sourceTree = process.env.SHOTEST_TREE || undefined;
const runAll = !!process.env.SHOTEST_RUN_ALL;

/**
 * Where the result cache keeps this run's results (see cache.ts), or
 * undefined when the run has no use for it: its source tree is unknown, or
 * it is in video mode, which captures nothing.
 */
function cachedResultsDir(testInfo: TestInfo): string | undefined {
    if (!sourceTree || !process.env.SHOTEST_CACHE_DIR || detectVideoMode(testInfo)) return undefined;
    // What renders: the container image `shotest test` runs in, or else the
    // Playwright that is installed.
    const renderer = process.env.SHOTEST_RENDERER || `native-${testInfo.config.version}`;
    return cacheResultsDir(process.env.SHOTEST_CACHE_DIR, sourceTree, renderer);
}

export const test = baseTest.extend<ShotestTestOptions & { page: ShotestPage; skipUnchanged: void }>({
    busySelector: ['', { option: true }],
    regions: [[], { option: true }],
    detectUnstable: [parseDetectUnstable(process.env.SHOTEST_DETECT_UNSTABLE) || false, { option: true }],
    failOnPageError: [true, { option: true }],
    // Injected here rather than through defineConfig so it lands after all
    // config/project merging, and only for the browser it belongs to.
    launchOptions: [async ({ launchOptions, browserName }, use) => {
        if (browserName === 'chromium') {
            await use({ ...launchOptions, args: [...(launchOptions.args ?? []), ...CHROMIUM_DETERMINISM_ARGS] });
        } else {
            await use(launchOptions);
        }
    }, { scope: 'worker' }],
    // A test that already passed on this very source tree has nothing new to
    // show: it is skipped, with its result taken from the cache.
    skipUnchanged: [async ({}, use, testInfo) => {
        const identity = { file: path.relative(process.cwd(), testInfo.file), title: getTestTitle(testInfo) };
        const cached = cachedResultsDir(testInfo);
        if (cached && !runAll && restoreResult(identity, cached, path.dirname(testInfo.outputDir))) {
            testInfo.skip(true, 'passed on this source tree before');
        }
        await use();
    }, { auto: true }],
    page: async ({ page, busySelector, detectUnstable, failOnPageError, regions }, use, testInfo) => {
        const actualPage = page;
        const videoMode = detectVideoMode(testInfo);

        // Playwright's per-test output dir sits directly under the root results
        // dir; the flat screenshot pool and test JSONs live in that root.
        const outDir = testInfo.outputDir;
        const poolDir = path.dirname(outDir);
        currentPoolDir = poolDir;
        currentBusySelector = busySelector;
        currentRegions = regions;
        currentDetectUnstable = parseDetectUnstable(detectUnstable);
        currentSteps = [];
        lastStepLocation = null;
        pendingFailureText = '';
        pendingEvents = [];
        suppressDepth = 0;
        failureCaptured = false;

        fs.mkdirSync(poolDir, { recursive: true });

        // Set video mode flag and inject appropriate CSS
        await actualPage.addInitScript(({ isVideoMode, videoCss, stabilityCss }: { isVideoMode: boolean; videoCss: string; stabilityCss: string }) => {
            (window as any).__VIDEO_MODE__ = isVideoMode;
            const style = document.createElement('style');
            if (isVideoMode) {
                Object.defineProperty(navigator, 'webdriver', { get: () => false });
                style.textContent = videoCss;
            } else {
                style.textContent = stabilityCss;

                // Fast-forward every animation and transition to its end the
                // frame it appears, so nothing spends wall-clock time
                // animating — which would otherwise stall actionability waits
                // and retried assertions for the full duration. The browser
                // dispatches the real transitionend/animationend on finish(),
                // so app cleanup proceeds as in production, just early.
                // Author durations stay untouched: `transition: none` would
                // suppress those events (apps then hang on fallback timers
                // that captures race), and a forced 1ms duration resurrects
                // transitions an author deliberately zeroed — e.g. the common
                // `visibility 0s` on entry, which must flip instantly because
                // a hidden element refuses focus().
                const fastForward = () => {
                    try {
                        for (const animation of document.getAnimations()) {
                            // A finished animation lingers in getAnimations()
                            // while a forwards fill keeps it in effect; leave
                            // it, or finish() would re-queue finish events.
                            if (animation.playState === 'finished') continue;
                            // finish() throws on an animation with no end
                            // (iterations: Infinity); cancel those, leaving
                            // the underlying style, as
                            // screenshot({animations:'disabled'}) would.
                            try { animation.finish(); } catch { try { animation.cancel(); } catch { } }
                        }
                    } catch { }
                    requestAnimationFrame(fastForward);
                };
                requestAnimationFrame(fastForward);

                // The `scroll-behavior: auto !important` in that CSS only governs
                // scrolls that don't name a behavior themselves — an explicit
                // `el.scrollBy({behavior: 'smooth'})` beats the stylesheet and
                // animates anyway. Such a scroll keeps running under the assertion
                // that follows it, so the screenshot catches the scroller wherever
                // the animation had got to. Rewrite the request to an instant one.
                const instant = (options: unknown) =>
                    options && typeof options === 'object' ? { ...options, behavior: 'instant' } : options;
                for (const target of [Element.prototype, window] as any[]) {
                    for (const name of ['scroll', 'scrollTo', 'scrollBy']) {
                        const original = target[name];
                        if (typeof original !== 'function') continue;
                        target[name] = function (this: unknown, ...args: unknown[]) {
                            // Only the options form carries a behavior; `scrollTo(x, y)`
                            // takes its cue from the CSS, which is already instant.
                            return original.apply(this, args.length === 1 ? [instant(args[0])] : args);
                        };
                    }
                }
                const scrollIntoView = Element.prototype.scrollIntoView;
                Element.prototype.scrollIntoView = function (this: Element, arg?: unknown) {
                    // `scrollIntoView(true|false|undefined)` defers to the CSS too.
                    return scrollIntoView.call(this, instant(arg) as ScrollIntoViewOptions);
                };
            }
            if (document.head) document.head.appendChild(style);
            else document.addEventListener('DOMContentLoaded', () => document.head.appendChild(style));
        }, { isVideoMode: videoMode, videoCss: VIDEO_INIT_CSS, stabilityCss: STABILITY_STYLE });

        const pageErrors: string[] = [];
        actualPage.on('console', (msg) => {
            const text = stripAnsi(msg.text());
            const type = msg.type();
            recordConsoleEvent(type, text, normalizeConsoleSource(msg.location()));
            console.log(`Browser ${type}: ${text}`);
            if (failOnPageError === 'console' && type === 'error') pageErrors.push(text);
        });
        actualPage.on('pageerror', (err) => {
            const text = stripAnsi(String(err.stack || err.message || err));
            recordConsoleEvent('error', text);
            console.error('BROWSER ERROR:', text);
            if (failOnPageError) pageErrors.push(text);
        });

        if (videoMode) {
            // No wrapping in video mode, but page.describe() must still exist
            // (as a no-op) so scripts run unchanged.
            const veneer = Object.create(actualPage) as any;
            veneer.describe = () => { };
            await use(veneer as ShotestPage);
        } else {
            const wrappedPage = wrapPage(actualPage);
            await use(wrappedPage);
        }

        // Console output never triggers a screenshot. The screenshot set must be a
        // function of the test's actions alone: a console message can arrive at any
        // moment (e.g. a framework's perf-timing debug log fired by the last action's
        // reactive update — more likely under load), so screenshotting on one would
        // make the frame set flaky. Any events still pending after the final capture
        // (trailing console output, or a page command like goto with nothing after
        // it) are folded into the last step so they aren't lost from the report.
        const lastImageStep = [...currentSteps].reverse().find((step) => !('gap' in step));
        if (pendingEvents.length > 0 && lastImageStep && 'image' in lastImageStep) {
            lastImageStep.events = [...(lastImageStep.events ?? []), ...pendingEvents];
        }
        pendingEvents = [];

        // A test that passed fails on the errors its page raised (see
        // failOnPageError), thrown once the record says so.
        const pageError = testInfo.status === 'passed' && pageErrors.length > 0
            ? `The page raised ${pageErrors.length === 1 ? 'an error' : `${pageErrors.length} errors`}, the first: ${pageErrors[0]}`
            : null;
        const status = pageError ? 'failed' : testInfo.status;

        // Determine error info
        const errorObj = testInfo.error as any;
        let errorMessage: string | null = null;
        let errorSource: string | null = null;
        let errorStack: string | null = null;

        if (status === 'failed' || status === 'timedOut') {
            const rawStack = errorObj ? String(errorObj.stack || errorObj.message || '') : '';
            const failureLoc = getLocationFromStack(rawStack) || lastStepLocation || { file: testInfo.file, line: testInfo.line };

            errorMessage = stripAnsi(pendingFailureText || pageError || (errorObj ? String(errorObj.message || errorObj.value || status) : `Test ${status}`));
            errorSource = `${path.relative(process.cwd(), failureLoc.file)}:${failureLoc.line}`;
            errorStack = errorObj ? stripAnsi(rawStack) || null : null;

            // Only capture if our action/expect wrappers didn't already
            if (!videoMode && !failureCaptured) {
                await takeScreenshot(actualPage, makeEvent('error', errorMessage, failureLoc), null, Date.now(), true).catch(() => {});
            }

            let currentUrl = '';
            try { currentUrl = actualPage.url(); } catch { currentUrl = 'unavailable'; }

            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(path.join(outDir, 'error.txt'), [
                `Test: ${testInfo.title}`,
                `Status: ${status}`,
                `Duration: ${testInfo.duration}ms`,
                `URL: ${currentUrl}`,
                `Source: ${errorSource}`,
                `Message: ${errorMessage}`,
                errorStack ? `Exception: ${errorStack}` : '',
            ].filter(Boolean).join('\n') + '\n', 'utf-8');
        }

        const record: TestRecord = {
            file: path.relative(process.cwd(), testInfo.file),
            title: getTestTitle(testInfo),
            line: testInfo.line,
            status: status || 'unknown',
            duration: testInfo.duration,
            error: errorMessage,
            errorSource: errorSource,
            errorStack: errorStack,
            steps: currentSteps,
            tree: sourceTree,
        };
        writeTestRecord(poolDir, record);
        const cached = cachedResultsDir(testInfo);
        if (cached && status === 'passed') storeResult(record, poolDir, cached);
        if (pageError) throw new Error(pageError);
    },
});

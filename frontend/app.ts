import A from 'aberdeen';
import * as route from 'aberdeen/route';
import * as S from 'staffa';
import {
  camera,
  check,
  chevronDown,
  chevronUp,
  circleAlert,
  circleCheck,
  clockAlert,
  eye,
  foldHorizontal,
  house,
  loaderCircle,
  messageSquarePlus,
  messageSquareText,
  trash2,
  triangleAlert,
  unfoldHorizontal,
  x,
} from 'staffa/icons.js';

type ConsoleTone = 'error' | 'warning' | 'info' | 'debug' | 'log';
type StepChange = 'changed' | 'unchanged' | 'removed' | 'new';
// Which side of a changed step is on show: pinned via its header buttons
// ('diff' overlays the two sides as an amplified difference), or 'auto' —
// following the global flip.
type StepSide = 'accepted' | 'current' | 'diff' | 'auto';

interface TestSummary {
  id: string;
  file: string;
  line: number;
  title: string;
  status: string;
  hasChanges: boolean;
  // An accepted baseline whose test is gone.
  orphaned: boolean;
  // The result is of code that has changed since.
  stale: boolean;
  // Marked accepted in this review (applied only once the review is).
  accepted: boolean;
  comments: number;
}

interface TestRecord {
  file: string;
  title: string;
  error?: string;
  errorSource?: string;
  errorStack?: string;
}

interface EventBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface StepEvent {
  type: string;
  message: string;
  box?: EventBox;
  source?: string;
  duration?: number;
  // The browser console level (log, warning, error, ...). Console events only.
  consoleType?: string;
}

interface ReviewStep {
  // Gap steps (suppressScreenshots) carry a text per side; image steps a hash
  // plus the list of events (actions, checks) recorded on that screenshot.
  acceptedGap?: string;
  currentGap?: string;
  // Where suppressScreenshots() was called, like "tests/my.spec.ts:10".
  gapSource?: string;
  acceptedImage?: string;
  currentImage?: string;
  acceptedEvents?: StepEvent[];
  currentEvents?: StepEvent[];
  // CSS-pixel viewport of the capture, for mapping event boxes onto the image.
  viewport?: { width: number; height: number };
  role?: string;
  // Why the current capture was not taken at rest: the page never settled
  // (what was last seen moving), or a detectUnstable second capture differed.
  unstable?: string;
  // The regions whose change here is accepted on the overview.
  regionsAccepted: string[];
  changed: boolean;
}

// Whether the two sides' event lists describe the same things happening.
// Identity is the message alone — messages are type-prefixed by construction
// ('click "Submit"', 'goto /'), and comparing types too would flag renamed
// event types (2.0 baselines say 'goto' where newer runs say 'page') as
// differing lists. Console rows are ignored: their timing shifts run to run.
// Boxes, sources and durations are display detail, not identity.
function sameSignificantEvents(accepted: StepEvent[] = [], current: StepEvent[] = []): boolean {
  const a = accepted.filter((event) => event.type !== 'console');
  const c = current.filter((event) => event.type !== 'console');
  return a.length === c.length && a.every((event, i) => event.message === c[i].message);
}

interface ReviewComment {
  text: string;
  // The step it is on, by index; none when this run no longer has the
  // screenshot it was made on.
  step?: number;
}

interface TestDetail {
  manifest: TestRecord | null;
  steps: ReviewStep[];
  orphaned: boolean;
  accepted: boolean;
  // Its changes are all region changes accepted on the overview, which makes
  // it count as accepted.
  regionsCover: boolean;
  comments: ReviewComment[];
}

// A change to a region (see the regions test option) that several
// screenshots share, accepted for all of them at once.
interface RegionChange {
  key: string;
  name: string;
  from: string;
  to: string;
  steps: number;
  tests: number;
  accepted: boolean;
  // The part of the region the change is in, in image pixels.
  area: EventBox;
}

// How the review server is doing. Everything this app offers — accepting,
// commenting, even the images — comes from that one server, so a connection
// that is down (or was never there) is worth stating up front rather than
// letting clicks fail one at a time.
//
// 'applied' and 'discarded' are the same silence with a known cause: the
// server exits once the review is applied or discarded. That is the ending,
// not a failure, and is worded as such.
type Connection = 'ok' | 'lost' | 'applied' | 'discarded';

interface ReviewState {
  tests: TestSummary[];
  regionChanges: RegionChange[];
  loadingTests: boolean;
  scale: number;
  toggleShowNew: boolean;
  connection: Connection;
}

const state = A.proxy<ReviewState>({
  tests: [],
  regionChanges: [],
  loadingTests: true,
  scale: 0.6,
  toggleShowNew: true,
  connection: 'ok',
});

// Detail data lives per open panel (a pinned test panel keeps showing its own
// test), registered by path so the global keyboard handler can find the one
// the URL is on.
interface TestPanelCtx {
  id: string;
  // Marks the panel's list of steps, whose children are the steps in order.
  stepsClass: string;
  // `unfolded`: the steps of folded runs of unchanged steps the reviewer
  // opened (see renderSteps), kept across reloads of the detail.
  $local: { detail: TestDetail | null; loading: boolean; unfolded: Record<number, boolean> };
  reload: () => Promise<void>;
}

const testPanelCtxs = new Map<string, TestPanelCtx>();

// Always use light mode.
S.setDarkMode(false);

// Drives the automatic flip of changed steps whose side is on 'auto'.
setInterval(() => {
  state.toggleShowNew = false;
  setTimeout(() => {
    state.toggleShowNew = true;
  }, 500);
}, 1500);

// ── Scoped styles for the few custom bits Staffa doesn't cover ──────

// The screenshot stage. The `.marks` layer shares the image's grid cell, so
// an event's viewport box can be placed with percentages — correct at any
// zoom or devicePixelRatio. For changed steps two images stack in that cell
// (inside `.shots`, so a filter can hit their composite without touching the
// marks): the accepted one fully opaque below, the current one fading in and
// out above it — so mid-fade shows a true blend of the two, never the
// background (both at half opacity would darken the picture). When the images
// differ in size and the current one is on show, the larger accepted image
// would stick out around it; `.covered` hides it then, delayed past the fade
// so it is still visible while the current image is translucent.
// Pinning a step's Diff button puts the stage in `.diff`: the top image goes
// fully opaque in difference blend mode, and the stack is turned grayscale
// and brightened so hard it becomes a binary mask — unchanged pixels stay
// black, any changed pixel (even off by 1/255 on one channel) goes white.
// The `.diff .top` rules must come after `.top.visible` (equal specificity)
// to win while diffing.
const shotStyle = A.insertCss({
  '&': 'position:relative width:max-content max-width:100%',
  '.stage': 'display:inline-grid overflow:hidden border-radius:4px vertical-align:top',
  '.shots': 'grid-area:1/1 display:grid',
  '.stage img': 'grid-area:1/1 display:block max-width:none border-radius:4px',
  '.top': 'opacity:0 transition: opacity 120ms linear;',
  '.top.visible': 'opacity:1',
  '.bottom': 'transition: visibility 0s linear;',
  '.bottom.covered': 'visibility:hidden; transition: visibility 0s linear 140ms;',
  // 255² brightness: grayscale() weighs blue at only ~7%, so a 1/255 diff on
  // blue alone yields a luminance of ~0.07/255 — ×255² still clears full white.
  '.diff .shots': 'filter: grayscale(1) brightness(65025);',
  '.diff .top': 'opacity:1 transition:none mix-blend-mode:difference',
  '.marks': 'grid-area:1/1 position:relative pointer-events:none z-index:2',
  '.eventBox': 'position:absolute border: 2px solid; border-radius:4px',
  '.eventBox.flash': 'animation: shotest-mark-flash 600ms ease-in-out;',
  // A screenshot with comments: open comments are what most needs doing.
  '.stage.commented': 'outline: 3px solid $s-danger; outline-offset:4px;',
  '.commentBadge': 'position:absolute top:-0.9rem right:-0.9rem z-index:3 display:flex align-items:center gap:0.3rem pv:0.25rem ph:0.6rem r:99px background:$s-danger color:#fff font-weight:700 box-shadow: 0 2px 8px rgba(15, 23, 42, 0.35);',
});

// The shared shape of all pills: step status, step counts, role labels.
// Meaning is never carried by colour alone — every pill spells itself out.
const chipStyle = A.insertCss(
  'display:inline-flex align-items:center gap:0.3rem font-size:0.72em font-weight:700 line-height:1.5 pv:0.05rem ph:0.5rem r:99px text-transform:uppercase letter-spacing:0.04em white-space:nowrap',
);

// The step tag and its Accepted/Current side buttons form one attached pill
// group: the tag loses its right rounding, the last button gets it back. A
// pinned side is filled like a pressed control; in auto mode the side on show
// right now is merely tinted, so "showing" reads differently from "pinned".
const tagAttachedStyle = A.insertCss('border-radius: 99px 0 0 99px;');
const sideButtonStyle = A.insertCss({
  '&': 'appearance:none display:inline-flex align-items:center m:0 pv:0 ph:0.5rem font-family:inherit font-size:0.72em font-weight:600 line-height:1.5 letter-spacing:0.04em text-transform:uppercase white-space:nowrap cursor:pointer border: 1px solid $s-faint; border-left-width:0 border-radius:0 background:$s-bg color:$s-muted',
  '&:last-child': 'border-radius: 0 99px 99px 0;',
  '&.showing': 'background:$s-faint color:$s-text',
  '&.pinned': 'background:$s-primary border-color:$s-primary color:#fff',
});

// A thin, borderless range slider in the brand colour. The filled portion is a
// `--fill`-sized gradient overlay on a faint track (set reactively for WebKit;
// Firefox fills `::-moz-range-progress` on its own).
const sliderStyle = A.insertCss({
  '&': 'appearance:none -webkit-appearance:none width:64px height:14px background:transparent cursor:pointer',
  '&::-webkit-slider-runnable-track': 'height:4px border-radius:99px background-color:$s-faint background-image: linear-gradient( $s-primary, $s-primary ); background-repeat:no-repeat; background-size: var(--fill, 0%) 100%;',
  '&::-webkit-slider-thumb': 'appearance:none -webkit-appearance:none width:13px height:13px margin-top:-5px border-radius:50% background:$s-primary',
  '&::-moz-range-track': 'height:4px border-radius:99px background:$s-faint',
  '&::-moz-range-progress': 'height:4px border-radius:99px background:$s-primary',
  '&::-moz-range-thumb': 'width:13px height:13px border:0 border-radius:50% background:$s-primary',
});

A.insertGlobalCss({
  '@keyframes shotest-spin': { to: 'transform:rotate(360deg)' },
  // Two quick opacity dips, catching the eye when a hovered event row
  // singles out its viewport box on the screenshot.
  '@keyframes shotest-mark-flash': {
    '0%': 'opacity:1',
    '25%': 'opacity:0.15',
    '50%': 'opacity:1',
    '75%': 'opacity:0.15',
    '100%': 'opacity:1',
  },
});
const spinStyle = A.insertCss('animation: shotest-spin 1s linear infinite;');

const kbdStyle = A.insertCss(
  'font-family:ui-monospace,monospace font-size:0.8em pv:0.05rem ph:0.4rem r:4px border: 1px solid $s-faint; background:$s-bg display:inline-block min-width:1.5em text-align:center',
);

// ── Data loading ────────────────────────────────────────────────────

function hrefForTest(id: string): string {
  return `/test/${encodeURIComponent(id)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    // `fetch` rejects — rather than resolving with a bad status — exactly when
    // no answer came back at all: the server is down or unreachable.
    if (state.connection === 'ok') state.connection = 'lost';
    throw error;
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error((body as { error?: string } | null)?.error || `${response.status} ${response.statusText}`);
  }
  return body as T;
}

// A failed request is worth a toast only while the server is up: once the
// connection dialog is on screen it has already given the reason, and every
// request in flight would otherwise repeat it.
function reportFailure(title: string, error: unknown): void {
  if (state.connection !== 'ok') return;
  S.toast({ title, message: errorMessage(error), type: 'danger' });
}

const PING_INTERVAL_MS = 3000;

// Notice a server that goes away while the page just sits there — otherwise
// the first sign would be a button that does nothing, possibly much later.
async function pingServer(): Promise<void> {
  if (state.connection === 'applied' || state.connection === 'discarded') return;
  try {
    await fetchJson('/api/ping');
    // Back up. That is a new server process, quite possibly on new results,
    // so reload rather than carry on with what this page still has.
    if (state.connection === 'lost') location.reload();
  } catch { }
}

setInterval(() => void pingServer(), PING_INTERVAL_MS);

// The dialog is modal and cannot be dismissed: there is nothing useful to do
// on the page behind it, and clicking it away would only invite that.
A.derive(() => {
  const connection = state.connection;
  if (connection === 'ok') return;
  void S.dialog({
    allowCancel: false,
    header: connection === 'lost' ? 'No connection to the review server' : `Review ${connection}`,
    content: () => {
      if (connection !== 'lost') {
        A('p m:0 #', connection === 'applied'
          ? 'Your decisions and comments have been written to the accepted baselines.'
          : 'Nothing was changed.');
        A('p m:0 color:$s-muted #Please close this window.');
      } else {
        A('p m:0 #This page cannot reach the ShoTest review server, so nothing on it can be loaded or accepted.');
        A('p m:0 color:$s-muted rich=', 'It was probably stopped. Run `npx shotest review` again and this page will pick it up by itself.');
      }
    },
  });
});

async function fetchTests(): Promise<void> {
  state.loadingTests = true;
  try {
    const [tests, regionChanges] = await Promise.all([
      fetchJson<TestSummary[]>('/api/tests'),
      fetchJson<RegionChange[]>('/api/regions'),
    ]);
    tests.sort((a, b) =>
      // Orphaned baselines have no source file to sort by; they go last.
      Number(a.orphaned) - Number(b.orphaned)
      || a.file.localeCompare(b.file)
      || a.line - b.line
      || a.title.localeCompare(b.title),
    );
    // Update in place (instead of replacing the array) so only tests that
    // actually changed redraw — keeping the nav pane's DOM and scroll intact.
    A.copy(state, 'tests', tests);
    A.copy(state, 'regionChanges', regionChanges);
  } catch (error) {
    reportFailure('Could not load tests', error);
  } finally {
    state.loadingTests = false;
  }
}

// A test with visual changes to review that has neither been accepted nor
// commented on (a comment says "not like this").
function isUndecided(test: TestSummary): boolean {
  return test.hasChanges && !test.accepted && test.comments === 0;
}

// Asks which of a test's comments accepting it resolves, all of them ticked to
// start with. Resolves to their indexes, or null when the reviewer cancels.
function chooseResolvedComments(comments: ReviewComment[]): Promise<number[] | null> {
  const $resolved = A.proxy(comments.map(() => true));
  let result: number[] | null = null;
  return new Promise((resolve) => {
    void S.dialog({
      header: 'Accept, and resolve which comments?',
      attrs: 'width:min(90vw,36rem)',
      content: (close) => {
        A('p m:0 #Ticked comments are removed. The others stay open on the new baseline: the test still needs attention, and its next review shows what changed since.');
        comments.forEach((comment, index) => {
          S.checkbox({
            bind: A.ref($resolved, index),
            label: () => A('span white-space:pre-wrap word-break:break-word', () => {
              if (comment.step !== undefined) A('span color:$s-muted #', `Screenshot ${comment.step + 1}: `);
              A('#', comment.text);
            }),
          });
        });
        A('div display:flex justify-content:flex-end gap:0.5rem', () => {
          S.button({ content: 'Cancel', attrs: '.neutral', click: close });
          S.button({
            content: 'Accept',
            icon: check,
            click: () => {
              result = comments.flatMap((_, index) => $resolved[index] ? [index] : []);
              close();
            },
          });
        });
      },
      onClose: () => resolve(result),
    });
  });
}

// Accepting takes the test's new screenshots as its baseline. Its comments
// are another matter: those the reviewer does not resolve here stay open.
async function setAccepted(ctx: TestPanelCtx, accepted: boolean): Promise<void> {
  const detail = ctx.$local.detail;
  let resolved: number[] = [];
  // A deleted baseline takes its comments along anyway.
  if (accepted && detail && !detail.orphaned && detail.comments.length > 0) {
    const chosen = await chooseResolvedComments(detail.comments);
    if (!chosen) return;
    resolved = chosen;
  }
  const acceptedIndex = state.tests.findIndex((test) => test.id === ctx.id);
  try {
    // Last first, so the indexes still to go stay valid.
    for (const index of resolved.reverse()) {
      await fetchJson(`/api/comments/${encodeURIComponent(ctx.id)}/${index}`, { method: 'DELETE' });
    }
    await fetchJson(`/api/accepted/${encodeURIComponent(ctx.id)}`, { method: accepted ? 'PUT' : 'DELETE' });
  } catch (error) {
    reportFailure('Could not save that', error);
    return;
  }
  await fetchTests();
  if (!accepted) {
    await ctx.reload();
    return;
  }

  // On to the next test needing review, or back to the overview when this was
  // the last one. Everything navigates by swapping the whole (single-pane)
  // stack, the same thing every link does under `linkNavigation: 'open'`.
  const next = findNextUndecidedTestId(Math.max(0, acceptedIndex));
  void shell.openPanelStack(next ? hrefForTest(next) : '/');
}

async function setRegionAccepted(key: string, accepted: boolean): Promise<void> {
  try {
    await fetchJson(`/api/regions/${encodeURIComponent(key)}`, { method: accepted ? 'PUT' : 'DELETE' });
  } catch (error) {
    reportFailure('Could not save that', error);
    return;
  }
  await fetchTests();
}

// Asks for a comment's text: Ctrl+Enter saves it. Resolves to null when the
// reviewer cancels.
function askCommentText(): Promise<string | null> {
  const $comment = A.proxy({ text: '' });
  let result: string | null = null;
  return new Promise((resolve) => {
    void S.dialog({
      header: 'Comment on this screenshot',
      attrs: 'width:min(90vw,36rem)',
      content: (close) => {
        const save = () => {
          result = $comment.text;
          close();
        };
        A('div keydown=', (event: KeyboardEvent) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) save();
        }, () => {
          S.textarea({ bind: A.ref($comment, 'text'), placeholder: 'What is not right here?' });
        });
        A('div display:flex justify-content:flex-end gap:0.5rem', () => {
          S.button({ content: 'Cancel', attrs: '.neutral', click: close });
          S.button({ content: 'Save', click: save });
        });
      },
      onClose: () => resolve(result),
    });
  });
}

async function addComment(ctx: TestPanelCtx, step: number): Promise<void> {
  const text = (await askCommentText())?.trim();
  if (!text) return;
  try {
    await fetchJson(`/api/comments/${encodeURIComponent(ctx.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ step, text }),
    });
  } catch (error) {
    reportFailure('Could not save the comment', error);
    return;
  }
  await Promise.all([fetchTests(), ctx.reload()]);
}

async function removeComment(ctx: TestPanelCtx, index: number): Promise<void> {
  try {
    await fetchJson(`/api/comments/${encodeURIComponent(ctx.id)}/${index}`, { method: 'DELETE' });
  } catch (error) {
    reportFailure('Could not remove the comment', error);
    return;
  }
  await Promise.all([fetchTests(), ctx.reload()]);
}

function findNextUndecidedTestId(startIndex: number): string | null {
  const { tests } = state;
  for (let i = startIndex; i < tests.length; i += 1) {
    if (isUndecided(tests[i])) return tests[i].id;
  }
  for (let i = 0; i < Math.min(startIndex, tests.length); i += 1) {
    if (isUndecided(tests[i])) return tests[i].id;
  }
  return null;
}

// Applying writes the decisions to test-accepted/, after waiting for the
// screenshots still being converted to WebP; the dialog shows how far that
// got. Either way of ending the review ends the server too.
async function applyReview(): Promise<void> {
  const $progress = A.proxy({ done: 0, total: 0 });
  const poll = setInterval(() => {
    fetchJson<{ done: number; total: number }>('/api/progress').then((progress) => A.copy($progress, progress), () => { });
  }, 300);
  let closeDialog = () => { };
  void S.dialog({
    allowCancel: false,
    header: 'Applying the review',
    content: (close) => {
      closeDialog = close;
      A('p m:0 #Converting the accepted screenshots to WebP…');
      A('div h:6px r:99px background:$s-faint overflow:hidden', () => {
        A('div h:100% background:$s-primary', () => {
          A('w:', `${$progress.total ? Math.round(($progress.done / $progress.total) * 100) : 0}%`);
        });
      });
    },
  });
  try {
    await fetchJson('/api/apply', { method: 'POST' });
    state.connection = 'applied';
  } catch (error) {
    reportFailure('Could not apply the review', error);
  } finally {
    clearInterval(poll);
    closeDialog();
  }
}

async function discardReview(): Promise<void> {
  if (!await S.confirm('Discard every decision and comment made in this review?')) return;
  try {
    await fetchJson('/api/discard', { method: 'POST' });
    state.connection = 'discarded';
  } catch (error) {
    reportFailure('Could not discard the review', error);
  }
}

// ── Helpers ─────────────────────────────────────────────────────────

// The line of a source location, e.g. "tests/my.spec.ts:10" → "10".
function sourceLine(source: string | undefined): string {
  const line = source?.slice(source.lastIndexOf(':') + 1) ?? '';
  return /^\d+$/.test(line) ? line : '';
}

function isGapStep(step: ReviewStep): boolean {
  return step.acceptedGap !== undefined || step.currentGap !== undefined;
}

function getStepChange(step: ReviewStep): StepChange {
  const hasAccepted = step.acceptedImage !== undefined || step.acceptedGap !== undefined;
  const hasCurrent = step.currentImage !== undefined || step.currentGap !== undefined;
  if (!hasAccepted) return 'new';
  if (!hasCurrent) return 'removed';
  return step.changed ? 'changed' : 'unchanged';
}

function detailHasChanges(detail: TestDetail | null): boolean {
  return (detail?.steps ?? []).some((step) => getStepChange(step) !== 'unchanged');
}

function canAccept(detail: TestDetail | null): boolean {
  return !!detail && (detail.accepted || detailHasChanges(detail));
}

function testIsFailed(status: string | undefined): boolean {
  return status === 'failed' || status === 'timedOut';
}

function consoleTone(type?: string): ConsoleTone {
  if (type === 'error' || type === 'assert') return 'error';
  if (type === 'warning' || type === 'warn') return 'warning';
  if (type === 'info') return 'info';
  if (type === 'debug' || type === 'trace') return 'debug';
  return 'log';
}

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    return !['button', 'checkbox', 'color', 'file', 'radio', 'range', 'reset', 'submit'].includes(target.type);
  }
  return false;
}

// The test panel the URL is currently on, if any.
function currentTestCtx(): TestPanelCtx | undefined {
  return testPanelCtxs.get(route.current.path);
}

function selectRelativeTest(offset: number): void {
  const { tests } = state;
  if (tests.length === 0) return;
  const ctx = currentTestCtx();
  const currentIndex = ctx
    ? tests.findIndex((test) => test.id === ctx.id)
    : (offset > 0 ? -1 : tests.length);
  const nextIndex = Math.min(tests.length - 1, Math.max(0, currentIndex + offset));
  if (nextIndex === currentIndex) return;
  void shell.openPanelStack(hrefForTest(tests[nextIndex].id));
}

document.addEventListener('keydown', (event) => {
  if (isTextEntryTarget(event.target)) return;
  // A dialog is modal — 'a' must not accept a test behind the connection
  // dialog (which is exactly when accepting cannot work).
  if (S.isDialogOpen()) return;

  if (event.ctrlKey && !event.altKey && !event.metaKey) {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      selectRelativeTest(-1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      selectRelativeTest(1);
    }
    return;
  }

  if (event.altKey || event.metaKey || event.ctrlKey) return;

  const key = event.key.toLowerCase();
  const ctx = currentTestCtx();

  if (key === 'a' && ctx && !ctx.$local.loading && canAccept(ctx.$local.detail)) {
    event.preventDefault();
    void setAccepted(ctx, !ctx.$local.detail!.accepted);
  } else if ((key === 'n' || key === 'p') && ctx) {
    event.preventDefault();
    scrollToChange(ctx, key === 'n' ? 1 : -1);
  }
});

// ── Status pills ────────────────────────────────────────────────────

// Statuses ride on Staffa's semantic accent surfaces, so the pills and the
// card borders below speak the same colour language: amber = changed,
// green = new, red = removed.
const statusSurface: Record<Exclude<StepChange, 'unchanged'>, string> = {
  changed: '.warning',
  new: '.success',
  removed: '.danger',
};

function drawStatusChip(change: StepChange, count?: number): void {
  if (change === 'unchanged') return;
  const label = count !== undefined ? `${count} ${change}` : change;
  A(`span.s-s${statusSurface[change]}`, chipStyle, '#', label);
}

function drawFailedChip(status: string): void {
  A('span.s-s.danger', chipStyle, '#', status === 'timedOut' ? 'timed out' : 'failed');
}

// ── Roles ───────────────────────────────────────────────────────────

// Screenshots float on a heavy drop shadow instead of sitting in a card.
// When a test uses several browser windows (roles), each role's screenshots
// throw a shadow in that role's hue, so the windows tell themselves apart.
// Equal oklch lightness and chroma keep all shadows at the same weight.
// Only hues that stay rich when darkened qualify — dark yellow/amber reads
// as brown, so the warm slot is raspberry rather than amber. Ordered for
// maximum contrast in the common two-role case.
const roleHues = [250, 350, 160, 300]; // blue, raspberry, emerald, violet
const plainShadowStyle = A.insertCss(
  'box-shadow: 0 0px 40px -6px rgba(15, 23, 42, 0.5), 0 0 15px rgba(15, 23, 42, 0.2);');
const roleShadowStyles = roleHues.map((hue) => A.insertCss(
  `box-shadow: 0 0px 40px -6px oklch(0.55 0.2 ${hue} / 0.9), 0 0 15px oklch(0.55 0.2 ${hue} / 0.5);`));

const plainChipStyle = A.insertCss('background: oklch(0.93 0.005 250); color: oklch(0.4 0.01 250);');

interface RoleInfo {
  // Colour-code only when a test actually uses several browser windows.
  multi: boolean;
  indexOf: Map<string | undefined, number>;
}

function buildRoleInfo(steps: ReviewStep[]): RoleInfo {
  const indexOf = new Map<string | undefined, number>();
  for (const step of steps) {
    if (isGapStep(step)) continue;
    if (!indexOf.has(step.role)) indexOf.set(step.role, indexOf.size);
  }
  return { multi: indexOf.size > 1, indexOf };
}

function stepShadow(roles: RoleInfo, role: string | undefined): string {
  if (!roles.multi) return plainShadowStyle;
  return roleShadowStyles[(roles.indexOf.get(role) ?? 0) % roleShadowStyles.length];
}

// The shadows tell the windows apart, but only a legend can name them.
// Renders bare swatch+name pairs; the caller's row provides layout and tone
// (it sits on the test header's file line).
function renderRoleLegend(roles: RoleInfo): void {
  if (!roles.multi) return;
  for (const [role, index] of roles.indexOf) {
    A('span display:inline-flex align-items:center gap:0.4rem', () => {
      A('span display:inline-block w:0.85em h:0.85em r:3px', `background: oklch(0.55 0.2 ${roleHues[index % roleHues.length]});`);
      A('span #', role ?? 'main');
    });
  }
}

// ── Step events ─────────────────────────────────────────────────────

// Each event type gets a hue, worn by both its chip in the event list and the
// viewport box drawn over the screenshot — so the box explains itself. Checks
// and assertions sit in the green/teal family; the action that usually ends a
// step is blue, and errors are unmistakably red. As with roles, all tints use
// equal oklch lightness/chroma so no type shouts over another.
// Console rows use their level as the chip label (log/warn/error/...), so
// those labels live in the same map; levels without an entry (log, info,
// debug) fall back to the plain gray chip.
const eventHues: Record<string, number> = {
  action: 250, // blue
  assert: 150, // green
  check: 185, // teal
  page: 310, // violet — goto, reload, goBack, goForward, setViewportSize
  wait: 70, // amber
  screenshot: 340, // pink
  warn: 45, // orange
  error: 25, // red
};

const eventChipStyles = Object.fromEntries(Object.entries(eventHues).map(([type, hue]) =>
  [type, A.insertCss(`background: oklch(0.92 0.06 ${hue}); color: oklch(0.35 0.1 ${hue});`)]));

function eventBoxCss(type: string): string {
  const hue = eventHues[type] ?? 250;
  return `border-color: oklch(0.55 0.18 ${hue}); background: oklch(0.65 0.15 ${hue} / 0.18);`;
}

const eventListStyle = A.insertCss({
  // width:0 + min-width:100%: long messages wrap instead of stretching the
  // card past its screenshot. The rows' horizontal padding is cancelled by a
  // negative margin, so their text stays aligned with the image edge above
  // while hover backgrounds still get a little air.
  '&': 'width:0 min-width:100% display:flex flex-direction:column font-size:0.8em',
  '.event': 'display:flex align-items:baseline gap:0.5rem pv:0.1rem ph:0.3rem mh:-0.3rem r:6px',
  '.event.boxed': 'cursor:pointer',
  '.event.boxed:hover': 'background:$s-faint',
  '.event.pinned': 'background:$s-faint',
  '.line': 'color:$s-muted font-size:0.85em font-variant-numeric:tabular-nums',
  '.event .msg': 'word-break:break-word',
  // A describe hint reads as a small header for the events that follow it.
  '.event.describe .msg': 'font-weight:600',
  // Page rows (goto, reload, ...) happened before their step's screenshot
  // existed — they are how the page got here. Dimmed, so they read as
  // "en route" among rows that happened while the page looked like this.
  '.event.page': 'opacity:0.65',
  // Browser console output: quiet for plain logs, louder with severity.
  '.event.console .msg': 'font-family:ui-monospace,monospace font-size:0.95em white-space:pre-wrap color:$s-muted',
  '.event.console.warning .msg': 'color:#b45309 font-weight:600',
  '.event.console.error .msg': 'color:$s-danger font-weight:600',
  '.src': 'margin-left:auto color:$s-muted font-size:0.85em white-space:nowrap overflow:hidden text-overflow:ellipsis max-width:40%',
  '.event .dur': 'margin-left:auto white-space:nowrap font-variant-numeric:tabular-nums font-size:0.9em font-weight:700',
  // The link standing in for a folded run of console log/warn rows.
  '.expand': 'cursor:pointer color:$s-primary',
  '.expand:hover': 'text-decoration:underline',
});

// Per-step (card-local) UI state: which side of the step is on show (see
// StepSide), and whether the pointer is on the screenshot itself.
interface StepUi {
  imageHovered: boolean;
  side: StepSide;
}

// Per-event-list state: which row is hovered or has been tapped (pinned).
// Together with StepUi this decides which viewport boxes are drawn over the
// screenshot — only that of the row hovered or pinned, and none while the
// image itself is hovered (so it can be inspected unobstructed).
interface ListSel {
  hovered: number;
  pinned: number;
}

// One rendered event list. A changed step whose sides differ in events has two —
// one per side, shown in sync with its image; every other step has a single
// one (see buildEventLists).
interface EventList {
  side?: 'accepted' | 'current';
  events: StepEvent[];
  $sel: ListSel;
}

function showingSide($ui: StepUi): 'accepted' | 'current' {
  if ($ui.side === 'accepted' || $ui.side === 'current') return $ui.side;
  // The diff overlays the current image on the accepted one; as far as the
  // stacked images are concerned, the current side is the one on show.
  if ($ui.side === 'diff') return 'current';
  return state.toggleShowNew ? 'current' : 'accepted';
}

// The list whose events belong to the image side on show right now.
function activeList(lists: EventList[], $ui: StepUi): EventList {
  return (lists.length > 1 ? lists.find((list) => list.side === showingSide($ui)) : undefined) ?? lists[0];
}

function visibleMarkIndexes($ui: StepUi, $sel: ListSel, events: StepEvent[]): number[] {
  // While diffing, boxes would clutter the (mostly black) difference view.
  if ($ui.imageHovered || $ui.side === 'diff') return [];
  const isolated = $sel.hovered >= 0 ? $sel.hovered : $sel.pinned;
  return isolated >= 0 && events[isolated]?.box ? [isolated] : [];
}

// A run of these is routine noise, worth folding out of the way. Errors (and
// the rarer info/debug levels) never fold — they are what the reviewer is
// scanning for.
function isFoldableConsole(event: StepEvent): boolean {
  if (event.type !== 'console') return false;
  const tone = consoleTone(event.consoleType);
  return tone === 'log' || tone === 'warning';
}

function renderEvent(event: StepEvent, index: number, $sel: ListSel): void {
  A('div.event', () => {
    if (event.box) {
      A('.boxed');
      A('mouseenter=', () => { $sel.hovered = index; });
      A('mouseleave=', () => { if ($sel.hovered === index) $sel.hovered = -1; });
      A('click=', () => { $sel.pinned = $sel.pinned === index ? -1 : index; });
      A(() => { if ($sel.pinned === index) A('.pinned'); });
    }
    // Console rows are chipped by their level; their source is the
    // emitting browser location, shown at the end instead of as a line
    // number in front.
    const isConsole = event.type === 'console';
    const tone = consoleTone(event.consoleType);
    const chip = isConsole ? (tone === 'warning' ? 'warn' : tone) : event.type;
    A('.' + (isConsole ? `console.${tone}` : event.type));
    if (!isConsole) {
      const line = sourceLine(event.source);
      if (line) A('span.line #', line);
    }
    A('span', chipStyle, eventChipStyles[chip] ?? plainChipStyle, '#', chip);
    A('span.msg #', event.message);
    if (isConsole && event.source) A('span.src #', event.source);
    const duration = event.duration;
    if (typeof duration === 'number' && duration >= 300) {
      A('span.dur', `color:${duration >= 1000 ? '$s-danger' : '#d97706'}`, '#', `${Math.round(duration)}ms`);
    }
  });
}

function renderEvents(events: StepEvent[], $sel: ListSel): void {
  if (events.length === 0) return;
  // Consecutive console log/warn rows collapse behind an "Expand <n>..."
  // link, keyed by the run's start index. Rows keep their original indexes
  // either way, so the hover/pin selection stays valid across expansion.
  const $expandedRuns = A.proxy({} as Record<number, boolean>);
  A('div', eventListStyle, () => {
    for (let index = 0; index < events.length;) {
      let end = index;
      while (end < events.length && isFoldableConsole(events[end])) end++;
      if (end - index < 2) {
        renderEvent(events[index], index, $sel);
        index++;
        continue;
      }
      const start = index;
      const count = end - start;
      A(() => {
        if ($expandedRuns[start]) {
          for (let i = start; i < end; i++) renderEvent(events[i], i, $sel);
        } else {
          A('div.event', () => {
            A('a.msg.expand click=', () => { $expandedRuns[start] = true; }, '#', `Expand ${count}...`);
          });
        }
      });
      index = end;
    }
  });
}

// ── Rendering: nav ──────────────────────────────────────────────────

function statusIcon(test: TestSummary): () => void {
  if (test.comments > 0) return () => messageSquareText({ size: '1.1em', color: 'var(--s-danger)' });
  if (test.accepted) return () => check({ size: '1.1em', color: 'var(--s-primary)' });
  if (test.orphaned) return () => trash2({ size: '1.1em', color: 'var(--s-danger)' });
  if (test.hasChanges) return () => circleAlert({ size: '1.1em', color: 'var(--s-warning)' });
  if (testIsFailed(test.status)) return () => triangleAlert({ size: '1.1em', color: 'var(--s-danger)' });
  return () => circleCheck({ size: '1.1em', color: 'var(--s-success)' });
}

// A file row wears the most urgent status among its tests, in the same icon
// language as the test rows — changes to review first, then failures.
// (Orphans all live in one synthetic group, so their trash icon never has to
// compete with a real file's statuses.)
function fileStatusIcon(groupTests: TestSummary[]): () => void {
  if (groupTests.some(isUndecided)) return () => circleAlert({ size: '1.1em', color: 'var(--s-warning)' });
  if (groupTests.some((test) => test.comments > 0)) return () => messageSquareText({ size: '1.1em', color: 'var(--s-danger)' });
  if (groupTests.some((test) => test.orphaned)) return () => trash2({ size: '1.1em', color: 'var(--s-danger)' });
  if (groupTests.some((test) => testIsFailed(test.status))) return () => triangleAlert({ size: '1.1em', color: 'var(--s-danger)' });
  return () => circleCheck({ size: '1.1em', color: 'var(--s-success)' });
}

// Marks a test whose result ran on code that has changed since.
function drawStaleMark(test: TestSummary): void {
  if (!test.stale) return;
  A('span display:flex flex-shrink:0 color:$s-warning', () => {
    clockAlert({ size: '1em' });
    S.addTooltip({ tip: 'Ran on code that has changed since: rerun the test to see how it looks now' });
  });
}

const navBadgeStyle = A.insertCss(
  'font-size:0.7em font-weight:700 line-height:1.5 pv:0 ph:0.4rem r:99px margin-left:auto flex-shrink:0',
);

function drawNavLoadingRow(): void {
  A('div display:flex align-items:center gap:0.5rem color:$s-muted pv:0.4rem ph:0.5rem font-size:0.9em', () => {
    loaderCircle({ size: '1.1em', attrs: spinStyle });
    A('span #Loading tests…');
  });
}

function buildNavItems(): S.MenuEntry[] {
  const items: S.MenuEntry[] = [
    { label: 'Overview', icon: () => house({ size: '1.1em' }), href: '/' },
  ];

  const { tests } = state;
  if (tests.length === 0) {
    items.push(state.loadingTests
      ? drawNavLoadingRow
      : () => A('div color:$s-muted font-size:0.9em pv:0.4rem ph:0.5rem #No test results found'));
    return items;
  }

  // One collapsible branch per spec file (tests are already sorted by file).
  const groups = new Map<string, TestSummary[]>();
  for (const test of tests) {
    let group = groups.get(test.file);
    if (!group) groups.set(test.file, group = []);
    group.push(test);
  }

  // The conventional tests/ directory is noise when every spec lives there;
  // strip it so the menu spends its width on the distinguishing part. Orphans
  // don't count: their synthetic group label stands in for no real path.
  const prefix = 'tests/';
  const strip = tests.every((test) => test.orphaned || test.file.startsWith(prefix));

  for (const [file, groupTests] of groups) {
    const label = strip && file.startsWith(prefix) ? file.slice(prefix.length) : file;
    // A file with a single test needs no subtree — its row links straight to
    // that test. (The synthetic orphan group keeps its subtree even with one
    // entry: its label names no test, so the child row must show the title.)
    const only = groupTests.length === 1 && !groupTests[0].orphaned ? groupTests[0] : undefined;
    if (only) {
      items.push({
        icon: statusIcon(only),
        label: () => {
          A('span flex:1 min-width:0 overflow:hidden text-overflow:ellipsis white-space:nowrap #', label);
          drawStaleMark(only);
        },
        href: hrefForTest(only.id),
      });
      continue;
    }
    const attention = groupTests.filter(isUndecided).length;
    items.push({
      icon: fileStatusIcon(groupTests),
      label: () => {
        A('span flex:1 min-width:0 overflow:hidden text-overflow:ellipsis white-space:nowrap #', label);
        // A folded branch must still say its tests need looking at.
        if (attention > 0) A('span.s-s.warning', chipStyle, navBadgeStyle, '#', String(attention));
      },
      items: groupTests.map((test) => ({
        // Orphans are named after their baseline entry, not a live test —
        // muted, to set them apart from the tests this run actually produced.
        label: test.orphaned ? () => A('span color:$s-muted rich=', test.title)
          : test.stale ? () => { A('span flex:1 #', test.title); drawStaleMark(test); } : test.title,
        icon: statusIcon(test),
        href: hrefForTest(test.id),
      })),
    });
  }
  return items;
}

// A stable proxied array: refreshing the tests updates entries in place, so
// the sidebar redraws only what actually changed.
const $navItems = A.proxy([] as S.MenuEntry[]);
A(() => {
  A.copy($navItems, buildNavItems());
});

// ── Rendering: steps ────────────────────────────────────────────────

// Status is also a token-coloured border on the card, echoing the pill.
const warningBorder = A.insertCss('border: 2px solid $s-warning;');
const borderForChange: Record<StepChange, string> = {
  changed: warningBorder,
  new: A.insertCss('border: 2px solid $s-success;'),
  removed: A.insertCss('border: 2px solid $s-danger;'),
  unchanged: '',
};

function imageSrc(kind: 'accepted' | 'current', hash: string): string {
  return `/image/${kind}/${hash}`;
}

// The row above a screenshot: the step's status tag, plus — on a changed
// step — the attached Accepted/Current side buttons. Steps whose two images
// really differ get a third Diff button, overlaying the sides as an
// amplified difference. Tapping a button pins that state; tapping it again
// returns to auto.
const sideTips: Record<Exclude<StepSide, 'auto'>, string> = {
  accepted: 'Pin the accepted (old) side; tap again to return to automatic',
  current: 'Pin the current (new) side; tap again to return to automatic',
  diff: 'Highlight the changed pixels; tap again to return to automatic',
};

function renderStepHeader(change: StepChange, interactive: boolean, canDiff: boolean, unstable: string | undefined, regionsAccepted: string[], $ui: StepUi): void {
  A('div display:flex align-items:stretch', () => {
    const attach = interactive ? tagAttachedStyle : '';
    if (change === 'unchanged') {
      A('span', chipStyle, plainChipStyle, attach, '#', change);
    } else {
      A(`span.s-s${statusSurface[change]}`, chipStyle, attach, '#', change);
    }
    // A frame the page would not hold still for: whatever it shows was a
    // matter of timing, so a difference here is not a change to review. The
    // tooltip carries what was seen moving.
    if (unstable) {
      A('span.s-s.danger order:1 margin-left:0.4rem', chipStyle, '#unstable', () => S.addTooltip({ tip: unstable }));
    }
    for (const name of regionsAccepted) {
      A('span.s-s.success order:1 margin-left:0.4rem', chipStyle, '#', `${name} accepted`, () =>
        S.addTooltip({ tip: `The change to the ${name} region is accepted on the overview, in every screenshot that has it` }));
    }
    if (!interactive) return;
    const sides = canDiff ? (['accepted', 'current', 'diff'] as const) : (['accepted', 'current'] as const);
    for (const side of sides) {
      A('button', sideButtonStyle, () => {
        A(() => {
          if ($ui.side === side) A('.pinned');
          else if ($ui.side === 'auto' && showingSide($ui) === side) A('.showing');
        });
        A('click=', () => { $ui.side = $ui.side === side ? 'auto' : side; });
        S.addTooltip({ tip: sideTips[side] });
        A('#', side);
      });
    }
  });
}

// Breathing room around a highlighted element, in viewport CSS pixels.
const markPadding = 5;

// The viewport boxes of the visible events, drawn over the image with
// percentage coordinates so they land right at any zoom level. On a
// cross-fading step the boxes come from the list of the side on show, so they
// always describe the image they are drawn on.
function renderEventMarks(step: ReviewStep, lists: EventList[], $ui: StepUi): void {
  const viewport = step.viewport;
  if (!viewport) return;
  A('div.marks', () => {
    const { events, $sel } = activeList(lists, $ui);
    for (const index of visibleMarkIndexes($ui, $sel, events)) {
      const event = events[index];
      const box = event.box!;
      const x = Math.max(0, box.x - markPadding);
      const y = Math.max(0, box.y - markPadding);
      const width = Math.min(viewport.width, box.x + box.width + markPadding) - x;
      const height = Math.min(viewport.height, box.y + box.height + markPadding) - y;
      // The marks layer rebuilds whenever the selection changes, so the box a
      // hovered row singles out is freshly created — its flash plays each time.
      A('div.eventBox', index === $sel.hovered ? '.flash' : '', eventBoxCss(event.type),
        `left:${(x / viewport.width) * 100}% top:${(y / viewport.height) * 100}% ` +
        `width:${(width / viewport.width) * 100}% height:${(height / viewport.height) * 100}%`);
    }
  });
}

// The screenshot area. When the step fades between two images, both are
// stacked (see shotStyle for the layering). The imgs are created once; only
// classes toggle, so the fade actually animates.
function renderStage(step: ReviewStep, fade: boolean, lists: EventList[], $ui: StepUi, shadowStyle: string, comments: number): void {
  const hash = step.currentImage || step.acceptedImage;
  if (!hash) return;
  A('div', shotStyle, () => {
    if (comments) {
      A('div.commentBadge', () => {
        messageSquareText({ size: '1em' });
        A('#', String(comments));
      });
    }
    A('div.stage', shadowStyle, comments ? '.commented' : '', () => {
      // Hovering the image clears the event boxes, so it can be inspected
      // unobstructed. `.marks` is pointer-events:none and doesn't interfere.
      A('mouseenter=', () => { $ui.imageHovered = true; });
      A('mouseleave=', () => { $ui.imageHovered = false; });
      A(() => A({ $zoom: state.scale }));
      if (fade) {
        A(() => { if ($ui.side === 'diff') A('.diff'); });
        A('div.shots', () => {
          A('img.bottom src=', imageSrc('accepted', step.acceptedImage!), () => {
            // The diff needs the accepted image as its blend backdrop, so
            // never cover it while diffing.
            if ($ui.side !== 'diff' && showingSide($ui) === 'current') A('.covered');
          });
          A('img.top src=', imageSrc('current', step.currentImage!), () => {
            if (showingSide($ui) === 'current') A('.visible');
          });
        });
      } else {
        A('img src=', imageSrc(step.currentImage ? 'current' : 'accepted', hash));
      }
      renderEventMarks(step, lists, $ui);
    });
  });
}

// A subtle placeholder for steps that deliberately produced no screenshots
// (suppressScreenshots). It should read as "something routine happened here"
// without competing with the screenshots around it.
const gapStyle = A.insertCss({
  '&': 'align-self:stretch display:flex flex-direction:column align-items:center justify-content:center gap:0.4rem border: 2px dashed $s-faint; border-radius:8px pv:1rem ph:0.75rem max-width:11rem color:$s-muted scroll-margin:1rem',
  '.text': 'font-size:0.8em font-style:italic text-align:center word-break:break-word',
  '.text.was': 'text-decoration:line-through opacity:0.7',
  '.line': 'font-size:0.75em font-variant-numeric:tabular-nums',
});

// A gap carries no image, so its text is the only thing the reviewer can look
// at. An empty one (suppressScreenshots('')) would otherwise draw a blank box.
function gapText(text: string | undefined): string {
  return text ? text : '(no description)';
}

function renderGapStep(step: ReviewStep, change: StepChange, extraAttrs = ''): void {
  A('div', gapStyle, borderForChange[change], extraAttrs, () => {
    drawStatusChip(change);
    // A changed gap changed its text: showing only the new one asks the reviewer
    // to spot a difference against something they cannot see.
    if (change === 'changed' && step.acceptedGap !== undefined && step.currentGap !== undefined) {
      A('div.text.was #', gapText(step.acceptedGap));
    }
    A('div.text #', gapText(step.currentGap ?? step.acceptedGap));
    const line = sourceLine(step.gapSource);
    if (line) A('div.line #', `line ${line}`);
  });
}

// When the sides' event lists differ, each side gets its own list, shown in
// sync with its image; otherwise a single list serves both sides — the
// current run's when it has one (it carries sources and durations), else the
// baseline's (removed/orphaned steps). Lists come with their own hover/pin
// selection.
function buildEventLists(step: ReviewStep, dual: boolean): EventList[] {
  const newSel = () => A.proxy<ListSel>({ hovered: -1, pinned: -1 });
  if (!dual) {
    const events = step.currentImage !== undefined ? step.currentEvents : step.acceptedEvents;
    return [{ events: events ?? [], $sel: newSel() }];
  }
  return [
    { side: 'accepted' as const, events: step.acceptedEvents ?? [], $sel: newSel() },
    { side: 'current' as const, events: step.currentEvents ?? [], $sel: newSel() },
  ];
}

// Both side lists render stacked in one grid cell, so the row keeps the
// height of the taller one and the layout below never jumps while flipping.
// Only the list matching the shown image is visible and interactive — and
// while diffing, no list is: the difference view describes neither side.
const listStackStyle = A.insertCss({
  '&': 'display:grid grid-template-columns:100%',
  '.list': 'grid-area:1/1 transition: opacity 120ms linear;',
  '.list.faded': 'opacity:0 pointer-events:none',
});

function renderEventLists(lists: EventList[], $ui: StepUi): void {
  A('div', listStackStyle, () => {
    for (const list of lists) {
      A('div.list', () => {
        A(() => {
          const hidden = $ui.side === 'diff'
            || (list.side !== undefined && showingSide($ui) !== list.side);
          if (hidden) A('.faded');
        });
        renderEvents(list.events, list.$sel);
      });
    }
  });
}

// The event list would make a long column under every screenshot. A row of
// badges sums it up instead, most urgent first: the failure the test ended
// on, browser errors and warnings, slow events, then how many there are. The
// lists pop up below the badges on hover (or focus), and stay up while the
// pointer is on them, so hovering a row can point out its element.
const eventSummaryStyle = A.insertCss({
  '&': 'position:relative display:flex flex-wrap:wrap gap:0.3rem cursor:default outline:none',
  '.pop': 'display:none position:absolute top:100% left:0 z-index:10 pt:0.4rem width: max(100%, 24rem);',
  '&:hover .pop': 'display:block',
  '&:focus-within .pop': 'display:block',
  '.card': 'pv:0.5rem ph:0.8rem r:8px background:$s-bg max-height:60vh overflow:auto box-shadow: 0 8px 30px rgba(15, 23, 42, 0.3);',
});

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function drawEventBadges(events: StepEvent[]): void {
  const count = (match: (event: StepEvent) => boolean) => events.filter(match).length;
  const consoleCount = (tone: ConsoleTone) => count((event) => event.type === 'console' && consoleTone(event.consoleType) === tone);
  const errors = consoleCount('error');
  const warnings = consoleCount('warning');
  const slow = count((event) => (event.duration ?? 0) >= 1000);
  if (events.some((event) => event.type === 'error')) A('span.s-s.danger', chipStyle, '#failed here');
  if (errors) A('span.s-s.danger', chipStyle, '#', plural(errors, 'error'));
  if (warnings) A('span.s-s.warning', chipStyle, '#', plural(warnings, 'warning'));
  if (slow) A('span.s-s.warning', chipStyle, '#', `${slow} slow`);
  A('span', chipStyle, plainChipStyle, '#', plural(events.length, 'event'));
}

function renderEventSummary(lists: EventList[], $ui: StepUi): void {
  if (lists.every((list) => list.events.length === 0)) return;
  A('div tabindex=0', eventSummaryStyle, () => {
    // The current run's events, where there are two lists.
    drawEventBadges(lists[lists.length - 1].events);
    A('div.pop', () => A('div.card', () => renderEventLists(lists, $ui)));
  });
}

// A step's comments, each removable. Also used for the comments whose
// screenshot this run no longer has (`step` unset). They wrap to the width of
// the screenshot above them.
const commentStyle = A.insertCss({
  '&': 'display:flex align-items:flex-start gap:0.4rem pv:0.3rem ph:0.5rem r:6px font-size:0.85em white-space:pre-wrap word-break:break-word',
  '.text': 'flex:1',
});

function renderComments(ctx: TestPanelCtx, comments: ReviewComment[], step?: number): void {
  if (!comments.some((comment) => comment.step === step)) return;
  A('div display:flex flex-direction:column gap:0.4rem width:0 min-width:100%', () => {
    comments.forEach((comment, index) => {
      if (comment.step !== step) return;
      A('div.s-s.danger', commentStyle, () => {
        messageSquareText({ size: '1.1em' });
        A('span.text #', comment.text);
        S.iconButton({ icon: x, ariaLabel: 'Remove comment', attrs: '.small', click: () => void removeComment(ctx, index) });
      });
    });
  });
}

function renderStep(ctx: TestPanelCtx, detail: TestDetail, index: number, roles: RoleInfo, extraAttrs = ''): void {
  const step = detail.steps[index];
  const change = getStepChange(step);
  if (isGapStep(step)) {
    renderGapStep(step, change, extraAttrs);
    return;
  }
  // The step's changed/unchanged verdict is the server's, and purely visual —
  // events never enter into it, so this view and the sidebar always agree.
  // Only a changed step has two sides to flip between; any other step shows
  // its one image with the current run's events where it ran.
  const interactive = change === 'changed';
  const dualLists = interactive && !sameSignificantEvents(step.acceptedEvents, step.currentEvents);
  // Cross-fade only when there really are two different images: flipping
  // between two equal frames reads as "no visible difference" — which a
  // single image says better.
  const fade = interactive && step.acceptedImage !== step.currentImage;
  const lists = buildEventLists(step, dualLists);
  const $ui = A.proxy<StepUi>({ imageHovered: false, side: 'auto' });
  const comments = detail.comments.filter((comment) => comment.step === index).length;
  A('div display:flex flex-direction:column align-items:stretch gap:0.6rem width:max-content max-width:100% scroll-margin:1rem', extraAttrs, () => {
    A('div display:flex align-items:center gap:0.5rem', () => {
      renderStepHeader(change, interactive, fade, step.unstable, step.regionsAccepted, $ui);
      S.iconButton({
        icon: () => { messageSquarePlus(); S.addTooltip({ tip: 'Comment on this screenshot' }); },
        ariaLabel: 'Comment',
        attrs: '.small margin-left:auto',
        click: () => void addComment(ctx, index),
      });
    });
    renderStage(step, fade, lists, $ui, stepShadow(roles, step.role), comments);
    renderEventSummary(lists, $ui);
    renderComments(ctx, detail.comments, index);
  });
}

// A run of unchanged steps, folded into one block, or unfolded with the block
// still at its start to fold it back.
const foldStyle = A.insertCss({
  '&': 'appearance:none font-family:inherit align-self:stretch display:flex flex-direction:column align-items:center justify-content:center gap:0.3rem border:0 border-radius:8px pv:1rem ph:0.75rem min-width:7rem max-width:11rem cursor:pointer background:$s-faint color:$s-muted scroll-margin:1rem',
  '&:hover': 'color:$s-text',
  '&.open': 'background:transparent border: 1px solid $s-faint;',
  '.count': 'font-size:1.4em font-weight:700 line-height:1',
  '.what': 'font-size:0.8em text-align:center',
});

function renderFold(steps: ReviewStep[], run: number[], open: boolean, toggle: () => void): void {
  const gaps = run.filter((index) => isGapStep(steps[index])).length;
  A('button', foldStyle, open ? '.open' : '', 'click=', toggle, () => {
    (open ? foldHorizontal : unfoldHorizontal)({ size: '1.2em' });
    if (open) {
      A('span.what #Fold these unchanged steps');
      return;
    }
    A('span.count #', String(run.length));
    A('span.what #unchanged steps');
    if (gaps) A('span.what #', `incl. ${gaps} without screenshots`);
  });
}

// Shows what changed, the unchanged steps right next to it for context, and
// the steps with comments; any other run of two or more steps is folded.
function renderSteps(ctx: TestPanelCtx, detail: TestDetail): void {
  const { steps } = detail;
  if (steps.length === 0) {
    A('div color:$s-muted #No screenshots taken');
    return;
  }
  const roles = buildRoleInfo(steps);
  const changed = (index: number) => !!steps[index] && getStepChange(steps[index]) !== 'unchanged';
  const commented = new Set(detail.comments.map((comment) => comment.step));
  const foldable = (index: number) => !changed(index - 1) && !changed(index) && !changed(index + 1) && !commented.has(index);
  const { unfolded } = ctx.$local;
  // Row gap well above the image↔events gap inside a step, so the events
  // read as belonging to the screenshot above them, not the one below.
  A(`div.${ctx.stepsClass} display:flex flex-wrap:wrap column-gap:2.5rem row-gap:3rem align-items:flex-start pt:0.5rem`, () => {
    for (let start = 0; start < steps.length;) {
      let end = start;
      while (end < steps.length && foldable(end)) end++;
      if (end - start < 2) {
        // Changed steps are tagged for 'n'/'p' to find.
        renderStep(ctx, detail, start, roles, changed(start) ? '.shotest-change' : '');
        start++;
        continue;
      }
      const run = Array.from({ length: end - start }, (_, i) => start + i);
      A(() => {
        const open = run.every((index) => unfolded[index]);
        renderFold(steps, run, open, () => {
          for (const index of run) {
            if (open) delete unfolded[index];
            else unfolded[index] = true;
          }
        });
        if (open) for (const index of run) renderStep(ctx, detail, index, roles);
      });
      start = end;
    }
  });
}

// Scrolls the panel to the changed step after (1) or before (-1) the one at
// its top.
function scrollToChange(ctx: TestPanelCtx, direction: 1 | -1): void {
  const changes = [...document.querySelectorAll(`.${ctx.stepsClass} > .shotest-change`)];
  const container = changes[0]?.closest('.s-content');
  if (!container) return;
  const top = container.getBoundingClientRect().top;
  // How far each sits below where scrolling it into view would put it.
  const below = (el: Element) => el.getBoundingClientRect().top - top - parseFloat(getComputedStyle(el).scrollMarginTop);
  const target = direction > 0
    ? changes.find((el) => below(el) > 1)
    : changes.reverse().find((el) => below(el) < -1);
  target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

// ── Rendering: test panel ───────────────────────────────────────────

// The test's action buttons, shown to the right of the test header (wrapping
// below it when the panel is narrow). Prev/next mirror Ctrl+↑/↓ for the
// mouse. They are plain links, which Staffa 0.11 made viable here: under
// `linkNavigation: 'open'` they swap the pane like any other click.
function renderTestActions(ctx: TestPanelCtx, detail: TestDetail): void {
  const index = state.tests.findIndex((test) => test.id === ctx.id);
  const prev = index > 0 ? state.tests[index - 1] : undefined;
  const next = index >= 0 ? state.tests[index + 1] : undefined;
  S.iconButton({
    icon: () => { chevronUp(); S.addTooltip({ tip: 'Previous test (Ctrl+↑)' }); },
    ariaLabel: 'Previous test',
    href: prev && hrefForTest(prev.id),
    disabled: !prev,
    attrs: '.small',
  });
  S.iconButton({
    icon: () => { chevronDown(); S.addTooltip({ tip: 'Next test (Ctrl+↓)' }); },
    ariaLabel: 'Next test',
    href: next && hrefForTest(next.id),
    disabled: !next,
    attrs: '.small',
  });
  if (detail.regionsCover && !detail.accepted) {
    A('span font-size:0.85em color:$s-muted #its changes are accepted on the overview');
    S.button({ content: 'Accepted', icon: check, attrs: '.success.small', disabled: true });
  } else if (canAccept(detail)) {
    S.button({
      content: () => {
        const label = detail.accepted ? 'Accepted' : detail.orphaned ? 'Delete baseline' : 'Accept';
        A('#', label);
        S.addTooltip({
          tip: detail.accepted ? 'Undo accepting this test (a)'
            : detail.orphaned ? 'Delete this stale baseline once the review is applied (a)'
              : 'Accept the new visuals as the baseline once the review is applied (a)',
        });
      },
      icon: detail.orphaned && !detail.accepted ? trash2 : check,
      attrs: detail.accepted ? '.success.small' : detail.orphaned ? '.danger.small' : '.small',
      click: () => void setAccepted(ctx, !detail.accepted),
    });
  }
}

function renderTestHeader(ctx: TestPanelCtx, detail: TestDetail): void {
  const test = state.tests.find((entry) => entry.id === ctx.id);
  const counts = { changed: 0, new: 0, removed: 0, unchanged: 0 };
  for (const step of detail.steps) counts[getStepChange(step)]++;
  const roles = buildRoleInfo(detail.steps);

  A('div display:flex flex-wrap:wrap align-items:flex-start column-gap:1rem row-gap:0.5rem margin-bottom:1rem', () => {
    A('div display:flex flex-direction:column gap:0.3rem flex:1 min-width:min(100%,20rem)', () => {
      A('div display:flex align-items:baseline gap:0.6rem flex-wrap:wrap', () => {
        A('h2 font-size:1.15em font-weight:700 m:0 rich=', detail.manifest?.title ?? test?.title ?? 'Test');
        A('span display:inline-flex align-items:center gap:0.4rem', () => {
          if (test && !test.orphaned && testIsFailed(test.status)) drawFailedChip(test.status);
          if (counts.changed) drawStatusChip('changed', counts.changed);
          if (counts.new) drawStatusChip('new', counts.new);
          if (counts.removed) drawStatusChip('removed', counts.removed);
          if (detail.comments.length) {
            A('span.s-s.danger', chipStyle, () => {
              messageSquareText({ size: '1.1em' });
              A('#', plural(detail.comments.length, 'comment'));
            });
          }
          if (detail.steps.length > 0 && !counts.changed && !counts.new && !counts.removed) {
            A('span font-size:0.8em color:$s-muted #', `all ${detail.steps.length} unchanged`);
          }
        });
      });
      const file = detail.manifest?.file ?? (test && !test.orphaned ? test.file : undefined);
      if (file || detail.orphaned || roles.multi) {
        A('div display:flex align-items:center flex-wrap:wrap column-gap:1.2rem row-gap:0.3rem font-size:0.85em color:$s-muted', () => {
          if (file) A('span #', test?.line ? `${file} · line ${test.line}` : file);
          else if (detail.orphaned) A('span #accepted baseline without a matching test');
          renderRoleLegend(roles);
        });
      }
    });
    // margin-left:auto keeps the buttons right-aligned, also on the row of
    // their own they wrap to when the header block needs the full width.
    A('div display:flex align-items:center gap:0.5rem margin-left:auto', () => {
      renderTestActions(ctx, detail);
    });
  });
}

function renderOrphanNotice(): void {
  A('div margin-bottom:1rem', () => {
    S.box({
      attrs: warningBorder,
      header: () => A('span color:$s-warning #Baseline without a test'),
      content: `This accepted baseline has no matching test in \`test-results/\`, so no test of that identity ran. It was most likely renamed or deleted — but a filtered run (\`-g\`, a file argument, \`--shard\`), a skipped test, or an interrupted run looks exactly the same from here. Deleting removes the baseline shown below once the review is applied (its images are garbage-collected if nothing else references them).`,
    });
  });
}

function renderErrorBox(manifest: TestRecord): void {
  A('div margin-top:1rem', () => {
    S.box({
      attrs: borderForChange.removed,
      header: () => A('span color:$s-danger #Error'),
      content: () => {
        A('div white-space:pre-wrap word-break:break-word font-family:monospace color:$s-danger #', manifest.error);
        if (manifest.errorSource) A('div color:$s-muted margin-top:0.4rem #', manifest.errorSource);
        if (manifest.errorStack) A('pre color:$s-muted font-size:0.85em overflow:auto max-height:120px #', manifest.errorStack);
      },
    });
  });
}

let panelSeq = 0;

function drawTestPanel($panel: S.Panel<{ id: string }>): void {
  $panel.maxWidth = 'screen';
  const id = $panel.params.id;

  const $local = A.proxy<TestPanelCtx['$local']>({ detail: null, loading: true, unfolded: {} });
  const ctx: TestPanelCtx = {
    id,
    stepsClass: `shotest-steps-${++panelSeq}`,
    $local,
    reload: async () => {
      $local.loading = true;
      try {
        $local.detail = await fetchJson<TestDetail>(`/api/test/${encodeURIComponent(id)}`);
      } catch (error) {
        $local.detail = null;
        reportFailure('Could not load test', error);
      } finally {
        $local.loading = false;
      }
    },
  };
  testPanelCtxs.set($panel.path, ctx);
  A.clean(() => testPanelCtxs.delete($panel.path));
  void ctx.reload();

  A(() => { $panel.loading = $local.loading; });
  A(() => {
    const test = state.tests.find((entry) => entry.id === id);
    $panel.title = test?.title ?? 'Test';
  });

  A(() => {
    const { detail } = $local;
    if (!detail) {
      // While loading, the shell's own indicator covers the wait.
      if (!$local.loading) A('div color:$s-muted #Could not load this test.');
      return;
    }
    renderTestHeader(ctx, detail);
    if (detail.orphaned) renderOrphanNotice();
    if (detail.comments.some((comment) => comment.step === undefined)) {
      A('div display:flex flex-direction:column gap:0.4rem margin-bottom:1rem', () => {
        A('div font-size:0.85em color:$s-muted #On screenshots this run no longer has:');
        renderComments(ctx, detail.comments);
      });
    }
    renderSteps(ctx, detail);
    if (detail.manifest?.error) renderErrorBox(detail.manifest);
  });
}

// ── Rendering: overview panel ───────────────────────────────────────

function drawStatRow(icon: () => void, label: string, count: number): void {
  A('div display:flex align-items:center gap:0.6rem', () => {
    icon();
    A(count === 0 ? 'span flex:1 color:$s-muted #' : 'span flex:1 #', label);
    A('span font-weight:700 font-variant-numeric:tabular-nums #', String(count));
  });
}

function drawShortcutRow(keys: string[], label: string): void {
  A('div display:flex align-items:center gap:0.6rem', () => {
    A('span display:inline-flex gap:0.25rem flex-shrink:0 min-width:5.5rem', () => {
      for (const key of keys) A('kbd', kbdStyle, '#', key);
    });
    A('span color:$s-muted font-size:0.9em #', label);
  });
}

function drawRegionChanges(): void {
  S.box({
    header: 'Changed in several screenshots',
    contentAttrs: 'display:flex flex-direction:column gap:1.2rem',
    content: () => {
      A('p m:0 color:$s-muted font-size:0.9em #Accepting a change here accepts it in every screenshot that has it. Tests with no other changes count as accepted; the others keep it in their baseline once the review is applied, so their next review shows only the rest.');
      for (const change of state.regionChanges) {
        A('div display:flex flex-direction:column gap:0.4rem', () => {
          A('div display:flex align-items:center gap:0.6rem', () => {
            A('span font-weight:600 #', change.name);
            A('span flex:1 color:$s-muted font-size:0.85em #', `in ${plural(change.steps, 'screenshot')} of ${plural(change.tests, 'test')}`);
            S.button({
              content: change.accepted ? 'Accepted' : 'Accept',
              icon: check,
              attrs: change.accepted ? '.success.small' : '.small',
              click: () => void setRegionAccepted(change.key, !change.accepted),
            });
          });
          // Only the part of the region that changed, at its own size.
          const { x, y, width, height } = change.area;
          A('div display:flex flex-wrap:wrap gap:1rem', () => {
            for (const [label, kind, hash] of [['before', 'accepted', change.from], ['after', 'current', change.to]] as const) {
              A('div display:flex flex-direction:column gap:0.3rem max-width:100%', () => {
                A('div font-size:0.8em color:$s-muted #', label);
                A('div overflow:hidden max-width:100% border: 1px solid $s-faint;', `width:${width}px height:${height}px`, () => {
                  A('img display:block max-width:none', `margin-left:${-x}px margin-top:${-y}px`, 'src=', imageSrc(kind, hash));
                });
              });
            }
          });
        });
      }
    },
  });
}

function drawHomePanel($panel: S.Panel<{}>): void {
  $panel.title = 'Overview';
  $panel.maxWidth = 'half';
  A(() => { $panel.loading = state.loadingTests && state.tests.length === 0; });

  A('div display:flex flex-direction:column gap:1rem align-items:stretch', () => {
    A(() => {
      const { tests } = state;
      const real = tests.filter((test) => !test.orphaned);
      const changed = real.filter((test) => test.hasChanges).length;
      const failed = real.filter((test) => testIsFailed(test.status)).length;
      const orphaned = tests.length - real.length;
      const accepted = tests.filter((test) => test.accepted).length;
      const commented = tests.filter((test) => test.comments > 0).length;
      const undecided = tests.filter(isUndecided).length;

      if (tests.length === 0 && !state.loadingTests) {
        S.box({
          header: 'No test results',
          content: 'Nothing found in `test-results/`. Run your Playwright tests with ShoTest, then reload this page.',
        });
        return;
      }

      S.box({
        header: 'This run',
        contentAttrs: 'display:flex flex-direction:column gap:0.5rem',
        content: () => {
          drawStatRow(() => camera({ size: '1.1em', color: 'var(--s-muted)' }), 'tests with screenshots', real.length);
          drawStatRow(() => circleAlert({ size: '1.1em', color: changed ? 'var(--s-warning)' : 'var(--s-muted)' }), 'with visual changes', changed);
          drawStatRow(() => triangleAlert({ size: '1.1em', color: failed ? 'var(--s-danger)' : 'var(--s-muted)' }), 'failed', failed);
          if (orphaned > 0) {
            drawStatRow(() => trash2({ size: '1.1em', color: 'var(--s-danger)' }), 'stale baselines', orphaned);
          }
          drawStatRow(() => check({ size: '1.1em', color: accepted ? 'var(--s-primary)' : 'var(--s-muted)' }), 'accepted in this review', accepted);
          drawStatRow(() => messageSquareText({ size: '1.1em', color: commented ? 'var(--s-danger)' : 'var(--s-muted)' }), 'with comments', commented);
        },
      });

      const first = findNextUndecidedTestId(0);
      if (undecided > 0 && first) {
        A('div', () => {
          // A real link: under `linkNavigation: 'open'` it swaps the pane like
          // every other click, and middle-click/copy-link work for free.
          S.button({
            content: `Start reviewing (${undecided})`,
            icon: eye,
            href: hrefForTest(first),
          });
        });
      } else if (changed + orphaned > 0) {
        A('div display:flex align-items:center gap:0.5rem color:$s-success font-weight:600', () => {
          circleCheck({ size: '1.2em' });
          A('span #Every change is decided on. Apply the review to write it down.');
        });
      } else if (real.length > 0) {
        A('div display:flex align-items:center gap:0.5rem color:$s-success font-weight:600', () => {
          circleCheck({ size: '1.2em' });
          A('span #All screenshots match the accepted baselines.');
        });
      }
    });

    A(() => {
      if (state.regionChanges.length > 0) drawRegionChanges();
    });

    S.box({
      header: 'Keyboard shortcuts',
      contentAttrs: 'display:flex flex-direction:column gap:0.4rem',
      content: () => {
        drawShortcutRow(['a'], 'accept the new visuals, or undo that');
        drawShortcutRow(['n', 'p'], 'next / previous changed screenshot');
        drawShortcutRow(['Ctrl', '↑/↓'], 'previous / next test');
        drawShortcutRow(['Esc'], 'jump to the test list');
      },
    });
  });
}

// ── Toolbar (top bar menu slot) ─────────────────────────────────────

// Ending the review is always at hand. Apply is the obvious next step once
// nothing is left undecided, and a quiet one before that.
function drawToolbar(): void {
  A(() => {
    const undecided = state.tests.filter(isUndecided).length;
    A('div display:flex align-items:center gap:0.5rem', () => {
      if (undecided > 0) A('span font-size:0.85em color:$s-muted #', `${undecided} undecided`);
      S.button({ content: 'Discard', attrs: '.neutral.outlined.small', click: () => void discardReview() });
      S.button({ content: 'Apply', icon: check, attrs: undecided > 0 ? '.neutral.small' : '.small', click: () => void applyReview() });
    });
  });
  A(() => {
    // The scale control only means something while screenshots are on screen.
    if (route.current.p[0] !== 'test') return;
    A('label display:flex align-items:center gap:0.4rem font-size:0.85em color:$s-muted', () => {
      A('span #Scale');
      A('input type=range min=0.1 max=1 step=0.01 bind=', A.ref(state, 'scale'), sliderStyle, () => {
        A({ style: `--fill:${Math.round(((state.scale - 0.1) / 0.9) * 100)}%` });
      });
      A(() => A('span color:$s-text font-variant-numeric:tabular-nums #', `${Math.round(state.scale * 100)}%`));
    });
  });
}

// ── Shell ───────────────────────────────────────────────────────────

const shell = S.main({
  logo: () => camera({ color: 'var(--s-primary)', size: '1.6em' }),
  title: 'ShoTest',
  subtitle: 'Playwright + visual diffs',
  nav: { items: $navItems },
  navPosition: 'left',
  // The conventional sidebar-and-content model (new in Staffa 0.11): one pane,
  // swapped on every click — nav items, in-panel links and the prev/next
  // actions all replace the content as a whole.
  columns: 'single',
  linkNavigation: 'open',
  menu: drawToolbar,
  routes: {
    '/': drawHomePanel,
    '/test/[id]': drawTestPanel,
  },
  notFound: ($panel) => {
    $panel.title = 'Not found';
    S.box({
      header: 'Not found',
      content: () => {
        A('p m:0 #', `No such page: ${$panel.path}`);
        A('p mb:0 rich=Head back to the [overview](/).');
      },
    });
  },
})!;

void fetchTests();

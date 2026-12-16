import { typedWakeMaxFor } from './readable-wake.ts';
// The typed wake: one line, one acknowledgement. A profile that declares `typed_wake: screen`
// lets a send put one trigger line into a composer two reads showed as the empty idle prompt.
// `wake: agent-prompt` asks herdr to prompt the agent and types nothing; every other profile
// types the line and presses Enter only while the box still holds exactly that line. The send
// is delivered only when the profile's own working screen shows and that line has left the
// box. A working screen that still holds the line is the CLI busy with other work, not a
// submission. Nothing else is typed: no
// draft is moved, cleared or pasted, and a wake that cannot deliver leaves the message where it
// already is, in the bus inbox. Every other messaging path still refuses to type
// (src/send/no-pane-messaging.ts), and this module is the single exemption the scan in
// test/no-pane-messaging.test.ts names.
//
// The screens are the CLI's own captured frames (`test/fixtures/muse/` and
// `test/fixtures/cursor/2026.10.22/`): `idle` is the empty box, `unsent` is the box holding the
// line, and the profile's `working` rule is the acknowledgement.
import { writeFileSync } from '../host/guarded-fs.ts';
import { agentPromptAsync, paneReadAsync, pressEnterAsync, sendKeyAsync, typeTextAsync } from '../herdr.ts';
import { boxHoldsText, boxHoldsTextAndEmptyRows } from '../launch/deliver.ts';
import { captureDraft, dropPathOf, keepDraft, keepSeatDraft } from './deliver.ts';
import { clearPresses, profileFor, WAKE_IDLE_SETTLE_FLOOR_MS, WAKE_IDLE_SETTLE_MS } from '../profiles/profile.ts';
import { pastWall, type LimitOverride } from '../quota/limit-reset.ts';
import { formatSeatBlocked, readSeatBlock, type SeatBlock } from '../watch/seat-block.ts';
import { classifyComposer, readBox, readScreen, screenData, type Screen } from '../watch/screen.ts';
import { POLL_MS } from './native.ts';
import { holdsOwnPointer, ownPointerSeat } from './own-pointer.ts';
export { isOwnWakeLine } from './own-pointer.ts';

const holdsWakeLine = (cli: string, line: string, screen: string | null): boolean =>
  screen !== null && (ownPointerSeat(line) !== null && cli === 'codex'
    ? holdsOwnPointer(cli, line, screen) : boxHoldsText(cli, line, screen));

/** How long after the line is typed the box is read before the first Enter, and between the two
 *  reads that have to agree before that Enter: the CLI has to have drawn the line and stopped
 *  changing it, or the guard below would press while the row was still rendering. */
export const WAKE_ENTER_SETTLE_MS = 250;

/** The wait before the one second look a wake takes when its first read showed no screen it can
 *  place (`unknown` or unreadable). */
export const WAKE_FIRST_REREAD_MS = 500;

/** How many times the wake will look again for two identical reads of its own line. Past this
 *  the line has not settled, and no Enter is pressed. */
const LINE_SETTLE_LOOKS = 4;

/** How long one Enter is given to show the working screen, polled every `POLL_MS`. */
export const WAKE_VERIFY_MS = 10_000;

/** The most Enters one wake presses. Each one is guarded: the box must still hold exactly the
 *  line, so a second Enter never goes to an empty box or to someone else's text. */
export const MAX_WAKE_ENTERS = 3;

/** The visible lines one read covers: the composer and the working line drawn above it. */
const WAKE_LINES = 40;

/** The existing deadline for each terminal-host operation in the real wake host. */
export const TYPED_WAKE_CALL_MS = 10_000;

/** Upper bound for the default walk used by the daemon child, in host calls and explicit waits.
 * Optional opening branches are added conservatively: unknown reread, held-line reread,
 * navigation, busy wait and the second idle read. An elapsed verification window can overrun
 * by its last poll wait and in-flight host call. No per-key proof retry is used by that child:
 * it calls deliverTypedWake with the default options. */
export function typedWakeBudgetMs(cli: string): number {
  const profile = profileFor(cli);
  const call = TYPED_WAKE_CALL_MS;
  const poll = WAKE_VERIFY_MS + POLL_MS + call;
  const idleSettle = Math.max(WAKE_IDLE_SETTLE_FLOOR_MS, profile?.typedWakeSettleMs ?? WAKE_IDLE_SETTLE_MS);
  const opening = call // first read
    + WAKE_FIRST_REREAD_MS + call // one unknown/unreadable reread
    + WAKE_ENTER_SETTLE_MS + call // a line already held
    + call + WAKE_ENTER_SETTLE_MS + call // one return/skip key and its read
    + poll // working wait has the same elapsed bound and possible final overrun
    + idleSettle + call; // second idle read
  // Prompt, ack settle/read, confirmation, plus one guarded retry Enter if the line stays in the box.
  const prompt = call + POLL_MS + call + poll + call + call + POLL_MS + call + poll;
  // A typed line, its echo and bounded settle looks; each Enter may need a fresh retry read,
  // an ack read, a full confirmation and a following read. The final max-Enter branch can
  // make one last confirmation pass without sending another Enter.
  const keyed = call + WAKE_ENTER_SETTLE_MS + call
    + LINE_SETTLE_LOOKS * (WAKE_ENTER_SETTLE_MS + call)
    + MAX_WAKE_ENTERS * (call + POLL_MS + call + poll + call + call)
    + poll;
  let withdrawal = 0;
  const clearKeys = profile?.input != null
    ? Math.max(profile.input.clear.length, profile.input.clearWorking?.length ?? 0)
    : (profile?.exitClear != null && profile.exitClear !== 'backspace' ? 1 : 0);
  if (clearKeys > 0) {
    // Generic take-back reads once more after its last allowed clear press.
    const ordinary = (MAX_WITHDRAW_PRESSES + 1) * call
      + MAX_WITHDRAW_PRESSES * (clearKeys * call + WAKE_ENTER_SETTLE_MS);
    // An exact own pointer has two initial reads, then a read before each clear key and one
    // after each round. Only Codex enters this branch; other lines use ordinary take-back.
    const pointer = LINE_SETTLE_LOOKS * (WAKE_ENTER_SETTLE_MS + call) // unknown redraw before take-back
      + call + WAKE_ENTER_SETTLE_MS + call
      + MAX_OWN_POINTER_CLEAR_ROUNDS * (clearKeys * (call + call) + WAKE_ENTER_SETTLE_MS + call);
    withdrawal = cli === 'codex' ? Math.max(ordinary, pointer) : ordinary;
  }
  return opening + (profile?.wake === 'agent-prompt' ? prompt : keyed) + withdrawal;
}

/** What the wake needs from the pane. Bound to one session by `herdrTypedWakeHost`; a scene
 *  hands in its own. */
export type TypedWakeHost = {
  /** The pane's visible text, or null when it cannot be read. */
  read(pane: string): string | null | Promise<string | null>;
  /** Types `text` once. False when the pane did not take it. */
  type(pane: string, text: string): boolean | Promise<boolean>;
  /** One Enter. False when the key was not taken. */
  enter(pane: string): boolean | Promise<boolean>;
  /** `herdr agent prompt`. A profile whose `wake` is `agent-prompt` uses this instead of
   *  `type` and `enter`. Absent: that wake is refused and nothing is typed. */
  prompt?(pane: string, line: string): boolean | Promise<boolean>;
  /** One named key — the profile's return-to-prompt key when the pane is scrolled back. Absent:
   *  a screen read as scrolled back is refused rather than woken. False when the key was not
   *  taken. */
  key?(pane: string, key: string): boolean | Promise<boolean>;
  wait(ms: number): Promise<void>;
};

/** The real pane operations, bound to one session name. This is the only host in the build whose
 *  type and Enter are not `refuseTyping`: the typed wake is the single grant of that rule. */
export function herdrTypedWakeHost(session: string): TypedWakeHost {
  return {
    read: (pane) => paneReadAsync(pane, WAKE_LINES, session, { timeoutMs: TYPED_WAKE_CALL_MS }),
    type: (pane, text) => typeTextAsync(pane, text, session, { timeoutMs: TYPED_WAKE_CALL_MS }),
    enter: (pane) => pressEnterAsync(pane, session, { timeoutMs: TYPED_WAKE_CALL_MS }),
    prompt: (pane, line) => agentPromptAsync(pane, line, session, { timeoutMs: TYPED_WAKE_CALL_MS }),
    key: (pane, key) => sendKeyAsync(pane, key, session, { timeoutMs: TYPED_WAKE_CALL_MS }),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** What one wake did. `reason` names exactly what was seen, for the walk's failure line: it is
 *  never a guess about a screen the wake did not read. */
export type TypedWakeResult = {
  /** True only when the profile's working screen showed after an Enter this wake pressed. */
  delivered: boolean;
  /** True when this wake put at least one key into the pane (the return key, the line, or an
   *  Enter). A caller that keeps a one-attempt reservation — a socket delivery's single re-wake
   *  — holds it when this is true; a caller that retries releases it either way and records
   *  this so a later report can say a wake was typed and none was confirmed. */
  typed: boolean;
  /** How many Enters were pressed. */
  tries: number;
  reason: string;
  /** True when an unrecognised screen prevented confirmation, before or after typing:
   *  the caller publishes the existing once-per-episode capture notice. */
  unrecognised?: true;
  /** The agy background task is still running; no key was sent and no failed attempt is owed. */
  deferred?: true;
  /** When the first read after an Enter showed the wake's line gone, in the walk's clock's own
   *  milliseconds: the submission-confirmed point the delivery bound ends at. Absent when no read
   *  showed it (nothing was Entered, or every read held the line). */
  submittedAt?: number;
  /** When the first read after an Enter showed the profile's working screen with the line gone,
   *  in the walk's clock's own milliseconds: the redraw the trace reports beside the bound's
   *  point, never a second bound. Absent when the working screen never showed without the line. */
  workingAt?: number;
  /** True when this wake put its own line into the pane (typed, or handed to the agent prompt):
   *  a navigation key alone (the return key, a survey skip) never sets it. */
  lineWritten?: true;
  /** True when the wake ended undelivered with its text still sitting in the input box after
   *  submit verification and retry (only populated when `reportStuck` is set). */
  stuckInBox?: true;
  /** Populated when `reportBlocked` is set and the shared `readSeatBlock` reading refused the wake. */
  blocked?: Extract<SeatBlock, { blocked: true }>;
};

export type TypedWakeOptions = {
  /** The wake attempt's `emitted` step (rfc-event-comms §5): called once, immediately before the
   *  first key of any kind reaches the pane, and its durable write completes before that key. A
   *  false answer sends no key: the wake ends with nothing typed. */
  beforeFirstKey?: () => boolean;
  /** Asked again immediately before every key of any kind, the first included (before
   *  `beforeFirstKey`): a false answer sends no key, then or later, and the wake ends there. The
   *  caller's proof that the pane still belongs to the seat. */
  beforeEachKey?: () => boolean | Promise<boolean>;
  /** Linux Grok's recorded sandboxed launch uses pane keys instead of agent prompt. */
  grokPaneKeys?: true;
  /** The reset of a wall that is past it (src/quota/limit-reset.ts): the one wake allowed there
   *  reads the pane without that refusal. Any other wall, dialog or turn stops it as ever. */
  past?: LimitOverride;
  /** Set, the result says `lineWritten` when the wake put its own line into the pane. */
  reportLine?: true;
  /** Set, the result says `stuckInBox` when the wake ended undelivered with text still in the box
   *  after submit verification and retry. */
  reportStuck?: true;
  /** Set, the result carries `blocked` when `readSeatBlock` refused the pane. */
  reportBlocked?: true;
  /** The gap between the two idle reads. Defaults to the profile's own `typed_wake_settle_ms`,
   *  clamped at `WAKE_IDLE_SETTLE_FLOOR_MS`, and to the measured `WAKE_IDLE_SETTLE_MS` when the
   *  profile names none: the native `SETTLE_MS` was never measured for this path. */
  settleMs?: number;
  /** The gap between typing the line and reading the box before Enter. */
  enterSettleMs?: number;
  /** The wait before the one second look after a first read showed no screen it can place.
   *  Defaults to `WAKE_FIRST_REREAD_MS`. */
  rereadMs?: number;
  /** The poll interval while waiting for the working screen. */
  pollMs?: number;
  /** The settle between an Enter and the first look at what it did. Never a read at zero delay:
   *  a read before the key is drawn sees the line still in the box and presses a second Enter.
   *  Defaults to `pollMs`, the interval the host reports a status change at. */
  ackSettleMs?: number;
  /** How long one Enter is given to show the working screen or a verified read receipt. */
  verifyMs?: number;
  /** The drop's read receipt, asked on each look. A true answer delivers even while the screen stays idle. */
  receipt?: () => boolean;
  /** The clock the two marks are taken with, in epoch milliseconds. The real walk uses
   *  `Date.now`; a scene hands in its own so the marks are exact. The working-screen wait
   *  uses the same clock, and also counts the waits themselves, so a clock that does not
   *  move still ends at the bound. */
  now?: () => number;
  /** The drop a kept draft is written beside when the box is not empty. Absent: the wake
   *  line is read for the path. */
  dropPath?: string;
  /** The seat directory a draft is kept under when it is not pasted. The file does not need a
   *  drop: `<seat dir>/drafts/<iso time>.txt`. */
  seatDir?: string;
  /** Records a draft that was kept instead of pasted. */
  log?: (line: string) => void;
  /** How long a first read of `working` is waited out before the wake gives up. Defaults to
   *  `verifyMs`. The wake then reads again; an idle screen continues, and a screen that stays
   *  working is not a pull-only ending. */
  workingBoundMs?: number;
  /** Where an unsent draft is kept. The wake writes the screen there and presses no Enter
   *  while the draft is in the box. Absent, the draft is left in the box and still not submitted. */
  draftFile?: string;
  /** The last-resort line into the owner's pane (src/send/main-pane-fallback.ts): only a screen
   *  that reads as an empty idle prompt takes a key. No return or survey key, no Enter into a line
   *  already there, no wait on a busy screen, and no clear key takes a line back out. */
  emptyBoxOnly?: true;
  /** A bound Codex lead may withdraw only the canonical pointer THIS attempt typed. Requires
   * a per-key ownership proof. Does not grant draft clearing or owner-pane fallback cleanup. */
  withdrawOwnTypedLine?: true;
};

/** The two marks one walk observed, filled in as its reads show them. */
type WakeMarks = { submittedAt?: number; workingAt?: number; lineWritten?: true; stuckInBox?: true; unrecognised?: true };

/** One word for the screen a read showed, for a reason line: the screen reading, or `unreadable`
 *  when the pane could not be read at all. */
function seenOf(cli: string, screen: string | null): string {
  return screen === null ? 'unreadable' : readScreen(cli, screen).kind;
}

/** Shared seat-block reading for typed-wake guards. A profile that explicitly declares a
 *  feedback-survey skip key may dismiss that survey when neither `emptyBoxOnly` nor `past` holds;
 *  every other blocked screen refuses with zero keys. */
function wakeBlockOf(
  cli: string,
  screen: string | null,
  options: Pick<TypedWakeOptions, 'emptyBoxOnly' | 'past'>,
  classified?: ReturnType<typeof readScreen>,
): Extract<SeatBlock, { blocked: true }> | null {
  const allowFeedbackSurveySkip = options.emptyBoxOnly !== true
    && options.past === undefined
    && screenData(cli)?.feedbackSurvey?.skipKey !== undefined;
  const reading = readSeatBlock({
    cli,
    screenText: screen,
    ...(classified === undefined ? {} : { screen: classified }),
    allowFeedbackSurveySkip,
  });
  return reading.blocked ? reading : null;
}

function blockedField(
  options: Pick<TypedWakeOptions, 'reportBlocked'>,
  blocked: Extract<SeatBlock, { blocked: true }> | null,
): { blocked?: Extract<SeatBlock, { blocked: true }> } {
  return options.reportBlocked === true && blocked !== null ? { blocked } : {};
}

function backgroundTaskRunning(cli: string, screen: string | null): boolean {
  if (cli !== 'antigravity' || screen === null) return false;
  const reading = readScreen(cli, screen);
  return reading.kind === 'working' && reading.background === true;
}

/** The bound ran out on a working screen that still held the wake's line. The Enter did not
 *  submit it, so the message stays in the inbox for a later wake. */
function stillHeldReason(tries: number): string {
  return `the working screen showed with the line still in the box after ${String(tries)} Enter${tries === 1 ? '' : 's'}; the line was not submitted`;
}

/** What the post-Enter poll saw. `submitted` is a working screen whose box no longer holds the
 *  wake's line. `held` is that the bound ran out while a working screen still held the line.
 *  `absent` is every other miss: no working screen, so the caller may press again. */
type WakeAck = 'submitted' | 'held' | 'absent' | 'receipt';

/** The working screen, polled for `verifyMs` at `pollMs`. A working screen that still holds the
 *  wake's line is not a submission: the poll keeps looking until the box empties or the bound
 *  runs out. The elapsed bound includes host-call time; a final in-flight read may finish past
 *  it. The poll count also bounds a non-advancing test clock. A read that cannot be taken is
 *  not a working screen. */
async function pollSubmitted(
  host: TypedWakeHost,
  pane: string,
  cli: string,
  line: string,
  pollMs: number,
  verifyMs: number,
  clock: () => number,
  /** Called for every read taken, so the caller's marks see a line that leaves the box before
   *  the working screen is drawn. Receives the already-computed `kind` and `holds` to avoid
   *  re-running the classifier and box reader on the same frame. */
  seen?: (read: string, kind?: string, holds?: boolean) => void,
  /** A verified read receipt delivers while the screen is still idle. */
  receipt?: () => boolean,
): Promise<WakeAck> {
  const polls = Math.max(1, Math.ceil(verifyMs / pollMs));
  const started = clock();
  let sawWorkingWhileHeld = false;
  let lastHolds = false;
  for (let i = 0; i < polls; i += 1) {
    if (receipt?.()) return 'receipt';
    // Keep the first look, as before, even when its settle consumes a short test window.
    if (i > 0 && clock() - started >= verifyMs) break;
    await host.wait(pollMs);
    const screen = await host.read(pane);
    if (screen === null) continue;
    const kind = readScreen(cli, screen).kind;
    const holds = holdsWakeLine(cli, line, screen);
    seen?.(screen, kind, holds);
    lastHolds = holds;
    const working = kind === 'working';
    if (working && holds) sawWorkingWhileHeld = true;
    if (working && !holds) return 'submitted';
  }
  if (receipt?.()) return 'receipt';
  return sawWorkingWhileHeld && lastHolds ? 'held' : 'absent';
}

/**
 * Types one trigger line into the profile's idle composer and presses Enter, then waits for the
 * profile's working screen. Both idle reads happen before any key goes out, spaced by the wake's
 * own measured settle — the profile's `typed_wake_settle_ms`, never under the floor, and
 * `WAKE_IDLE_SETTLE_MS` when the profile names none: a pane that is working, holds unsent text,
 * shows a dialog or cannot be read is refused with nothing typed. A pane scrolled back over its
 * transcript — the profile's own bottom rows: a footer in the composer's place, or a marker above
 * a drawn composer with a status footer under it — is returned to the prompt first, with the one
 * key its row names, and the two idle reads are taken after that key: the return is the only key
 * this module sends into a screen it read as scrolled back, and it is sent once. A box that
 * already holds exactly the line is not typed again: Enter is pressed into it. After the line is
 * typed, Enter is pressed only into a box that reads back as exactly that line; a box that is
 * empty, holds other text or cannot be read gets no Enter.
 * The host's Enter is the submit key, not a Return on the text, and the first one waits
 * until two reads show that same drawn line. A line longer than the composer cap, or a line
 * with a newline, is not typed. After an Enter, a box that still holds exactly the line
 * and shows no working screen is pressed again, up to `MAX_WAKE_ENTERS`, and the line is
 * never typed a second time. After an Enter, a working screen that still holds the line is
 * not a submission: the wake keeps polling for `verifyMs` until the box empties, and delivers
 * only then. The bound ending with the line still in the box is not delivered, and the line
 * is not typed again. A box that already holds exactly this line when the wake first looks —
 * a wake child killed after typing, an Enter that did not submit — gets the same two spaced
 * looks and the same guarded Enter, and the line is never typed a second time. A profile that
 * submits by agent prompt does not prompt into that leftover: the line would stay sitting and
 * every later wake would prompt again. It refuses, types nothing, and presses no key.
 */
/** One `herdr agent prompt` after the idle guards, then the same working-screen poll an Enter
 *  uses. Nothing is typed and no Enter is pressed. */
async function submitByAgentPrompt(
  host: TypedWakeHost,
  pane: string,
  line: string,
  cli: string,
  pollMs: number,
  ackSettleMs: number,
  verifyMs: number,
  clock: () => number,
  keyedReturn: boolean,
  marks: WakeMarks,
  receipt?: () => boolean,
): Promise<TypedWakeResult> {
  if (host.prompt === undefined) {
    return { delivered: false, typed: keyedReturn, tries: 0, reason: 'this host has no agent prompt; nothing was typed' };
  }
  if (!(await host.prompt(pane, line))) {
    return { delivered: false, typed: keyedReturn, tries: 0, reason: 'the pane did not take the agent prompt; nothing was typed' };
  }
  marks.lineWritten = true;
  let tries = 1;
  let lastRead: string | null = null;
  const observe = (read: string | null, preKind?: string, preHolds?: boolean): void => {
    lastRead = read;
    if (read === null) return;
    const kind = preKind ?? readScreen(cli, read).kind;
    if (kind !== 'working' && kind !== 'idle') return;
    if (preHolds ?? holdsWakeLine(cli, line, read)) return;
    const at = clock();
    if (marks.submittedAt === undefined) marks.submittedAt = at;
    if (kind === 'working' && marks.workingAt === undefined) marks.workingAt = at;
  };
  await host.wait(ackSettleMs);
  const after = await host.read(pane);
  observe(after);
  if (after !== null && readScreen(cli, after).kind === 'working' && !holdsWakeLine(cli, line, after)) {
    return { delivered: true, typed: true, tries, reason: 'the working screen showed after the agent prompt' };
  }
  const ack = await pollSubmitted(host, pane, cli, line, pollMs, verifyMs, clock, observe, receipt);
  if (ack === 'receipt') {
    return { delivered: true, typed: true, tries, reason: 'the drop read receipt is there' };
  }
  if (ack === 'submitted') {
    return { delivered: true, typed: true, tries, reason: 'the working screen showed after the agent prompt' };
  }
  if (ack === 'held') {
    return { delivered: false, typed: true, tries, reason: 'the working screen showed with the line still in the box after the agent prompt; the line was not submitted' };
  }
  // If the agent prompt left the exact wake line sitting unsubmitted in the box, verify with a
  // fresh read and submit once more with Enter — never re-typing or re-prompting on top.
  if (lastRead !== null && readScreen(cli, lastRead).kind === 'unsent' && holdsWakeLine(cli, line, lastRead)) {
    const fresh = await host.read(pane);
    observe(fresh);
    const freshScreen = fresh === null ? undefined : readScreen(cli, fresh);
    const freshBlock = readSeatBlock({ cli, screenText: fresh, ...(freshScreen === undefined ? {} : { screen: freshScreen }) });
    if (freshBlock.blocked) {
      return { delivered: false, typed: true, tries, reason: formatSeatBlocked(freshBlock) };
    }
    if (fresh !== null && freshScreen!.kind === 'working' && !holdsWakeLine(cli, line, fresh)) {
      return { delivered: true, typed: true, tries, reason: 'the working screen showed after the agent prompt' };
    }
    if (fresh !== null && freshScreen!.kind === 'unsent' && holdsWakeLine(cli, line, fresh)) {
      if (!(await host.enter(pane))) {
        return { delivered: false, typed: true, tries, reason: 'the pane did not take the retry Enter after the agent prompt; the line may still be in the box' };
      }
      tries += 1;
      await host.wait(ackSettleMs);
      const retryAfter = await host.read(pane);
      observe(retryAfter);
      if (retryAfter !== null && readScreen(cli, retryAfter).kind === 'working' && !holdsWakeLine(cli, line, retryAfter)) {
        return { delivered: true, typed: true, tries, reason: 'the working screen showed after the agent prompt and 1 retry Enter' };
      }
      const retryAck = await pollSubmitted(host, pane, cli, line, pollMs, verifyMs, clock, observe, receipt);
      if (retryAck === 'receipt') {
        return { delivered: true, typed: true, tries, reason: 'the drop read receipt is there' };
      }
      if (retryAck === 'submitted') {
        return { delivered: true, typed: true, tries, reason: 'the working screen showed after the agent prompt and 1 retry Enter' };
      }
      if (retryAck === 'held') {
        return { delivered: false, typed: true, tries, reason: 'the working screen showed with the line still in the box after the agent prompt and 1 retry Enter; the line was not submitted' };
      }
      if (lastRead !== null && holdsWakeLine(cli, line, lastRead)) {
        return { delivered: false, typed: true, tries, reason: 'the line stayed in the box after the agent prompt and 1 retry Enter; no working screen showed' };
      }
    }
  }
  return { delivered: false, typed: true, tries, reason: 'no working screen showed after the agent prompt' };
}

/** Puts a copied draft back with a bracketed paste and reads the box once. True when the box
 *  holds that same text. */
async function pasteDraft(host: TypedWakeHost, pane: string, cli: string, text: string): Promise<boolean> {
  if (!(await host.type(pane, `\x1b[200~${text}\x1b[201~`))) return false;
  const screen = await host.read(pane);
  return screen !== null && boxHoldsText(cli, text, screen);
}

/** An empty composer is an empty box, including one drawn under a working turn. A dialog, a
 *  box that still holds text, and a screen that cannot be read are not. */
function emptyBox(cli: string, screen: string | null): boolean {
  if (screen === null) return false;
  const kind = readScreen(cli, screen).kind;
  if (kind === 'idle') return true;
  if (kind !== 'working') return false;
  return classifyComposer(cli, screen.split('\n')).kind === 'idle';
}

/** Writes the draft where it does not depend on a drop file, and also beside the drop when this
 *  delivery has one. The note names the path the text was kept at. */
function keepUnpasted(line: string, draft: string, options: TypedWakeOptions): string {
  const drop = options.dropPath ?? dropPathOf(line);
  const seatDir = options.seatDir ?? null;
  const owned = seatDir === null
    ? { why: 'the delivery names no seat directory to keep the draft' }
    : keepSeatDraft(seatDir, draft, new Date(options.now?.() ?? Date.now()));
  const beside = keepDraft(drop, draft);
  if ('copy' in owned) {
    const also = 'copy' in beside ? `; a copy also sits beside the drop at ${beside.copy}` : '';
    return `the draft was kept at ${owned.copy}${also}`;
  }
  if ('copy' in beside) return `the draft was kept beside the drop at ${beside.copy}`;
  return `the draft was not pasted back (${owned.why})`;
}

/** Pastes the draft back only into an empty box. Otherwise the text is kept, the note says
 *  where, and nothing is typed into the pane. */
async function restoreDraft(
  host: TypedWakeHost,
  pane: string,
  cli: string,
  line: string,
  draft: string,
  options: TypedWakeOptions,
): Promise<{ pasted: boolean; note: string | null }> {
  const screen = await host.read(pane);
  if (emptyBox(cli, screen)) {
    const pasted = await pasteDraft(host, pane, cli, draft);
    if (pasted) return { pasted: true, note: null };
    const note = `the draft did not read back; ${keepUnpasted(line, draft, options)}`;
    options.log?.(note);
    return { pasted: false, note };
  }
  const note = keepUnpasted(line, draft, options);
  options.log?.(note);
  return { pasted: false, note };
}

/**
 * The lead's typed wake. An empty idle box takes the profile's ordinary wake. A box that already
 * holds other text is cleared with the profile's idle clear keys and that text is pasted back
 * after the wake when the composer is empty, including while the turn still reads working.
 * A dialog, a box that still holds text, or a screen that cannot be read keeps the draft in
 * the seat directory. A box that cannot be copied is left as it was and the wake line is not typed.
 */
/** The pane read without a wall that is past its reset, when the caller named one. */
function readPastWall(host: TypedWakeHost, cli: string, past: LimitOverride | undefined): TypedWakeHost {
  if (past === undefined) return host;
  return {
    ...host,
    read: async (pane) => {
      const text = await host.read(pane);
      return text === null ? null : pastWall(cli, text, past);
    },
  };
}

export async function deliverLeadTypedWake(
  host: TypedWakeHost,
  pane: string,
  line: string,
  cli: string,
  options: TypedWakeOptions = {},
): Promise<TypedWakeResult> {
  if (options.receipt?.()) return { delivered: true, typed: false, tries: 0, reason: RECEIPT_REASON };
  host = readPastWall(host, cli, options.past);
  // Every key this wake may press, the draft-clearing keys included, waits behind the attempt's
  // `emitted` step (rfc-event-comms §5, E6).
  if (options.beforeFirstKey !== undefined || options.beforeEachKey !== undefined || options.receipt !== undefined) host = keyFenced(host, options.beforeFirstKey, options.beforeEachKey, options.receipt);
  const screen = await host.read(pane);
  const kind = screen === null ? 'unreadable' : readScreen(cli, screen).kind;
  const holdsLine = screen !== null && holdsWakeLine(cli, line, screen);
  let draft: string | null = null;
  // Past a reset nothing has shown the CLI takes a line again: no key of any kind goes to a box
  // that does not read empty now, and no text is captured or cleared out of one.
  if (options.past !== undefined && kind !== 'idle') {
    return { delivered: false, typed: false, tries: 0, reason: `the box under a limit past its reset read ${kind}, not empty; nothing was typed` };
  }
  if (kind === 'unsent' && !holdsLine) {
    const captured = screen === null ? { why: 'the screen could not be read' } : captureDraft(cli, screen);
    if (!('text' in captured)) {
      return { delivered: false, typed: false, tries: 0, reason: `the box holds text that cannot be copied (${captured.why}); nothing was typed` };
    }
    const clear = profileFor(cli)?.input?.clear;
    if (clear === undefined || clear.length === 0 || host.key === undefined) {
      return { delivered: false, typed: false, tries: 0, reason: 'the box holds text and this profile has no clear key; nothing was typed' };
    }
    draft = captured.text;
    for (const key of clear) {
      if (!(await host.key(pane, key))) {
        const restored = await withoutReceiptGates(host, () => restoreDraft(host, pane, cli, line, draft!, options));
        const note = restored.note ?? 'the draft was left';
        return { delivered: false, typed: false, tries: 0, reason: `the pane did not take the clear key; the wake line was not typed; ${note}` };
      }
    }
    const cleared = await host.read(pane);
    const clearedKind = cleared === null ? 'unreadable' : readScreen(cli, cleared).kind;
    if (clearedKind !== 'idle') {
      const restored = await withoutReceiptGates(host, () => restoreDraft(host, pane, cli, line, draft!, options));
      const note = restored.note ?? 'the draft was left';
      return { delivered: false, typed: false, tries: 0, reason: `the box did not empty; ${note}; the wake line was not typed` };
    }
  }
  // The host is fenced once above, for the draft keys and the wake alike: the inner wake gets no
  // second fence, so the one-shot step runs once and the per-key proof once per key.
  const { beforeFirstKey: _first, beforeEachKey: _each, ...inner } = options;
  const result = await deliverTypedWake(host, pane, line, cli, inner);
  if (draft !== null) {
    const restored = await withoutReceiptGates(host, () => restoreDraft(host, pane, cli, line, draft!, options));
    if (restored.note !== null) {
      return {
        ...result,
        ...(restored.note?.startsWith('the draft did not read back') === true ? { delivered: false } : {}),
        reason: `${result.reason}; ${restored.note}`,
      };
    }
  }
  return result;
}

export async function deliverTypedWake(
  host: TypedWakeHost,
  pane: string,
  line: string,
  cli: string,
  options: TypedWakeOptions = {},
): Promise<TypedWakeResult> {
  if (options.receipt?.()) return { delivered: true, typed: false, tries: 0, reason: RECEIPT_REASON };
  const max = typedWakeMaxFor(cli);
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(line) || Buffer.byteLength(line, 'utf8') > max) {
    return { delivered: false, typed: false, tries: 0, reason: `the wake does not fit ${String(max)} bytes; nothing was typed` };
  }
  const marks: WakeMarks = {};
  host = readPastWall(host, cli, options.past);
  const fenced = options.beforeFirstKey === undefined && options.beforeEachKey === undefined && options.receipt === undefined ? host : keyFenced(host, options.beforeFirstKey, options.beforeEachKey, options.receipt);
  const walked = await walkTypedWake(fenced, pane, line, cli, options, marks);
  const result = options.receipt?.() ? { ...walked, delivered: true, reason: RECEIPT_REASON } : walked;
  const { lineWritten, stuckInBox: markedStuck, unrecognised, ...rest } = marks;
  // The watch never leaves its own text in a composer: a line this wake wrote and did not see
  // submitted (or a receipt that came while it still sat) is taken back out of the box.
  const cleanupAllowed = options.emptyBoxOnly !== true || (options.withdrawOwnTypedLine === true
    && cli === 'codex' && ownPointerSeat(line) !== null && options.beforeEachKey !== undefined);
  const back = cleanupAllowed && options.past === undefined && lineWritten === true
    && ((!result.delivered && rest.submittedAt === undefined) || result.reason === RECEIPT_REASON)
    ? await withoutReceiptGates(fenced, () => withdrawLine(fenced, pane, cli, line, options.enterSettleMs ?? WAKE_ENTER_SETTLE_MS))
    : null;
  const written = lineWritten === true && (result.delivered || back?.removed !== true);
  const stuck = !result.delivered && (
    markedStuck === true
    || isWakeStuckInBox(result)
    || (lineWritten === true && rest.submittedAt === undefined && back?.removed !== true)
  );
  return {
    ...result,
    ...(back === null ? {} : { reason: `${result.reason}; ${back.note}` }),
    ...rest,
    ...(!result.delivered && unrecognised === true ? { unrecognised: true as const } : {}),
    ...(options.reportLine === true && written ? { lineWritten: true as const } : {}),
    ...(options.reportStuck === true && stuck ? { stuckInBox: true as const } : {}),
  };
}

/** True when a typed wake ended undelivered with its text stuck in the input box after submit
 *  verification and retry, so the caller should raise the one-per-episode undelivered notice. */
export function isWakeStuckInBox(result: TypedWakeResult): boolean {
  if (result.delivered) return false;
  if (result.stuckInBox === true) return true;
  const reason = result.reason;
  if (
    reason.includes('stayed in the box')
    || reason.includes('already held the line')
    || reason.includes('did not take the retry Enter')
  ) {
    return true;
  }
  return reason.includes('still in the box') && !reason.includes('the line was taken back out of the box');
}

const RECEIPT_REASON = 'the drop read receipt is there';

/** The most clear presses one take-back sends: a mid-turn clear removes about one row per press. */
const MAX_WITHDRAW_PRESSES = 8;

/**
 * Takes the wake's own unsubmitted line back out of the box. A key goes only while the box shows
 * exactly the line or, after a press, a leading part of it: other text, a dialog or an unreadable
 * screen gets no key. The turn's own clear keys are used whenever the profile measured them (they
 * never stop a running turn); the idle keys only on a screen that does not read working. Null when
 * there is nothing to do: no measured clear keys or no key surface, or the line is already gone.
 */
async function withdrawLine(
  host: TypedWakeHost,
  pane: string,
  cli: string,
  line: string,
  settleMs: number,
): Promise<{ removed: boolean; note: string } | null> {
  if (cli === 'codex' && ownPointerSeat(line) !== null) {
    return clearLeftoverWake(host, pane, cli, [line], { settleMs, rereadUnknown: true });
  }
  const profile = profileFor(cli);
  const input = profile?.input ?? null;
  // When a profile declares no `input` block, fall back to its measured idle clear key
  // (`exit_clear`: e.g. ctrl+u on grok/antigravity/muse/vibe, ctrl+c on gemini) so abandoned
  // wake text is cleared and verified empty instead of left in the box. Never used mid-turn.
  const idleClear = input?.clear ?? (profile?.exitClear != null && profile.exitClear !== 'backspace' ? [profile.exitClear] : null);
  if ((input?.clearWorking == null && idleClear === null) || host.key === undefined) return null;
  const flat = (text: string): string => text.replace(/\s+/g, '');
  /** Whether a refused per-key proof was already asked again during this take-back. */
  let reproved = false;
  for (let pressed = 0; ; pressed += 1) {
    const screen = await host.read(pane);
    if (screen === null) return { removed: false, note: 'the box could not be read, so the line may still be in it' };
    if (emptyBox(cli, screen)) return pressed === 0 ? null : { removed: true, note: 'the line was taken back out of the box' };
    const box = pressed === 0 ? null : readBox(cli, screen);
    const rest = box === null ? '' : flat([box.first, ...box.rows].join(''));
    const ours = pressed === 0 ? boxHoldsText(cli, line, screen) : rest !== '' && flat(line).startsWith(rest);
    if (!ours) return pressed === 0 ? null : { removed: false, note: 'the box holds other text than the line, so it was left as it is' };
    if (pressed >= MAX_WITHDRAW_PRESSES) return { removed: false, note: `the line stayed in the box through ${String(pressed)} clear presses` };
    const working = readScreen(cli, screen).kind === 'working';
    const keys = input?.clearWorking ?? (working ? null : idleClear);
    if (keys === null || keys.length === 0) return pressed === 0 ? null : { removed: false, note: 'no key is measured to clear the box on this screen; the line was left in it' };
    let refusedFirst = false;
    for (const [at, key] of keys.entries()) {
      if (await host.key(pane, key)) continue;
      // A per-key proof that refused the first key of a press is asked again once: a proof that
      // passes now re-reads the box from the top, so the press goes only onto exactly the line.
      if (at === 0 && !reproved && await reopenFence(host)) {
        refusedFirst = true;
        break;
      }
      return { removed: false, note: 'the pane did not take the clear key; the line may still be in the box' };
    }
    if (refusedFirst) {
      reproved = true;
      pressed -= 1;
      continue;
    }
    await host.wait(settleMs);
  }
}

/** Maximum clear-key rounds for an exact Codex own pointer. Measured on Codex
 *  (src/profiles/codex.yaml): one [ctrl+u, ctrl+k] pair clears one row at a time (four passes for
 *  a three-line draft); an own pointer has at most two rows (pointer plus one empty padding row). */
const MAX_OWN_POINTER_CLEAR_ROUNDS = 4;

/** What one clear did. `pressed`: a key reached the pane. `repeat`: this line already had its one
 *  clear, so nothing was pressed. */
export type LeftoverClear = { line: string; removed: boolean; pressed: boolean; note: string; repeat?: true };

/**
 * An earlier wake's own line, left in the box when its Enter did not submit it. Two spaced looks
 * must show a screen with no turn running and a box holding exactly one of `lines`, then the
 * profile's clear keys are pressed and the pane is read again. Exact Codex own pointers clear
 * row by row per the profile contract for up to `MAX_OWN_POINTER_CLEAR_ROUNDS` rounds, stopping
 * immediately if the box holds anything other than the exact own pointer; other lines take one
 * clear pass. A line still there is reported and gets no second attempt; `claim`, asked before
 * the first key, keeps that true across passes. Other text, a dialog, a working screen or an
 * unreadable screen gets no key. Null when there is no such line or no clear key. The next pass
 * wakes the seat on the empty box.
 */
export async function clearLeftoverWake(
  host: TypedWakeHost,
  pane: string,
  cli: string,
  lines: readonly string[],
  options: { settleMs?: number; beforeEachKey?: () => boolean | Promise<boolean>; claim?: (line: string) => boolean; emptyRows?: true; exitClear?: true; rereadUnknown?: true } = {},
): Promise<LeftoverClear | null> {
  const settleMs = options.settleMs ?? WAKE_ENTER_SETTLE_MS;
  const profile = profileFor(cli);
  const input = profile?.input ?? null;
  // `exitClear`: a line that is the profile's exit text is taken out with the profile's own
  // `exit_clear` key — measured live on Codex, where ctrl+u left `/exit` under the slash popup and one
  // backspace per character cleared it (src/profiles/codex.yaml).
  const keys = input?.clearWorking ?? input?.clear ?? [];
  const exitText = profile?.exit ?? null;
  const exitKey = options.exitClear === true && exitText !== null ? profile?.exitClear ?? null : null;
  if ((exitKey === null && keys.length === 0) || host.key === undefined) return null;
  const sitting = (screen: string | null, line: string): boolean => screen !== null
    && readScreen(cli, screen).kind === 'unsent'
    // `emptyRows`: the line may stand above empty rows of the CLI's own frame (src/watch/own-box.ts).
    && (cli === 'codex' && ownPointerSeat(line) !== null
      ? holdsOwnPointer(cli, line, screen)
      : boxHoldsText(cli, line, screen) || (options.emptyRows === true && boxHoldsTextAndEmptyRows(cli, line, screen)));
  let first = await host.read(pane);
  // Reuse the bounded echo-settle allowance, not a guessed new screen grammar. No key is
  // pressed on an unknown frame. A recovered frame must still pass every exact-text and
  // ownership check below; another person's draft never becomes a cleanup candidate.
  if (options.rereadUnknown === true && cli === 'codex') {
    for (let look = 0; look < LINE_SETTLE_LOOKS && (first === null || readScreen(cli, first).kind === 'unknown'); look++) {
      await host.wait(settleMs);
      first = await host.read(pane);
    }
    if (first === null || readScreen(cli, first).kind === 'unknown') return {
      line: lines[0] ?? '', removed: false, pressed: false,
      note: 'the screen is still unrecognised; the exact input cannot be proved, so no withdrawal key was pressed; capture needed',
    };
  }
  const line = lines.find((one) => sitting(first, one));
  if (line === undefined) return null;
  await host.wait(settleMs);
  if (!sitting(await host.read(pane), line)) return null;
  // The exit key's attempt is its own: a clear an earlier build spent on the wake line's keys
  // (which Codex ignores under its slash popup) does not use up this one.
  const byExitKey = exitKey !== null && line === exitText;
  if (options.claim !== undefined && !options.claim(byExitKey ? `${line} (${exitKey})` : line)) {
    return { line, removed: false, pressed: false, repeat: true, note: 'the line already had its one clear; no key was pressed' };
  }
  const fenced = options.beforeEachKey === undefined ? host : keyFenced(host, undefined, options.beforeEachKey);
  if (byExitKey) return clearByExitKey(host, fenced, pane, cli, line, exitKey, settleMs, options.emptyRows === true);
  if (keys.length === 0) return { line, removed: false, pressed: false, note: 'the profile names no clear key for this line; no key was pressed' };
  const isOwnCodexPointer = cli === 'codex' && ownPointerSeat(line) !== null;
  const maxRounds = isOwnCodexPointer ? MAX_OWN_POINTER_CLEAR_ROUNDS : 1;
  let pressed = false;
  for (let round = 0; round < maxRounds; round += 1) {
    for (const key of keys) {
      if (isOwnCodexPointer) {
        const current = await host.read(pane);
        if (!sitting(current, line) && !(pressed && emptyBox(cli, current))) {
          return { line, removed: false, pressed, note: 'the own pointer changed before the clear key; no further key was pressed' };
        }
      }
      if (!(await fenced.key!(pane, key))) {
        return { line, removed: false, pressed, note: 'the pane did not take the clear key; the line may still be in the box' };
      }
      pressed = true;
    }
    await host.wait(settleMs);
    const after = await host.read(pane);
    if (after === null) return { line, removed: false, pressed, note: 'the box could not be read after the clear; no further key was pressed' };
    if (emptyBox(cli, after)) return { line, removed: true, pressed, note: 'the line was taken back out of the box' };
    if (isOwnCodexPointer && !sitting(after, line)) {
      return { line, removed: false, pressed, note: 'the own pointer changed after the clear; no further key was pressed' };
    }
  }
  return {
    line,
    removed: false,
    pressed,
    note: maxRounds === 1
      ? 'the line did not leave the box after one clear; no further key was pressed'
      : `the line did not leave the box after ${String(maxRounds)} clear rounds; no further key was pressed`,
  };
}

/**
 * The exit text taken out with the profile's `exit_clear` key, once per character for a
 * backspace (`clearPresses`). Before each key the box is read again and must hold exactly what
 * the keys so far leave — the text, then one character shorter each time — and the pane must
 * still be the seat's (the fence): anything else stops the clear at once, with no further key.
 * The note names the keys that reached the pane, so a log line proves what was pressed.
 */
async function clearByExitKey(
  host: TypedWakeHost,
  fenced: TypedWakeHost,
  pane: string,
  cli: string,
  line: string,
  key: string,
  settleMs: number,
  emptyRows: boolean,
): Promise<LeftoverClear> {
  const presses = clearPresses(key, line);
  const chars = [...line];
  // The first look is the whole box: exactly the text, over at most the frame's empty rows. After
  // a key, the input row alone must read as what the keys left: the CLI may draw its slash popup
  // under a shortened `/exi`, rows it draws itself, never typed text.
  const holds = (screen: string | null, text: string, first: boolean): boolean => {
    if (screen === null || readScreen(cli, screen).kind !== 'unsent') return false;
    if (first) return boxHoldsText(cli, text, screen) || (emptyRows && boxHoldsTextAndEmptyRows(cli, text, screen));
    return readBox(cli, screen)?.first === text;
  };
  const words = (count: number): string => (count === 0 ? 'no key' : `${key} ×${String(count)}`);
  let pressed = 0;
  for (let at = 0; at < presses.length; at += 1) {
    // What the box holds before this key: the whole text, less one character per backspace sent.
    const expected = key === 'backspace' ? chars.slice(0, chars.length - at).join('') : line;
    const now = at === 0 ? await host.read(pane) : (await host.wait(settleMs), await host.read(pane));
    if (at > 0 && now !== null && emptyBox(cli, now)) {
      return { line, removed: true, pressed: true, note: `the line was taken back out of the box (${words(pressed)})` };
    }
    if (!holds(now, expected, at === 0)) {
      return { line, removed: false, pressed: pressed > 0, note: `the box no longer held what the clear left (${words(pressed)}); no further key was pressed` };
    }
    if (!(await fenced.key!(pane, presses[at]!))) {
      return { line, removed: false, pressed: pressed > 0, note: `the pane did not take the clear key (${words(pressed)}); the line may still be in the box` };
    }
    pressed += 1;
  }
  await host.wait(settleMs);
  const after = await host.read(pane);
  if (after === null) return { line, removed: false, pressed: true, note: `the box could not be read after the clear (${words(pressed)}); no further key was pressed` };
  if (emptyBox(cli, after)) return { line, removed: true, pressed: true, note: `the line was taken back out of the box (${words(pressed)})` };
  return { line, removed: false, pressed: true, note: `the line did not leave the box after one clear (${words(pressed)}); no further key was pressed` };
}

/** The host with every key path behind two gates: `each` is asked before every key of any kind,
 *  and the first key also waits for the one-shot `gate`. A false answer from either refuses that
 *  key and every later one (the pane takes nothing more). Reads pass through. */
const receiptGates = new WeakMap<TypedWakeHost, { parent: TypedWakeHost; enabled: boolean }>();

/** A verified read cancels the wake, but its own leftover/draft cleanup remains
 * authorized. Disable only read cancellation for cleanup; ownership gates stay on. */
async function withoutReceiptGates<T>(host: TypedWakeHost, run: () => Promise<T>): Promise<T> {
  const gates: { parent: TypedWakeHost; enabled: boolean }[] = [];
  for (let held = receiptGates.get(host); held !== undefined; held = receiptGates.get(held.parent)) {
    if (held.enabled) { held.enabled = false; gates.push(held); }
  }
  try { return await run(); } finally { for (const held of gates) held.enabled = true; }
}

function keyFenced(host: TypedWakeHost, gate?: () => boolean, each?: () => boolean | Promise<boolean>, receipt?: () => boolean): TypedWakeHost {
  const readGate = { parent: host, enabled: true };
  let state: 'closed' | 'open' | 'refused' = gate === undefined ? 'open' : 'closed';
  /** Set when the one-shot gate itself refused: that answer is final and is never asked again. */
  let gateRefused = false;
  let gateOpened = gate === undefined;
  const pass = async (): Promise<boolean> => {
    if (state === 'refused') return false;
    if (each !== undefined && !(await each())) {
      state = 'refused';
      return false;
    }
    if (state === 'closed') {
      state = gate!() ? 'open' : 'refused';
      if (state === 'open') gateOpened = true;
      else gateRefused = true;
    }
    // The unread listing and two idle reads are snapshots. A channel or native
    // reader may confirm during the awaited process proof; check at the effect.
    return state === 'open' && !(readGate.enabled && receipt?.());
  };
  const fenced: TypedWakeHost = {
    read: (pane) => host.read(pane),
    wait: (ms) => host.wait(ms),
    type: async (pane, text) => (await pass() ? host.type(pane, text) : false),
    enter: async (pane) => (await pass() ? host.enter(pane) : false),
    ...(host.prompt === undefined ? {} : { prompt: async (pane: string, text: string) => (await pass() ? host.prompt!(pane, text) : false) }),
    ...(host.key === undefined ? {} : { key: async (pane: string, key: string) => (await pass() ? host.key!(pane, key) : false) }),
  };
  // A per-key proof that refused is asked again, only on the wake's own request and only after the
  // gate opened: the one-shot gate's own refusal is final. Every key after a reopen still passes
  // the proof again, as every key always does.
  receiptGates.set(fenced, readGate);
  reopeners.set(fenced, async () => {
    if (state !== 'refused') return true;
    if (gateRefused || !gateOpened || each === undefined) return false;
    for (let look = 0; look < REPROVE_LOOKS; look += 1) {
      await host.wait(REPROVE_WAIT_MS);
      if (await each()) {
        state = 'open';
        return true;
      }
    }
    return false;
  });
  return fenced;
}

/** How many times a per-key proof that refused after the wake's line was typed is asked again,
 *  and the wait before each ask. A Claude lead's foreground set holds short-lived children (tool
 *  shells, its status line, sub-agents) that can come and go during one ancestry walk, so one
 *  failed walk is not proof the pane changed hands; a proof that keeps failing still sends nothing. */
const REPROVE_LOOKS = 3;
const REPROVE_WAIT_MS = 250;

/** The reopen of each fenced host, by the host keyFenced returned. */
const reopeners = new WeakMap<TypedWakeHost, () => Promise<boolean>>();

/** Asks a fenced host's per-key proof again after it refused. True when keys may go again (the
 *  fence was open, or the proof passed now); false for an unfenced host's refusal or a gate that
 *  refused, and for a proof that failed every time it was asked. */
async function reopenFence(host: TypedWakeHost): Promise<boolean> {
  const reopen = reopeners.get(host);
  return reopen === undefined ? false : reopen();
}

async function walkTypedWake(
  host: TypedWakeHost,
  pane: string,
  line: string,
  cli: string,
  options: TypedWakeOptions,
  marks: WakeMarks,
): Promise<TypedWakeResult> {
  const settleMs = options.settleMs
    ?? Math.max(WAKE_IDLE_SETTLE_FLOOR_MS, profileFor(cli)?.typedWakeSettleMs ?? WAKE_IDLE_SETTLE_MS);
  const enterSettleMs = options.enterSettleMs ?? WAKE_ENTER_SETTLE_MS;
  const pollMs = options.pollMs ?? POLL_MS;
  const ackSettleMs = options.ackSettleMs ?? pollMs;
  const verifyMs = options.verifyMs ?? WAKE_VERIFY_MS;
  const clock = options.now ?? Date.now;
  if (options.grokPaneKeys === true && (cli !== 'grok' || options.beforeEachKey === undefined)) {
    return { delivered: false, typed: false, tries: 0, reason: 'the Linux Grok wake requires a per-key launch proof' };
  }
  if (options.grokPaneKeys === true && line.includes('\n')) {
    return { delivered: false, typed: false, tries: 0, reason: 'the Linux Grok wake requires a single-line pointer' };
  }
  const agentPrompt = options.grokPaneKeys !== true && profileFor(cli)?.wake === 'agent-prompt';
  let firstScreen = await host.read(pane);
  let first = seenOf(cli, firstScreen);
  // A first read the classifier cannot place — no screen at all, or a frame that matches no
  // screen — is read once more before the wake refuses. A loaded terminal host has been seen to
  // answer a first read slowly with a frame that is not the pane's settled screen, and the wake
  // then refused a seat sitting at its empty idle prompt (2026-11-17: an idle Grok seat, the
  // second wake 10 s later landed). The second look types nothing; the two idle reads below
  // still stand between any look and a key.
  if (first === 'unknown' || first === 'unreadable') {
    await host.wait(options.rereadMs ?? WAKE_FIRST_REREAD_MS);
    firstScreen = await host.read(pane);
    first = seenOf(cli, firstScreen);
  }
  // A Linux Grok send may wait out a working read without taking a key. Other non-idle
  // frames still refuse, and the wait must end at an empty box that survives the second read.
  const grokMayWait = options.grokPaneKeys === true && first === 'working';
  if ((options.emptyBoxOnly === true || options.past !== undefined || (options.grokPaneKeys === true && !grokMayWait)) && first !== 'idle') {
    if (first === 'unsent' && firstScreen !== null && holdsWakeLine(cli, line, firstScreen)) marks.stuckInBox = true;
    const blocked = wakeBlockOf(cli, firstScreen, options);
    return {
      delivered: false,
      typed: false,
      tries: 0,
      reason: `the first read showed ${first}, not an empty idle prompt; nothing was typed`,
      ...(first === 'unknown' ? { unrecognised: true } : {}),
      ...blockedField(options, blocked),
    };
  }
  const initialBlock = wakeBlockOf(cli, firstScreen, options);
  if (initialBlock !== null) {
    return {
      delivered: false,
      typed: false,
      tries: 0,
      reason: `the first read showed ${first}, not an empty idle prompt; nothing was typed`,
      ...(first === 'unknown' ? { unrecognised: true } : {}),
      ...blockedField(options, initialBlock),
    };
  }
  // The line may already be in the box — a wake child killed after typing, a wake asked twice,
  // an Enter that did not submit. That wake presses Enter into exactly this line and never types
  // it again; the two-look guard below still stands between the look and the key.
  const heldAtFirstLook = firstScreen !== null
    && readScreen(cli, firstScreen).kind === 'unsent'
    && holdsWakeLine(cli, line, firstScreen);
  let tries = 0;
  let lineTyped = false;
  let keyedReturn = false;
  let screen: string | null;
  let previous: string | null = null;
  let previousHeld = false;
  let settleLooks = 0;
  /** Whether this wake already asked a refused per-key proof again before an Enter. */
  let reproved = false;
  if (heldAtFirstLook) {
    await host.wait(enterSettleMs);
    const reread = await host.read(pane);
    if (reread === null) {
      const blocked = wakeBlockOf(cli, reread, options);
      return {
        delivered: false,
        typed: false,
        tries: 0,
        reason: 'the screen could not be read after the line was found in the box; no Enter was pressed',
        ...blockedField(options, blocked),
      };
    }
    const rereadClassified = readScreen(cli, reread);
    const rereadBlock = wakeBlockOf(cli, reread, options, rereadClassified);
    if (rereadBlock !== null) {
      const kind = rereadClassified.kind;
      return {
        delivered: false,
        typed: false,
        tries: 0,
        reason: `the screen read ${kind} between the two looks; no Enter was pressed`,
        ...(kind === 'unknown' ? { unrecognised: true } : {}),
        ...blockedField(options, rereadBlock),
      };
    }
    const kind = rereadClassified.kind;
    if (kind === 'working') {
      return { delivered: false, typed: false, tries: 0, reason: 'a working screen showed before any Enter, so the line was not submitted by this wake; no Enter was pressed' };
    }
    if (kind !== 'unsent' || !holdsWakeLine(cli, line, reread)) {
      const why = kind === 'idle'
        ? 'the line left the box'
        : kind === 'unsent'
          ? 'the box held text other than the line'
          : `the screen read ${kind}`;
      return { delivered: false, typed: false, tries: 0, reason: `${why} between the two looks; no Enter was pressed`, ...(kind === 'unknown' ? { unrecognised: true } : {}) };
    }
    // Two looks, spaced by the settle, agree the box holds exactly the line: the same pair the
    // typed path waits for before its first Enter. A profile that submits by agent prompt does
    // not prompt into that leftover and does not press a key into it. The line stays where an
    // older wake left it, and this wake types nothing.
    if (agentPrompt) {
      return {
        delivered: false,
        typed: false,
        tries: 0,
        reason: 'the box already held the line; the agent prompt was not sent and nothing was typed',
      };
    }
    screen = reread;
    previous = reread;
    previousHeld = true;
  } else {
    if (first === 'scroll back') {
      // The pane sits scrolled back over its transcript: the CLI's own bottom rows stand there,
      // either in the composer's place or around a drawn one. One press of the key those rows
      // name returns to the prompt; the box is read twice after it, exactly as it is on any
      // other wake, so a draft the scroll was hiding refuses and nothing working is typed into.
      const returnKey = screenData(cli)?.scrollBack?.returnKey;
      if (returnKey === undefined || host.key === undefined) {
        return { delivered: false, typed: false, tries: 0, reason: 'the screen is scrolled back and no return key is bound; nothing was typed' };
      }
      if (!(await host.key(pane, returnKey))) {
        return { delivered: false, typed: false, tries: 0, reason: 'the pane did not take the return key; nothing was typed' };
      }
      keyedReturn = true;
      await host.wait(enterSettleMs);
      const returnedScreen = await host.read(pane);
      const returned = seenOf(cli, returnedScreen);
      if (returned !== 'idle') {
        const blocked = wakeBlockOf(cli, returnedScreen, options);
        return {
          delivered: false,
          typed: keyedReturn,
          tries: 0,
          reason: `the screen read ${returned} after the return key, not an empty idle prompt; no wake line was typed`,
          ...(returned === 'unknown' ? { unrecognised: true } : {}),
          ...blockedField(options, blocked),
        };
      }
    } else if (first === 'feedback survey') {
      // The pane sits at the CLI's post-turn feedback survey in the composer's place. The only
      // answer TeamCLI ever sends to this dialog is '0' (Skip), once; the pane is then re-read
      // twice after it, and the wake continues only if an empty idle prompt shows.
      const skipKey = screenData(cli)?.feedbackSurvey?.skipKey;
      if (skipKey === undefined || host.key === undefined) {
        return { delivered: false, typed: false, tries: 0, reason: 'the screen is at a feedback survey and no skip key is bound; nothing was typed' };
      }
      if (!(await host.key(pane, skipKey))) {
        return { delivered: false, typed: false, tries: 0, reason: 'the pane did not take the skip key; nothing was typed' };
      }
      keyedReturn = true;
      await host.wait(enterSettleMs);
      const returnedScreen = await host.read(pane);
      const returned = seenOf(cli, returnedScreen);
      if (returned !== 'idle') {
        const blocked = wakeBlockOf(cli, returnedScreen, options);
        return {
          delivered: false,
          typed: keyedReturn,
          tries: 0,
          reason: `the screen read ${returned} after the skip key, not an empty idle prompt; no wake line was typed`,
          ...(returned === 'unknown' ? { unrecognised: true } : {}),
          ...blockedField(options, blocked),
        };
      }
    } else if (first === 'working') {
      // A busy screen is not a refusal. Wait, on the injectable clock, until the box is
      // idle or the bound ends. A screen that stays working types nothing.
      const bound = options.workingBoundMs ?? verifyMs;
      let waited = 0;
      const started = clock();
      let screen = firstScreen;
      let kind = first;
      while (kind === 'working') {
        if (Math.max(waited, clock() - started) >= bound) {
          return { delivered: false, typed: false, tries: 0, reason: 'the screen stayed working until the bound; nothing was typed',
            ...(backgroundTaskRunning(cli, screen) ? { deferred: true as const } : {}) };
        }
        await host.wait(pollMs);
        waited += pollMs;
        screen = await host.read(pane);
        kind = seenOf(cli, screen);
      }
      if (kind !== 'idle') {
        const blocked = wakeBlockOf(cli, screen, options);
        return {
          delivered: false,
          typed: false,
          tries: 0,
          reason: `the first read showed ${kind}, not an empty idle prompt; nothing was typed`,
          ...(kind === 'unknown' ? { unrecognised: true } : {}),
          ...blockedField(options, blocked),
        };
      }
      firstScreen = screen;
    } else if (first === 'unsent' && firstScreen !== null) {
      // A draft stays the owner's. Keep a copy, and never press Enter into it. A paste
      // back belongs only on an empty box; this box is not empty, so the copy is the record.
      if (options.draftFile !== undefined) {
        try {
          writeFileSync(options.draftFile, firstScreen, { mode: 0o600 });
        } catch {
          // The box is untouched either way.
        }
      }
      return { delivered: false, typed: false, tries: 0, reason: 'the box held a draft; it was kept in a file and no Enter was pressed' };
    } else if (first !== 'idle') {
      // A frame no rule of the profile places: the caller tells the seat's lead, once.
      const blocked = wakeBlockOf(cli, firstScreen, options);
      return {
        delivered: false,
        typed: false,
        tries: 0,
        reason: `the first read showed ${first}, not an empty idle prompt; nothing was typed`,
        ...(first === 'unknown' ? { unrecognised: true } : {}),
        ...blockedField(options, blocked),
      };
    }
    await host.wait(settleMs);
    const secondScreen = await host.read(pane);
    const secondClassified = secondScreen === null ? undefined : readScreen(cli, secondScreen);
    const second = secondClassified === undefined ? 'unreadable' : secondClassified.kind;
    if (second !== 'idle') {
      const blocked = wakeBlockOf(cli, secondScreen, options, secondClassified);
      return {
        delivered: false,
        typed: keyedReturn,
        tries: 0,
        reason: keyedReturn
          ? `the screen read ${second} on the second idle read, not an empty idle prompt; nothing was typed`
          : `the second read showed ${second}, not an empty idle prompt; nothing was typed`,
        ...(second === 'unknown' ? { unrecognised: true } : {}),
        ...(!keyedReturn && backgroundTaskRunning(cli, secondScreen) ? { deferred: true as const } : {}),
        ...blockedField(options, blocked),
      };
    }
    const prePromptBlock = readSeatBlock({ cli, screenText: secondScreen, screen: secondClassified });
    if (prePromptBlock.blocked) {
      return {
        delivered: false,
        typed: keyedReturn,
        tries: 0,
        reason: formatSeatBlocked(prePromptBlock),
        ...blockedField(options, prePromptBlock),
      };
    }
    if (options.receipt?.()) return { delivered: true, typed: keyedReturn, tries: 0, reason: RECEIPT_REASON };
    if (agentPrompt) {
      return submitByAgentPrompt(host, pane, line, cli, pollMs, ackSettleMs, verifyMs, clock, keyedReturn, marks, options.receipt);
    }
    if (!(await host.type(pane, line))) {
      return { delivered: false, typed: keyedReturn, tries: 0, reason: 'the pane did not take the line; nothing was typed' };
    }
    lineTyped = true;
    marks.lineWritten = true;
    await host.wait(enterSettleMs);
    screen = await host.read(pane);
  }
  /** Whether this wake put a key into the pane: it typed the line, pressed the return key, or
   *  pressed an Enter. */
  const putKeys = (): boolean => keyedReturn || lineTyped || tries > 0;
  const typedWord = lineTyped ? 'typed' : 'found in the box';
  const heldReason = (kind: string, pressed: boolean): string => {
    const why = kind === 'unsent' ? 'the box held text other than the line' : `the screen read ${kind}`;
    return pressed ? `${why} and no working screen showed` : `${why} after the line was ${typedWord}; no Enter was pressed`;
  };
  /** Reads the two marks off a post-Enter read: the first read that shows the line gone is the
   *  submission confirmed (the bound's point), the first that shows the profile's working screen
   *  with the line gone is the redraw the trace reports beside it. Both are stamped once, from
   *  the clock the caller named, and a read before any Enter by this wake stamps nothing. */
  const observe = (read: string | null, preKind?: string, preHolds?: boolean): void => {
    if (read === null || tries === 0) return;
    const kind = preKind ?? readScreen(cli, read).kind;
    if (kind !== 'working' && kind !== 'idle') return;
    if (preHolds ?? holdsWakeLine(cli, line, read)) return;
    const at = clock();
    if (marks.submittedAt === undefined) marks.submittedAt = at;
    if (kind === 'working' && marks.workingAt === undefined) marks.workingAt = at;
  };
  for (;;) {
    observe(screen);
    if (screen === null) {
      return {
        delivered: false,
        typed: putKeys(),
        tries,
        reason: tries === 0
          ? `the screen could not be read after the line was ${typedWord}; no Enter was pressed`
          : 'the screen could not be read and no working screen showed; no further Enter was pressed',
      };
    }
    const classifiedScreen = readScreen(cli, screen);
    const kind = classifiedScreen.kind;
    if (lineTyped && kind === 'unknown') marks.unrecognised = true;
    const loopBlock = readSeatBlock({ cli, screenText: screen, screen: classifiedScreen });
    if (loopBlock.blocked && loopBlock.category !== 'unrecognised') {
      return {
        delivered: false,
        typed: putKeys(),
        tries,
        reason: heldReason(kind, tries > 0),
        ...blockedField(options, loopBlock),
      };
    }
    if (kind === 'working') {
      if (tries === 0) {
        return { delivered: false, typed: putKeys(), tries, reason: 'a working screen showed before any Enter, so the line was not submitted by this wake; no Enter was pressed' };
      }
      if (holdsWakeLine(cli, line, screen)) {
        return { delivered: false, typed: putKeys(), tries, reason: stillHeldReason(tries) };
      }
      return { delivered: true, typed: putKeys(), tries, reason: `the working screen showed after ${String(tries)} Enter${tries === 1 ? '' : 's'}` };
    }
    const holds = holdsWakeLine(cli, line, screen);
    // The first Enter waits for two looks at the drawn line. The pair agrees on the facts that
    // matter — the composer holds exactly the line — not on whole frames: a ticking counter
    // between the looks is not a reason to wait, and a line already drawn is looked at again at
    // once. A look that does not hold the line keeps the echo settle; a box that settles on
    // something else, or holds the line without settling, is never pressed.
    if (tries === 0 && !(holds && previousHeld)) {
      if (!holds && previous === screen) {
        return { delivered: false, typed: putKeys(), tries, reason: heldReason(kind, false) };
      }
      if (settleLooks >= LINE_SETTLE_LOOKS) {
        return {
          delivered: false,
          typed: putKeys(),
          tries,
          reason: holds
            ? 'the drawn line did not settle; no Enter was pressed'
            : heldReason(kind, false),
        };
      }
      previous = screen;
      previousHeld = holds;
      settleLooks += 1;
      if (!holds) await host.wait(enterSettleMs);
      screen = await host.read(pane);
      continue;
    }
    if (!holds) {
      return { delivered: false, typed: putKeys(), tries, reason: heldReason(kind, tries > 0) };
    }
    if (tries >= MAX_WAKE_ENTERS) {
      const ack = await pollSubmitted(host, pane, cli, line, pollMs, verifyMs, clock, observe, options.receipt);
      if (ack === 'receipt') {
        return { delivered: true, typed: putKeys(), tries, reason: 'the drop read receipt is there' };
      }
      if (ack === 'submitted') {
        return { delivered: true, typed: putKeys(), tries, reason: `the working screen showed after ${String(tries)} Enter${tries === 1 ? '' : 's'}` };
      }
      return { delivered: false, typed: putKeys(), tries, reason: `the line stayed in the box through ${String(tries)} Enters and no working screen showed` };
    }
    // A retry Enter is proved by a read taken now, not by the screen the receipt wait
    // started from. A draft, a busy screen or a dialog that appeared during that wait
    // gets no Enter.
    let enterScreen = screen;
    let enterClassified: Screen = classifiedScreen;
    if (tries > 0) {
      const fresh = await host.read(pane);
      observe(fresh);
      if (fresh === null) {
        const blocked = readSeatBlock({ cli, screenText: fresh });
        return {
          delivered: false,
          typed: putKeys(),
          tries,
          reason: 'the screen could not be read and no working screen showed; no further Enter was pressed',
          ...blockedField(options, blocked.blocked ? blocked : null),
        };
      }
      enterScreen = fresh;
      enterClassified = readScreen(cli, fresh);
      const freshBlock = readSeatBlock({ cli, screenText: fresh, screen: enterClassified });
      if (freshBlock.blocked) {
        const freshKind = enterClassified.kind;
        return {
          delivered: false,
          typed: putKeys(),
          tries,
          reason: heldReason(freshKind, true),
          ...(freshKind === 'unknown' ? { unrecognised: true } : {}),
          ...blockedField(options, freshBlock),
        };
      }
      const freshKind = enterClassified.kind;
      const freshHolds = holdsWakeLine(cli, line, fresh);
      if (freshKind === 'working' && !freshHolds) {
        return { delivered: true, typed: putKeys(), tries, reason: `the working screen showed after ${String(tries)} Enter${tries === 1 ? '' : 's'}` };
      }
      if (freshKind !== 'unsent' || !freshHolds) {
        return {
          delivered: false,
          typed: putKeys(),
          tries,
          reason: freshKind === 'working' ? stillHeldReason(tries) : heldReason(freshKind, true),
        };
      }
    }
    const preEnterBlock = tries > 0
      ? readSeatBlock({ cli, screenText: enterScreen, screen: enterClassified })
      : loopBlock;
    if (preEnterBlock.blocked) {
      return {
        delivered: false,
        typed: putKeys(),
        tries,
        reason: formatSeatBlocked(preEnterBlock),
        ...(preEnterBlock.screen.kind === 'unknown' ? { unrecognised: true } : {}),
        ...blockedField(options, preEnterBlock),
      };
    }
    // Muse and Antigravity submit with Enter. The host's enter is that key, not Return.
    if (!(await host.enter(pane))) {
      // A per-key proof that refused this Enter after the line was in the box is asked again,
      // once per wake (2026-11-26: a lead's line sat unsent because one ancestry walk failed).
      // A proof that passes now starts the Enter's guard over: two fresh looks must agree that
      // the box holds exactly the line and no turn runs, or no Enter goes and the take-back
      // below handles the line.
      if (!reproved && putKeys() && options.emptyBoxOnly !== true && options.past === undefined && await reopenFence(host)) {
        reproved = true;
        previous = null;
        previousHeld = false;
        settleLooks = 0;
        screen = await host.read(pane);
        continue;
      }
      return { delivered: false, typed: putKeys(), tries, reason: 'the pane did not take the Enter; no further Enter was pressed' };
    }
    tries += 1;
    // One bounded ack settle before the first look at what the Enter did: a read taken at zero
    // delay sees the row before the key has been drawn, which is what made the walk press a
    // second Enter and then wait a poll. The look itself classifies the outcome.
    await host.wait(ackSettleMs);
    const after = await host.read(pane);
    observe(after);
    if (after !== null) {
      const working = readScreen(cli, after).kind === 'working';
      const holds = holdsWakeLine(cli, line, after);
      if (working && !holds) {
        return { delivered: true, typed: putKeys(), tries, reason: `the working screen showed after ${String(tries)} Enter${tries === 1 ? '' : 's'}` };
      }
      // The line still sitting, with no working screen, means the submit did not take. Wait
      // out the receipt bound before another Enter or a give-up: a receipt while the line
      // stays held is delivered, and no Enter is counted as delivered without that wait.
      if (!working && holds) {
        const ack = await pollSubmitted(host, pane, cli, line, pollMs, verifyMs, clock, observe, options.receipt);
        if (ack === 'receipt') {
          return { delivered: true, typed: putKeys(), tries, reason: 'the drop read receipt is there' };
        }
        if (ack === 'submitted') {
          return { delivered: true, typed: putKeys(), tries, reason: `the working screen showed after ${String(tries)} Enter${tries === 1 ? '' : 's'}` };
        }
        if (tries >= MAX_WAKE_ENTERS) {
          return { delivered: false, typed: putKeys(), tries, reason: `the line stayed in the box through ${String(tries)} Enters and no working screen showed` };
        }
        screen = after;
        continue;
      }
    }
    const ack = await pollSubmitted(host, pane, cli, line, pollMs, verifyMs, clock, observe, options.receipt);
    if (ack === 'receipt') {
      return { delivered: true, typed: putKeys(), tries, reason: 'the drop read receipt is there' };
    }
    if (ack === 'submitted') {
      return { delivered: true, typed: putKeys(), tries, reason: `the working screen showed after ${String(tries)} Enter${tries === 1 ? '' : 's'}` };
    }
    if (ack === 'held') {
      return { delivered: false, typed: putKeys(), tries, reason: stillHeldReason(tries) };
    }
    screen = await host.read(pane);
  }
}

/** The bytes a pointer line leaves for the wake-attempt token the watch appends (` [w:<hex>]`). */
export const POINTER_TOKEN_RESERVE = 16;

/**
 * The typed pointer a stamped record's re-send types (E7b; the Claude adapter's §2.4): one line
 * for every message waiting at the seat, never one per message. It carries no body, no subject
 * and nothing a sender wrote — only the count, the seat's own name and fixed words — so a message
 * cannot put words into the seat's prompt. The command it names serves every waiting body, each
 * ending with its own `team reply` / `team ack` line, so the seat clears its backlog in one turn.
 *
 *   team: <n> unread message[s] waiting — read them all with: team drops --read --seat <seat>
 *
 * Null when the line does not fit `max` UTF-8 bytes with room for the attempt token.
 */
export function pointerLine(count: number, seat: string, max: number): string | null {
  const line = `team: ${String(count)} unread message${count === 1 ? '' : 's'} waiting — read them all with: team drops --read --seat ${seat}`;
  if (line.includes('\n') || Buffer.byteLength(line, 'utf8') > max - POINTER_TOKEN_RESERVE) return null;
  return line;
}

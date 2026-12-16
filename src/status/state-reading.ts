// One reading of a seat's screen, and the one word STATE is spelled from. `team status`, the send's
// refusal, the watch's wake guard and `team restart` all take their cause from `readSeatCause`, so
// the four can never read the same screen differently: a screen that says `blocked: model error`
// in the table is the one restart closes, and a wall the table calls past is one a send may cross.
import { limitStateOf, type LimitContext, type LimitState } from '../quota/limit-reset.ts';
import { herdrUnreliable } from '../profiles/index.ts';
import { readScreenHost } from '../launch/screen-host.ts';
import { ownBoxText } from '../watch/own-box.ts';
import { boxUnderError, hasBackgroundWork, readScreen, screenWord, type Screen, type ScreenOptions } from '../watch/screen.ts';
import { reconcileStatusWithScreen } from '../watch/status-events.ts';
import { UNREAD_TEXT, type ConditionReason, type SeatCondition } from './seat-condition.ts';
import { plainLine } from '../launch/plain.ts';
import { wakeAge } from './wake.ts';

/**
 * The closed set a row's STATE is spelled from, one word each with one source:
 *
 * - `working`, `ready`: the CLI is busy, or idle at its prompt — herdr's word, or the screen's
 *   for a profile herdr cannot report. herdr's `done` is `ready`: a finished turn nobody looked
 *   at is as free as an idle one, and delivery, wakes and swaps already read it so.
 * - `waiting (N tasks)`: an empty prompt with profile-proven background tasks; it takes wakes.
 * - `blocked: <reason>`: a usage wall, a model error, an API error that ends every turn, a full
 *   context, a dialog, or a recorded wait for the owner.
 *   A wall whose own reset is past reads `ready: limit reset, unproven` until a turn proves it.
 * - `draft <age>`: the box holds a person's text. TeamCLI's own text is never a draft: the watch
 *   clears it, and the row reads `ready`.
 * - `exited`: the pane is back at its shell.
 * - `not running`: no pane holds the seat.
 * - `elsewhere (<host>)`: the registry places the team on another machine.
 * - `unknown`: no source answered; the one state that says "look at the pane".
 *
 * A row may add `, parked`, `, temporary` or `, paused` after the word. A seat the file stops
 * reads `stopped` and is shown only under `--all`.
 */
export const STATE_WORDS = ['working', 'ready', 'waiting', 'blocked', 'draft', 'exited', 'not running', 'elsewhere', 'unknown'] as const;
export type StateWord = (typeof STATE_WORDS)[number];

/** The closed-set word a row's state starts with, `stopped` for a seat the file stops, or null
 *  for a phrase outside the set. */
export function stateWordOf(state: string): StateWord | 'stopped' | null {
  if (state === 'stopped' || state.startsWith('stopped,')) return 'stopped';
  for (const word of STATE_WORDS) {
    if (state === word || state.startsWith(`${word}:`) || state.startsWith(`${word} `) || state.startsWith(`${word},`)) return word;
  }
  return null;
}

/** A seat no pane holds now: the file stops it, nothing runs it, or its CLI exited. */
export function rowGone(state: string): boolean {
  const word = stateWordOf(state);
  return word === 'stopped' || word === 'not running' || word === 'exited';
}

/** The screens that wait on a person or a key: the reason a blocked row names. */
const DIALOG_KINDS: ReadonlySet<Screen['kind']> = new Set<Screen['kind']>([
  'permission', 'plan approval', 'confirmation', 'login', 'resume picker', 'trust', 'question', 'exit question', 'vendor notice', 'feedback survey',
]);

/**
 * What a screen says about its seat, before any word of the terminal host.
 *
 * - `cause`: `quota` while a usage wall or a full context holds (`limit` says which way), an
 *   `error` when the last turn ended in a provider or model error, a `dialog` for a screen that
 *   waits on a person or a key, else null. A wall whose reset is past is no cause: `limit` then
 *   reads `unproven`.
 * - `box`: what the CLI's own input box holds under whatever the screen shows: `empty` (the CLI's
 *   own placeholder included), `text`, or `unread` where no box can be read.
 */
export type SeatCause = {
  screen: Screen;
  cause: 'quota' | 'error' | 'dialog' | null;
  limit: LimitState;
  /** The conversation is full. Waiting for a reset alone does not clear it. */
  contextFull: boolean;
  box: 'empty' | 'text' | 'unread';
};

export function readSeatCause(cli: string, text: string | null | undefined, limits?: LimitContext, options?: ScreenOptions): SeatCause {
  return seatCauseOf(cli, text, readScreen(cli, text ?? undefined, options), limits, options);
}

/** The same, of a screen the caller has already read. */
export function seatCauseOf(cli: string, text: string | null | undefined, screen: Screen, limits?: LimitContext, options?: ScreenOptions): SeatCause {
  const limit = limitStateOf(cli, text, screen, limits);
  const composer = typeof text === 'string' ? boxUnderError(cli, text, options) : 'unknown';
  return {
    screen,
    cause: limit === 'holds' || limit === 'raised' ? 'quota'
      : screen.kind === 'provider error' ? 'error'
        : DIALOG_KINDS.has(screen.kind) ? 'dialog' : null,
    limit,
    contextFull: screen.kind === 'rate limit' && screen.reason?.startsWith('context full') === true,
    box: composer === 'idle' ? 'empty' : composer === 'unsent' ? 'text' : 'unread',
  };
}

/** Whether the seat's last turn ended in a model, provider or quota error and left the CLI at its
 *  own empty prompt: nothing waits for an answer, and nothing typed would be lost by a restart. */
export function endedOnError(reading: SeatCause): boolean {
  return (reading.screen.kind === 'rate limit' || reading.cause === 'error') && reading.box === 'empty';
}

/**
 * Why a seat is blocked, or null when its screen shows no block. `base` is the word herdr (or,
 * for a profile herdr cannot report, the screen) gives the seat. A wall that names its own
 * reason — out of tokens, a full context — stands whatever that word is; a plain quota wall, a
 * model fault and a repeated API error stand once the prompt is back (`quiet`) or the word is
 * already `blocked`; a live dialog stands even when herdr still reports `working` (matching watch).
 */
function blockedReason(reading: SeatCause, base: string): { text: string; code: ConditionReason } | null {
  const { screen } = reading;
  const settled = base === 'idle' || base === 'done' || base === 'blocked';
  if (screen.kind === 'rate limit') {
    if (reading.cause !== 'quota') return null;
    const again = reading.limit === 'raised' ? ', refused again after its reset' : '';
    const reset = screen.reset === null ? '' : `, resets ${screen.reset.kind} ${screen.reset.value}${again}`;
    if (screen.reason !== undefined) {
      const code = reading.contextFull ? 'context_full' : (screen.reason === 'out of tokens' || screen.reason === 'vendor limit') ? 'usage' : 'other';
      return { text: `${screen.reason}${reset}`, code };
    }
    if (!settled) return null;
    return { text: screen.reset === null ? 'quota, no reset time named' : `quota${reset}`, code: 'usage' };
  }
  if (screen.kind === 'provider error' && settled) {
    if (screen.reason === 'repeated-api-error') return { text: `API Error ${screen.status ?? '?'} on repeated turns`, code: 'other' };
    if (screen.reason === 'model') return { text: 'model error', code: 'model_error' };
    return base === 'blocked' ? { text: 'provider error', code: 'other' } : null;
  }
  if (reading.cause === 'dialog') {
    return screen.kind === 'trust'
      ? { text: 'trust dialog', code: 'dialog' }
      : { text: `dialog (${screen.kind})`, code: 'dialog' };
  }
  if (base === 'blocked' && reading.limit !== 'unproven') return { text: 'dialog', code: 'dialog' };
  return null;
}

/** One live seat's STATE, read from herdr's word and its screen. `draft` is the age in seconds
 *  of a person's text in the box (null when no watch pass has recorded when it appeared), absent
 *  when the box holds none; `ownBox` names TeamCLI's own leftover, which reads `ready`. `odd` is
 *  a herdr word outside its own set, said in a note. */
export type SeatStateReading = {
  state: string;
  screen: Screen;
  draft?: number | null;
  ownBox: ReturnType<typeof ownBoxText>;
  odd?: string;
  /** Why it is blocked, and since when the state stands, where something recorded it. */
  reason?: ConditionReason;
  since?: string;
  /** It looks idle, and nothing this pass read proved its box empty. */
  unread?: true;
};

const HERDR_WORDS: ReadonlySet<string> = new Set(['', 'idle', 'done', 'working', 'blocked']);

export function readSeatState(input: {
  cli: string;
  name: string;
  status: string;
  screenText: string | undefined;
  unsentSince: string | undefined;
  now: Date;
  limits?: LimitContext;
}): SeatStateReading {
  const reading = readSeatCause(input.cli, input.screenText, input.limits);
  const { screen } = reading;
  const refusal = input.limits?.refusal?.();
  const held = input.limits?.accountHold ?? (refusal?.quota === true ? refusal : undefined);
  if (held !== undefined || (screen.kind === 'rate limit' && (screen.reason === 'monthly usage limit' || screen.reason === 'repeated HTTP 429'))) {
    const reset = held !== undefined ? held.reset : (screen.kind === 'rate limit' ? screen.reset : null);
    const words = reset === null ? 'no reset known' : `resets ${reset.kind} ${reset.value}`;
    return { state: `blocked: out of quota, ${words}`, screen, ownBox: null, reason: 'usage',
      ...(held === undefined ? {} : { since: new Date(held.since).toISOString() }) };
  }
  // The host's word is matched as it is printed: control characters are never part of a word.
  const status = plainLine(input.status);
  const reconciledStatus = (status === 'idle' || status === 'working' || status === 'done' || status === 'blocked')
    ? reconcileStatusWithScreen(input.cli, status, input.screenText)
    : status;
  const past = reading.limit === 'unproven';
  const unknownReading = !herdrUnreliable(input.cli) && status === 'unknown'
    ? readScreenHost({ cli: input.cli, kind: screen.kind, status })
    : null;
  const resolvedUnknown = unknownReading === null || unknownReading.decision === 'unknown'
    ? null
    : unknownReading.decision === 'working'
      ? 'working'
      : unknownReading.decision === 'blocked'
        ? 'blocked'
        : 'idle';
  // A profile herdr cannot report is read from its screen; a wall past its reset is its prompt.
  // An explicit `unknown` host word resolves from a recognised screen via the shared reading;
  // known host words keep their existing display rules untouched.
  const base = !herdrUnreliable(input.cli)
    ? (resolvedUnknown ?? reconciledStatus)
    : past ? 'idle' : screenWord(screen);
  // A herdr word outside its own set is said in a note, unless the profile's screen stands for it.
  const odd = (herdrUnreliable(input.cli) && screen.kind !== 'unknown')
    || resolvedUnknown !== null
    || HERDR_WORDS.has(status) ? {} : { odd: status };
  const reason = blockedReason(reading, base);
  if (reason !== null) {
    const wall = screen.kind === 'rate limit' && screen.reset !== null ? input.limits?.seenAt?.(screen.reset.value) ?? null : null;
    return { state: `blocked: ${reason.text}`, screen, ownBox: null, reason: reason.code, ...(wall === null ? {} : { since: new Date(wall).toISOString() }), ...odd };
  }
  // The foreground composer stays idle/unsent for typed wakes. Active background work changes
  // the status row only; a real dialog or quota hold above has already taken precedence.
  if ((screen.kind === 'idle' || screen.kind === 'unsent' || (screen.kind === 'working' && screen.background === true))
    && hasBackgroundWork(input.cli, input.screenText, { agentCounts: false })) {
    return { state: 'working: background', screen, ownBox: null };
  }
  if (base === 'working') {
    if (input.screenText === undefined || input.screenText.trim() === '') {
      return { state: 'unknown: screen unread', screen, ownBox: null, unread: true as const };
    }
    return { state: 'working', screen, ownBox: null };
  }
  if (base === 'idle' || base === 'done' || past) {
    // The box under a wall past its reset is read as the box it is.
    const holdsText = screen.kind === 'unsent' || (past && reading.box === 'text');
    // A box holding exactly a line TeamCLI typed is its own leftover (src/watch/own-box.ts): the
    // watch clears it, and it is never a person's draft.
    const ownBox = holdsText ? ownBoxText(input.cli, input.name, input.screenText) : null;
    if (holdsText && ownBox === null) {
      const since = input.unsentSince === undefined ? NaN : Date.parse(input.unsentSince);
      const age = Number.isNaN(since) ? null : Math.max(0, Math.floor((input.now.getTime() - since) / 1000));
      return { state: `draft ${age === null ? '?' : wakeAge(age)}`, screen, draft: age, ownBox: null, ...(Number.isNaN(since) ? {} : { since: new Date(since).toISOString() }) };
    }
    if (past) return { state: `ready: limit reset, unproven${reading.contextFull ? '; context full' : ''}`, screen, ownBox };
    if (screen.kind === 'idle' && screen.backgroundTasks !== undefined) {
      const count = screen.backgroundTasks;
      return { state: `waiting (${count} ${count === 1 ? 'task' : 'tasks'})`, screen, ownBox };
    }
    // herdr's word stands over a screen no profile reads, and the row says so.
    const unread = screen.kind === 'unknown' && input.screenText !== undefined && input.screenText.trim() !== '';
    // Only a box read empty (or holding TeamCLI's own line) is proof; the word stands either way.
    const proved = screen.kind === 'idle' || ownBox !== null;
    return { state: unread ? 'ready: screen not recognised' : 'ready', screen, ownBox, ...(proved ? {} : { unread: true as const }) };
  }
  return { state: 'unknown', screen, ownBox: null, ...odd };
}

/** A row's state for a machine. The word is the row's own closed-set word; the reason is the code
 *  its reading gave, never read back out of the prose. */
export function conditionOfRow(row: { state: string; reason?: ConditionReason; since?: string; unread?: true }): SeatCondition {
  if (row.unread === true) return { state: 'unknown', reason: 'unread', reason_text: UNREAD_TEXT, since: row.since ?? null };
  const word = stateWordOf(row.state);
  const state = word === 'stopped' || word === 'not running' ? 'not_running'
    : word === null || word === 'elsewhere' ? 'unknown' : word;
  const text = /^[a-z ]+: (.+)$/.exec(row.state.replace(/(?:, (?:parked|temporary|paused))+$/, ''))?.[1] ?? null;
  return {
    state,
    reason: state === 'blocked' ? row.reason ?? 'other' : null,
    reason_text: text,
    since: row.since ?? null,
  };
}

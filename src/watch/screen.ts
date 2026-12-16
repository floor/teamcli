// What a pane's visible text shows, read against the shapes of its CLI. A screen that matches no
// shape is "unknown": never ready, never idle, and never grounds for typing anything.
// The text may keep its ANSI styling, as `herdr pane read --format ansi` reads it: matching
// runs on the plain form, and the styling tells a greyed suggestion from typed text.
import { readFileSync } from 'node:fs';
import { stripSgr } from '../ansi.ts';
import { modelFaultTail, outOfTokensReset, outOfTokensTail, repeatedApiErrorTail } from '../quota/token-fallback.ts';
import { classifyLines, composerBox, composeLines, foldMarked, foldOf, placeholder, questionTextOf, statusRowOf, type Box, type Fold, type QuestionReading, type ReadClock, type ScreenOptions } from './screen-core.ts';
import type { DeadConnectionAction, ScreenData, VersionRange } from './screen-data.ts';
import { quotaFor } from '../profiles/profile.ts';
import { figuresOf } from '../profiles/quota.ts';
import { loadScreen } from './screen-file.ts';

export type { Box, Fold, ReadClock, ScreenOptions };

/** The reset time a wall names, as the screen prints it: `kind` is the preposition the CLI's own
 *  sentence uses — `at` for a clock time (`11:00`, `2:10 PM GMT+2`), `in` for a span
 *  (`47h31m`) — so a reader never invents the other one. `value` is the displayed text and
 *  nothing more: no instant is parsed from it, and no timezone is assumed for a zone-less clock. */
export type Reset = { kind: 'at' | 'in'; value: string };

export type Screen =
  | { kind: 'idle'; backgroundTasks?: number } // empty prompt; task waiting does not block wakes
  | { kind: 'home' }                 // idle CLI landing screen with no composer; never accepts a wake
  | { kind: 'working'; background?: true } // a turn or a task under its inspection panel is running
  | { kind: 'unsent' }               // text left in the input box
  | { kind: 'scroll back' }          // the pane scrolled back over its transcript: the CLI's own
                                     // rows stand at the bottom — a footer in the composer's
                                     // place, or a marker above a drawn composer with a status
                                     // footer under it. Read only where the composer cannot be
                                     // read; the seat is at its prompt behind the scroll, so it
                                     // reads idle, and only a wake that may press the profile's
                                     // return key acts
  | { kind: 'feedback survey' }      // the CLI's post-turn feedback survey drawn at the bottom of
                                     // the pane in the composer's place: the typed wake answers it
                                     // with the profile's Skip key ('0') once, then re-reads and
                                     // continues only if an empty idle prompt shows
  | { kind: 'permission' }           // a permission dialog: its owner's to answer
  | { kind: 'plan approval' }        // a plan the agent wrote, waiting to execute: read before
                                     // `permission`, whose generic numbered choice it draws too;
                                     // the operator's to act on, and answerable
  | { kind: 'confirmation' }         // a confirmation the CLI or the agent raises before acting —
                                     // a mode switch, an unsent comment, a held message; read
                                     // before `permission` for the same reason, and answerable
  | { kind: 'login'; composer?: 'idle' | 'unsent' } // the CLI's own login screen: read after
                                     // `permission` so a shipped permission pattern keeps the
                                     // reading it had, and never answered. `composer`: the notice
                                     // stands over the CLI's own input box, which reads this way
  | { kind: 'resume picker' }        // the CLI's own session-resume picker when `-r <id>` found
                                     // no matching session: never answered; restart treats the
                                     // recorded conversation as non-resumable (fresh in dev mode)
  | { kind: 'trust' }                // a workspace trust question: left unanswered
  | { kind: 'question' }             // a question the agent asked: the operator's to act on
  | { kind: 'exit question' }        // the CLI's own question after the exit text was sent — its
                                     // "stop tasks and exit" one: a stop answers it with the
                                     // profile's `exit_confirm`, when the profile names that key
                                     // and this screen; an operator's to act on otherwise
  | { kind: 'vendor notice'; reason?: string } // the CLI's own notice, an update screen for one: carried
                                     // only by a captured, versioned record, and never answered
  | { kind: 'provider error'; reason?: 'model' | 'repeated-api-error'; status?: string; wakeRefusal?: true } // the
                                     // CLI's provider failed mid-response and the prompt is back:
                                     // a transient error, never typed into; `model`: the turn
                                     // failed on the model itself (a launch or model fault, never
                                     // quota); `repeated-api-error`: consecutive turns ended on the
                                     // same client error, named by `status`
  | { kind: 'rate limit'; reset: Reset | null; reason?: string; line?: string } // a usage limit, with the reset the
                                     // screen names and how it words it, or null when it names none;
                                     // a matched rule may also name an action the screen requires
  | { kind: 'dead connection'; line?: string; action?: DeadConnectionAction } // a profile-declared
                                     // dead-connection banner on an otherwise idle or unknown screen;
                                     // carries the matched screen line and the profile's action
  | { kind: 'unknown'; matched?: string; provenance?: 'profile' | 'custom' | 'floor' } // no shape this CLI's profile reads.
                                     // `matched` is the safety floor's own line when one is on the
                                     // screen — the one piece of an unrecognised prompt a reader
                                     // may quote back (the floor's footer or its numbered choice),
                                     // never a guess at what the dialog says. `provenance` names
                                     // the rule that recognised the screen: the shipped profile,
                                     // an added custom rule, or the floor. A screen with none is
                                     // one no rule recognised.

/** What a screen says a seat is doing, in the state words the readers use: an idle table or a
 *  composer holding text is `idle` (the two the CLI takes a line at), a running turn is
 *  `working`, every other screen the profile reads is `blocked` (someone has to act on it), and
 *  one no profile reads is `unknown`. The four words are the ones a herdr status can carry, so a
 *  profile herdr cannot report can be read with them in place of its word. */
export function screenWord(screen: Screen): 'idle' | 'working' | 'blocked' | 'unknown' {
  if (screen.kind === 'home' || screen.kind === 'idle' || screen.kind === 'unsent' || screen.kind === 'scroll back') return 'idle';
  if (screen.kind === 'working') return 'working';
  if (screen.kind === 'unknown') return 'unknown';
  return 'blocked';
}

export const GROK_PRIVACY_REPAIR = 'answer Opt out via /privacy and verify the ● Opt out row';

export function isGrokPrivacyNotice(screen: Screen): boolean {
  return screen.kind === 'vendor notice' && screen.reason === 'Grok coding data';
}

const ANSI_STRIP = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

// Existing idle-notice suppression also counts resident agents. That does not prove a task is
// running: 2.1.326/idle.txt was captured without submitting work. Status excludes that hint.
const CLAUDE_AGENT_COUNT = /·\s*←\s*[1-9][0-9]*\s+agents?\b/;
const CLAUDE_BACKGROUND_FOOTER = [
  // Captured in claude-code/2.1.333/mail-queued.txt (`esc to interrupt · ← for agents`).
  /\besc to interrupt\b/i,
  // Claude Code background shell / task / local-agent footer counts.
  /\b[1-9][0-9]*\s+(?:background\s+)?(?:tasks?|shells?|local\s+agents?|bash(?:es)?)\b/i,
];

const GEMINI_BACKGROUND_FOOTER = [
  // Captured in antigravity/background-tasks-idle.txt (`? for shortcuts     auto · Gemini 4 Argon · high · 2 task(s) · /tasks`).
  /\b[1-9][0-9]*\s+task\(s\)\s+·\s+\/tasks\b/,
];

const CLAUDE_TASK_PANEL_FOOTER = /^\s*↑\/↓ to navigate · x to stop · enter to view · esc to close\s*$/;

/** Whether the bottom footer shows background work (or, by default, resident Claude agents).
 *  Antigravity's recurring tasks do not prove a running turn: its own foreground markers must
 *  also read working. Status excludes resident-agent counts, which prove no active work. */
export function hasBackgroundWork(cli: string, rawScreen: string | undefined, options: { agentCounts?: boolean } = {}): boolean {
  if (rawScreen === undefined || rawScreen === '') return false;
  const footerLines = rawScreen
    .replace(/\r\n/g, '\n')
    .replace(ANSI_STRIP, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-4);
  if (cli === 'claude-code') {
    if (CLAUDE_TASK_PANEL_FOOTER.test(footerLines.at(-1) ?? '')) {
      const screen = readScreen(cli, rawScreen);
      if (screen.kind === 'working' && screen.background === true) return true;
    }
    if (options.agentCounts !== false && footerLines.some((line) => CLAUDE_AGENT_COUNT.test(line))) return true;
  }
  if (cli === 'cursor') {
    if (!footerLines.some((line) => /^[1-9][0-9]* tasks?$/.test(line))) return false;
    const screen = readScreen(cli, rawScreen);
    return screen.kind === 'idle' || screen.kind === 'unsent';
  }
  if (cli === 'antigravity' && classify(cli, rawScreen.split('\n')).kind !== 'working') return false;
  const patterns =
    cli === 'claude-code'
      ? CLAUDE_BACKGROUND_FOOTER
      : cli === 'antigravity' || cli === 'gemini'
        ? GEMINI_BACKGROUND_FOOTER
        : null;
  if (patterns === null) return false;
  return footerLines.some((line) => patterns.some((re) => re.test(line)));
}

function load(name: string): ScreenData {
  const data = loadScreen(readFileSync(new URL(`../profiles/${name}.yaml`, import.meta.url), 'utf8'), undefined, `${name}.yaml`);
  // loadScreen freezes its object. The quota patterns ride on a new frozen object, so the
  // frozen screen is left unchanged and importing this module does not write a new property.
  return Object.freeze({ ...data, quota: Object.freeze(quotaFor(name).slice()) });
}

// Every shipped CLI is data. The core owns the order.
const DATA: Record<string, ScreenData> = {
  'claude-code': load('claude-code'),
  codex: load('codex'),
  cursor: load('cursor'),
  antigravity: load('antigravity'),
  grok: load('grok'),
  gemini: load('gemini'),
  muse: load('muse'),
  jules: load('jules'),
  vibe: load('vibe'),
};

/** The shipped screen for a CLI, or null when this version has none. */
export function screenData(cli: string): ScreenData | null {
  return DATA[cli] ?? null;
}

/** The version range a vendor notice's record was captured on, or null when this CLI has none.
 *  A vendor notice exists only as such a record: no record, no vendor notice. */
export function vendorNoticeRange(cli: string): VersionRange | null {
  return DATA[cli]?.vendor_notice?.tested ?? null;
}

// The window the data patterns see: the pane's last 20 lines. Styled lines are trimmed only
// past their last escape; the core trims each line's plain form for matching.
function windowOf(lines: string[]): string[] {
  return lines.map((line) => line.trimEnd()).slice(-20);
}

// The whole visible screen, for a module or the Codex draft observation below. A module's CLI
// draws where it likes, and jules draws its session card at the top, above eighteen blank rows: the
// last-20 window never holds the card's status. The read ends its last row with a newline, and
// that newline is not a row, so it is dropped. The module owns the reading and the core still
// owns the stage order and the floor, which can only add caution.
function wholeOf(lines: string[]): string[] {
  const trimmed = lines.map((line) => line.trimEnd());
  if (trimmed.length > 1 && trimmed[trimmed.length - 1] === '') trimmed.pop();
  return trimmed;
}

// What a profile's reading may see: the whole screen for a CLI whose reading is a module, the
// window for data.
function linesFor(data: ScreenData, lines: string[]): string[] {
  return data.whole_screen === true ? wholeOf(lines) : windowOf(lines);
}

/** The same classification `classify` runs, against a screen that may carry added patterns. */
export function classifyData(data: ScreenData, lines: string[], options?: ScreenOptions | ReadClock): Screen {
  return classifyLines(data, linesFor(data, lines), options);
}

/** Every stage, in the core's order. The first one that matches wins. */
export function classify(cli: string | ScreenData, lines: string[], options?: ScreenOptions | ReadClock): Screen {
  const data = typeof cli === 'string' ? DATA[cli] : cli;
  if (!data) return { kind: 'unknown' };
  const recent = linesFor(data, lines);
  const read = classifyLines(data, recent, options);
  if (
    cli === 'codex' && read.kind === 'unknown'
    && read.provenance === undefined && read.matched === undefined
    && lines.length > recent.length
  ) {
    // A long Codex draft can push its prompt and blank frame above the last twenty rows
    // (0.160.0/rules-fit-17, rules-scrolled). Observe the whole visible frame with every
    // caution stage still ahead of the composer, so a spinner above the draft stays working.
    // A fully read home/trust frame can also span this height. Home has no composer, so it
    // permits no typing. This never proves an empty idle box, and the separate
    // composer/box readers retain their bounded proof before any typing or draft submission.
    const visible = classifyLines(data, wholeOf(lines), options);
    if (visible.kind === 'unsent' || visible.kind === 'working' || visible.kind === 'home' || visible.kind === 'trust') return visible;
  }
  if ((cli === 'grok' || cli === 'cursor') && read.kind === 'unknown' && lines.length > recent.length) {
    // On a tall viewport the chooser or folder-trust dialog is centered near the middle and the
    // legend/footer is at the bottom, with blank rows between. Widen to the last 96 lines only
    // when the recent window holds solely that legend/footer (and optional trust choices), so a
    // live composer, draft, or other dialog always wins.
    const tail = recent.map((line) => stripSgr(line).trim()).filter(Boolean);
    if (
      tail.length === 1
      && (tail[0] === 'Select ↑/↓ | Continue Enter | Quit Ctrl+q'
        || tail[0] === 'Select ↑/↓ | Continue Enter | Continue signed out Esc | Quit Ctrl+q')
    ) {
      const chooser = classifyLines(data, lines.slice(-96), options);
      if (chooser.kind === 'login') return chooser;
    }
    if (cli === 'grok') {
      const picker = classifyLines(data, lines.slice(-96), options);
      if (picker.kind === 'resume picker') return picker;
    }
    if (
      tail.length > 0
      && tail.every((line) => /^(?:Grok Build\s+[0-9].*|Yes, proceed\s+y|No, quit\s+n)$/.test(line))
    ) {
      const trust = classifyLines(data, lines.slice(-96), options);
      if (trust.kind === 'trust') return trust;
    }
  }
  return read;
}

/** The composer alone. A running turn would otherwise hide an empty input box. */
export function classifyComposer(cli: string | ScreenData, lines: string[], options?: ScreenOptions | ReadClock): Screen {
  const data = typeof cli === 'string' ? DATA[cli] : cli;
  if (!data) return { kind: 'unknown' };
  return composeLines(data, linesFor(data, lines), options);
}

/** What the CLI's own input box holds under a provider error or a usage wall drawn above it:
 *  `idle` (empty, or its own placeholder), `unsent`, or `unknown` where no box can be read. Every
 *  other reading of the composer refuses under such a row, so that nothing types from it; this one
 *  answers only whether a person's text stands in the box. */
export function boxUnderError(cli: string, text: string, options?: ScreenOptions): 'idle' | 'unsent' | 'unknown' {
  const data = DATA[cli];
  if (data === undefined || text === '') return 'unknown';
  const { provider_error: _error, rate_limit: _limit, ...rest } = data;
  const kind = composeLines(rest as ScreenData, linesFor(data, text.split('\n')), options).kind;
  return kind === 'idle' || kind === 'unsent' ? kind : 'unknown';
}

// The core's history condition through its public composer and status-row readers: a
// readable current prompt and quota left in every displayed window. A missing reading keeps
// the tail eligible for the fallback; a profile, custom rule or floor verdict is kept below.
function limitTailIsHistory(data: ScreenData, text: string, options?: ScreenOptions | ReadClock): boolean {
  const patterns = data.quota;
  if (patterns === undefined || patterns.length === 0) return false;
  const lines = linesFor(data, text.split('\n'));
  const prompt = composeLines(data, lines, options);
  if (prompt.kind !== 'idle' && prompt.kind !== 'unsent') return false;
  const rowOptions = options !== undefined && !('now' in options || 'budgetMs' in options) ? options : undefined;
  const plain = lines.map((line) => stripSgr(line).trimEnd());
  const figures = figuresOf(patterns, statusRowOf(data, plain, rowOptions));
  return figures.length > 0 && figures.every((figure) => figure.left > 0);
}

/** A limit sentence on the live tail is out of tokens when the profile's own rate-limit rule
 *  did not match and the pane would otherwise look idle or done. A wall already classified, a
 *  running turn, and a dialog stay what they were. An unknown screen a rule recognised — the
 *  shipped profile, an added custom rule, or the floor — stays unknown. Only a tail no rule
 *  recognised becomes the limit. */
export function withOutOfTokens(cli: string, text: string, screen: Screen, options?: ScreenOptions | ReadClock): Screen {
  const data = DATA[cli];
  if (!data) return screen;
  if (screen.kind === 'unknown' && (screen.provenance !== undefined || screen.matched !== undefined)) return screen;
  if (screen.kind !== 'idle' && screen.kind !== 'unknown' && screen.kind !== 'unsent' && screen.kind !== 'scroll back') return screen;
  // A draft in the box stays unsent: the model-fault reading never hides typed text.
  if ((screen.kind === 'idle' || screen.kind === 'unknown') && modelFaultTail(cli, text) && !limitTailIsHistory(data, text, options)) {
    return { kind: 'provider error', reason: 'model' };
  }
  if (screen.kind === 'idle' || screen.kind === 'unknown') {
    const wakeFailure = screen.kind === 'idle' ? repeatedApiErrorTail(cli, text, true) : null;
    if (wakeFailure === '429') {
      return { kind: 'rate limit', reset: null, reason: 'repeated HTTP 429' };
    }
    const status = repeatedApiErrorTail(cli, text);
    if (status !== null) return { kind: 'provider error', reason: 'repeated-api-error', status,
      ...(wakeFailure === status ? { wakeRefusal: true } : {}) };
  }
  if (!outOfTokensTail(cli, text)) return screen;
  if (limitTailIsHistory(data, text, options)) return screen;
  const value = outOfTokensReset(text, cli);
  return { kind: 'rate limit', reset: value === null ? null : { kind: 'at', value }, reason: 'out of tokens' };
}

export function readScreen(cli: string | ScreenData, screen: string | undefined, options?: ScreenOptions | ReadClock): Screen {
  if (screen === undefined) return { kind: 'unknown' };
  const lines = screen.split('\n');
  const read = classify(cli, lines, options);
  if (read.kind === 'rate limit' && read.reason === 'vendor limit' && read.line === undefined) {
    const matched = lines
      .map((row) => stripSgr(row).replace(/^[│┃\s]+|[│┃\s]+$/g, '').trim())
      .find((row) => /You hit your weekly limit|You['’]re out of usage/i.test(row));
    if (matched !== undefined) return { ...read, line: matched };
  }
  const resolved = typeof cli === 'string' ? withOutOfTokens(cli, screen, read, options) : read;
  const data = typeof cli === 'string' ? DATA[cli] : cli;
  if (
    data?.deadConnection !== undefined
    && (resolved.kind === 'idle' || (resolved.kind === 'unknown' && resolved.provenance === undefined && resolved.matched === undefined))
  ) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const plain = stripSgr(lines[i]!).trim();
      if (plain === '') continue;
      if (data.deadConnection.patterns.some((re) => re.test(plain))) {
        return { kind: 'dead connection', line: plain, action: data.deadConnection.action };
      }
    }
  }
  if (cli === 'claude-code' && resolved.kind === 'working') {
    const last = lines.map((row) => stripSgr(row).trim()).filter(Boolean).at(-1);
    if (last !== undefined && CLAUDE_TASK_PANEL_FOOTER.test(last)) return { kind: 'working', background: true };
  }
  // The 1.5.30 captures show idle recurring tasks. A task count labels proven foreground work;
  // it never promotes an idle prompt, a draft or an unreadable screen to a running turn.
  if (cli === 'antigravity' && resolved.kind === 'working'
    && hasBackgroundWork(cli, screen)) return { kind: 'working', background: true };
  if (resolved.kind === 'idle' && data?.backgroundTasks !== undefined) {
    // The total includes recurring jobs. Require visible one-shot rows below the proven empty
    // prompt: a footer alone, transcript mentions and cron/timer rows must not hide a stall.
    const rows = windowOf(lines.map(stripSgr)).filter(row => row.trim() !== '');
    const tasks = data.backgroundTasks;
    const total = Number(tasks.footer.exec(rows.at(-1) ?? '')?.[1]);
    if (Number.isSafeInteger(total) && total > 0) {
      const input = rows.findLastIndex(row => data.composer.prompt.test(row));
      const commands = input < 0 ? [] : rows.slice(input + 1, -1)
        .map(row => tasks.running.exec(row)?.[1]).filter((command): command is string => command !== undefined);
      const count = commands.filter(command => !tasks.recurring.some(pattern => pattern.test(command))).length;
      if (count > 0 && commands.length <= total) return { ...resolved, backgroundTasks: count };
    }
  }
  return resolved;
}

/** The reading a stop acts on. A CLI that is only signed out still has its own prompt under the
 *  notice, and that prompt takes its exit command: for closing a seat it reads as the box it is,
 *  so a signed-out seat can still be stopped, restarted or swapped away. Everything that would
 *  give the seat work keeps the `login` reading. */
export function stopReading(screen: Screen): Screen {
  return screen.kind === 'login' && screen.composer !== undefined ? { kind: screen.composer } : screen;
}

/** The question text a dialog screen carries, as the profile places it — frame, marker and
 *  padding stripped, rows joined by one space — or null when the screen is not one of the three
 *  answerable kinds or nothing of the text survives the strips. The reading is made fresh from
 *  the screen passed in: it costs one classify, and it never quotes a row the caller did not
 *  see. */
export function questionText(cli: string | ScreenData, screen: string | undefined): string | null {
  return questionTextReading(cli, screen)?.text ?? null;
}

/** The same reading with the block's completeness: a profile that names the row ending a
 *  dialog's block reads to it, and a block still going when the supported rows run out reads
 *  `complete: false` — the text is then a cut, and an answer layer refuses it rather than acting
 *  on part of the question. */
export function questionTextReading(cli: string | ScreenData, screen: string | undefined): QuestionReading | null {
  const data = typeof cli === 'string' ? DATA[cli] : cli;
  if (data === undefined || screen === undefined) return null;
  const lines = linesFor(data, screen.split('\n'));
  const kind = classifyLines(data, lines).kind;
  if (kind !== 'question' && kind !== 'plan approval' && kind !== 'confirmation') return null;
  return questionTextOf(data, lines, kind);
}

/** The folded form of a paste the pane's composer shows, or null. The shape only; the caller
 *  verifies it holds the text it typed before trusting it. */
export function readFold(cli: string | ScreenData, screen: string | undefined): Fold | null {
  const data = typeof cli === 'string' ? DATA[cli] : cli;
  if (data === undefined || screen === undefined) return null;
  return foldOf(data, windowOf(screen.split('\n')));
}

/** Whether the pane shows a fold marker at all, whatever count it names. The case `readFold`
 *  cannot report — a marker claiming zero hidden rows — must still keep an Enter from taking the
 *  box for an ordinary unsent one. */
export function readFoldMark(cli: string, screen: string | undefined): boolean {
  const data = DATA[cli];
  if (data === undefined || screen === undefined) return false;
  return foldMarked(data, windowOf(screen.split('\n')));
}

/** The input box the composer draws for its current text, or null when it does not read `unsent`.
 *  The box's rows are the rows the pane drew for the text; the caller compares them to the text
 *  it typed before any Enter. */
/** The profile's `equals` placeholders, other than the empty row. An extra box row is one of
 *  these only when its text is that whole row. A prefix is not, and the empty equals is the
 *  input row itself, not a row drawn under typed text. */
export function listedPlaceholderEquals(cli: string): readonly string[] {
  const placeholders = DATA[cli]?.composer?.placeholders ?? [];
  const listed: string[] = [];
  for (const entry of placeholders) {
    if ('equals' in entry && entry.equals !== '') listed.push(entry.equals);
  }
  return listed;
}

export function readBox(cli: string, screen: string | undefined, options?: ScreenOptions): Box | null {
  const data = DATA[cli];
  if (data === undefined || screen === undefined) return null;
  return composerBox(data, windowOf(screen.split('\n')), options);
}

/** Reads the composer box under a profile-declared `dead connection` screen, where the CLI may
 *  replace its normal status row with a short quit hint (for example Codex's `^c quit`) while
 *  keeping the composer prompt row editable above it. Only runs when the screen itself classifies
 *  as `dead connection`; every other screen returns `{ kind: 'unknown' }`. */
export function boxUnderDeadConnection(
  cli: string,
  text: string | undefined,
  options?: ScreenOptions,
): { kind: 'idle' } | { kind: 'unsent'; text: string } | { kind: 'uncapturable'; why: string } | { kind: 'unknown' } {
  const data = DATA[cli];
  if (data === undefined || text === undefined || text === '') return { kind: 'unknown' };
  if (readScreen(cli, text, options).kind !== 'dead connection') return { kind: 'unknown' };
  if (foldMarked(data, windowOf(text.split('\n')))) return { kind: 'uncapturable', why: 'behind its fold marker' };
  const normal = composeLines(data, linesFor(data, text.split('\n')), options);
  if (normal.kind === 'idle') return { kind: 'idle' };
  if (normal.kind === 'unsent') {
    const box = composerBox(data, windowOf(text.split('\n')), options);
    if (box === null) return { kind: 'uncapturable', why: 'but its rows could not be read' };
    if (box.rows.length > 0) return { kind: 'uncapturable', why: 'over more than one drawn row, where a soft wrap cannot be told from a newline' };
    const first = stripSgr(box.first);
    if (/\[Pasted text #\d+ \+(\d+) lines?\]/.test(first)) return { kind: 'uncapturable', why: 'behind a paste chip' };
    const stripped = first.replace(data.composer.prompt, '').trim();
    if (stripped === '') return { kind: 'uncapturable', why: 'but its rows could not be read' };
    return { kind: 'unsent', text: stripped };
  }
  const deadPatterns = data.deadConnection?.patterns;
  const deadFooter = data.deadConnection?.footer;
  if (!deadPatterns || deadPatterns.length === 0 || deadFooter === undefined) return { kind: 'unknown' };
  const rawLines = text.split('\n');
  const plainLines = rawLines.map((line) => stripSgr(line).trimEnd());
  let deadIdx = -1;
  for (let i = plainLines.length - 1; i >= 0; i -= 1) {
    const trimmed = plainLines[i]!.trim();
    if (trimmed !== '' && deadPatterns.some((re) => re.test(trimmed))) {
      deadIdx = i;
      break;
    }
  }
  if (deadIdx === -1) return { kind: 'unknown' };
  let footerIdx = plainLines.length - 1;
  while (footerIdx > deadIdx && plainLines[footerIdx]!.trim() === '') footerIdx -= 1;
  if (footerIdx <= deadIdx) return { kind: 'unknown' };
  if (!deadFooter.test(plainLines[footerIdx]!)) return { kind: 'unknown' };
  let promptIdx = -1;
  for (let i = footerIdx - 1; i > deadIdx; i -= 1) {
    if (data.composer.prompt.test(plainLines[i]!)) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx === -1) return { kind: 'unknown' };
  const extraRows: string[] = [];
  for (let i = promptIdx + 1; i < footerIdx; i += 1) {
    const line = plainLines[i]!;
    if (line.trim() !== '') extraRows.push(line);
  }
  if (extraRows.length > 0) {
    return { kind: 'uncapturable', why: 'over more than one drawn row, where a soft wrap cannot be told from a newline' };
  }
  const promptLine = plainLines[promptIdx]!;
  if (/\[Pasted text #\d+ \+(\d+) lines?\]/.test(promptLine)) {
    return { kind: 'uncapturable', why: 'behind a paste chip' };
  }
  const typed = promptLine.replace(data.composer.prompt, '').trim();
  if (typed === '') return { kind: 'idle' };
  if (placeholder(typed, data.composer, promptLine, rawLines[promptIdx])) return { kind: 'idle' };
  return { kind: 'unsent', text: typed };
}

/** The one line a quota figure may come from: the composer's own status row, in the pane's last
 * 20 lines, read plain — a figure is never styled. Null for a CLI with no status line, and for
 * a window that shows no status row — a dialog, a question, a trust screen, a shell or an
 * unknown one reads no figures. */
export function statusRow(cli: string | ScreenData, screen: string | undefined, options?: ScreenOptions): string | null {
  const data = typeof cli === 'string' ? DATA[cli] : cli;
  if (data === undefined || screen === undefined) return null;
  return statusRowOf(data, windowOf(stripSgr(screen).split('\n')), options);
}

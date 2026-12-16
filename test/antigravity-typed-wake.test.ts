// The antigravity typed wake, read on the captured 1.4.12 frames in
// test/fixtures/antigravity/1.4.12/: the empty idle box, the same box under a compacted
// transcript, the braille spinner row of a running turn, and the `/exit` completion frame whose
// box holds `/exit`. The gate is the profile's own screens: nothing is typed unless two reads
// showed the empty idle prompt. A box that already holds exactly the line is not prompted and nothing is typed. The completion frame is a box holding other text, so it refuses.
// The scenes below script the pane; no CLI runs and no key leaves the process.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { boxHoldsText } from '../src/launch/deliver.ts';
import { listUnread } from '../src/mcp/inbox.ts';
import { profileFor } from '../src/profiles/index.ts';
import { readHistory } from '../src/send/history.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { hasBackgroundWork, readBox, readScreen, screenData, screenWord, type Screen } from '../src/watch/screen.ts';
import { sanitisedScreenTail } from '../src/watch/pass.ts';
import { seatReadingOf } from '../src/watch/seat-notice.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import { fake, filed, owner, world } from './send-native-fixtures.ts';
import { recordBody } from './helpers.ts';
import { withoutSendId } from './helpers/output.ts';

const FIXTURES = join(import.meta.dir, 'fixtures', 'antigravity', '1.4.12');
const FIXTURES_142 = join(import.meta.dir, 'fixtures', 'antigravity', '1.4.2');
const FIXTURES_1216 = join(import.meta.dir, 'fixtures', 'antigravity', '1.2.16');
const IDLE = readFileSync(join(FIXTURES, 'idle.txt'), 'utf8');
const BACKGROUND_TASKS_IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'antigravity', 'background-tasks-idle.txt'), 'utf8');
const IDLE_COMPACTED = readFileSync(join(FIXTURES, 'idle-compacted.txt'), 'utf8');
const WORKING = readFileSync(join(FIXTURES, 'working-synthetic.txt'), 'utf8');
const EXIT_UNSENT = readFileSync(join(FIXTURES, 'exit-completion-unsent.txt'), 'utf8');
const FEEDBACK_SURVEY = readFileSync(join(FIXTURES, 'feedback-survey.txt'), 'utf8');
const SURVEY_PROMPT = "  How's the CLI experience so far? Help us improve:";
const SURVEY_CHOICES = '  [1] Good  [2] Fine  [3] Bad  [0] Skip';
const BARE_FEEDBACK_SURVEY = [
  '● Explored 1 file (implementer.md)',
  '  ready',
  '',
  SURVEY_PROMPT,
  SURVEY_CHOICES,
].join('\n');
const PERMISSION_DIALOG = readFileSync(join(FIXTURES_142, 'permission.txt'), 'utf8');
const QUESTION_DIALOG = readFileSync(join(FIXTURES_142, 'question.txt'), 'utf8');
const TRUST_DIALOG = readFileSync(join(FIXTURES_142, 'trust.txt'), 'utf8');
const CONFIRMATION_DIALOG = readFileSync(join(FIXTURES_1216, 'question-unsent-54.txt'), 'utf8');

const LINE = 'Read /t/mail/abc and do that.';
const FAST = { settleMs: 1, enterSettleMs: 1, pollMs: 1, verifyMs: 1 };

/** The captured idle frame with `text` drawn in its empty input row: the `>` row between the
 *  box's two rules, never the transcript's own prompt line above them. The function form keeps
 *  `text`'s own characters literal, and puts the captured rule row back unchanged. */
function holding(text: string): string {
  return IDLE.replace(/\n>\n(─+)\n/, (_match, rule: string) => `\n> ${text}\n${rule}\n`);
}

/** The same frame with one extra row under the typed line, inside the box, before the closing rule. */
function holdingUnder(text: string, under: string): string {
  return IDLE.replace(/\n>\n(─+)\n/, (_match, rule: string) => `\n> ${text}\n  ${under}\n${rule}\n`);
}

const TASKS_HINT = '/tasks shows your open tasks';

/** The captured working frame with `text` still in the composer. The spinner row keeps the
 *  screen working; the composer read is unsent while the line sits there. */
function workingHolding(text: string): string {
  return WORKING.replace(/\n>\n(─+)\n/, (_match, rule: string) => `\n> ${text}\n${rule}\n`);
}

/** A pane scripted by how many reads and Enters it has seen, and by the lines typed into it.
 *  The trigger a send composes is not known until the send runs, so a scene that wants the box
 *  to read back the line draws the text the wake itself typed. `wait` costs nothing. */
function wakeFake(
  screen: (read: number, enters: number, typed: readonly string[], keys: readonly string[]) => string | null,
  options: { typeOk?: boolean; enterOk?: boolean; keyOk?: boolean; key?: boolean; promptOk?: boolean } = {},
): { host: TypedWakeHost; typed: string[]; prompts: string[]; keys: string[]; enters: number; reads: number } {
  const typed: string[] = [];
  const prompts: string[] = [];
  const keys: string[] = [];
  const state = { enters: 0, prompts: 0, reads: 0 };
  const host: TypedWakeHost = {
    read: () => screen(state.reads++, state.enters + state.prompts, prompts.length > 0 ? prompts : typed, keys),
    type: (_pane: string, text: string) => {
      typed.push(text);
      return options.typeOk ?? true;
    },
    enter: () => {
      state.enters += 1;
      return options.enterOk ?? true;
    },
    prompt: (_pane: string, text: string) => {
      prompts.push(text);
      state.prompts += 1;
      return options.promptOk ?? true;
    },
    wait: async () => {},
  };
  if (options.key !== false) {
    host.key = (_pane: string, key: string) => {
      keys.push(key);
      return options.keyOk ?? true;
    };
  }
  return {
    host,
    typed,
    prompts,
    keys,
    get enters() {
      return state.enters;
    },
    get reads() {
      return state.reads;
    },
  };
}

describe('the 1.4.12 frames the wake reads back', () => {
  test('the profile declares the wake, and the captured frames read as the gate needs', () => {
    expect(profileFor('antigravity')?.typedWake).toBe('screen');
    expect(readScreen('antigravity', IDLE).kind).toBe('idle');
    // A compacted transcript under the same box is still the empty idle prompt.
    expect(readScreen('antigravity', IDLE_COMPACTED).kind).toBe('idle');
    // A running turn: the braille spinner row is the acknowledgement.
    expect(readScreen('antigravity', WORKING).kind).toBe('working');
    // The `/exit` completion frame is a box holding text, never the empty prompt: its completion
    // row sits below the box's closing rule and the box itself holds `/exit`.
    expect(readScreen('antigravity', EXIT_UNSENT).kind).toBe('unsent');
    expect(readBox('antigravity', EXIT_UNSENT)).toMatchObject({ first: '/exit', rows: [] });
    expect(boxHoldsText('antigravity', LINE, EXIT_UNSENT)).toBe(false);
    // The trigger drawn into the captured idle box reads back as exactly that line.
    expect(readScreen('antigravity', holding(LINE)).kind).toBe('unsent');
    expect(boxHoldsText('antigravity', LINE, holding(LINE))).toBe(true);
    // The post-turn feedback survey at the bottom of the pane reads as a known dialog whose
    // single answer is '0' (Skip).
    expect((screenData('antigravity') as { feedbackSurvey?: { skipKey?: string } } | null)?.feedbackSurvey?.skipKey).toBe('0');
    expect(readScreen('antigravity', FEEDBACK_SURVEY).kind as string).toBe('feedback survey');
    expect(readScreen('antigravity', BARE_FEEDBACK_SURVEY).kind as string).toBe('feedback survey');
    expect(readScreen('antigravity', `${BARE_FEEDBACK_SURVEY}\n\n\n`).kind as string).toBe('feedback survey');
    expect(screenWord(readScreen('antigravity', FEEDBACK_SURVEY))).toBe('blocked');
  });

  test('only the exact two survey rows at the bottom of the pane match; transcript quotes and partial or altered rows never match', () => {
    expect(readScreen('antigravity', FEEDBACK_SURVEY).kind as string).toBe('feedback survey');
    expect(readScreen('antigravity', BARE_FEEDBACK_SURVEY).kind as string).toBe('feedback survey');
    // Quoted in the transcript above an idle or unsent composer box.
    const quotedAboveIdle = IDLE.replace('  ready\n', `  ready\n${SURVEY_PROMPT}\n${SURVEY_CHOICES}\n`);
    expect(readScreen('antigravity', quotedAboveIdle).kind).toBe('idle');
    const quotedAboveUnsent = holding(LINE).replace('  ready\n', `  ready\n${SURVEY_PROMPT}\n${SURVEY_CHOICES}\n`);
    expect(readScreen('antigravity', quotedAboveUnsent).kind).toBe('unsent');

    // Followed by any other non-blank transcript row at the bottom of the pane.
    expect(readScreen('antigravity', `${BARE_FEEDBACK_SURVEY}\n  Done.`).kind).toBe('unknown');
    expect(readScreen('antigravity', `${FEEDBACK_SURVEY.trimEnd()}\n  Done.`).kind).toBe('unknown');

    // Separated by a blank row, reversed, single-line, or altered options/wording.
    expect(readScreen('antigravity', `● Done.\n${SURVEY_PROMPT}\n\n${SURVEY_CHOICES}`).kind).toBe('unknown');
    expect(readScreen('antigravity', `● Done.\n${SURVEY_CHOICES}\n${SURVEY_PROMPT}`).kind).toBe('unknown');
    expect(readScreen('antigravity', `● Done.\n${SURVEY_PROMPT}`).kind).toBe('unknown');
    expect(readScreen('antigravity', `● Done.\n${SURVEY_CHOICES}`).kind).toBe('unknown');
    expect(readScreen('antigravity', `● Done.\n${SURVEY_PROMPT.trim()} ${SURVEY_CHOICES.trim()}`).kind).toBe('unknown');
    expect(readScreen('antigravity', `● Done.\n${SURVEY_PROMPT}\n  [1] Good  [2] Fine  [3] Bad`).kind).toBe('unknown');
    expect(readScreen('antigravity', `● Done.\n  How's the CLI experience so far?\n${SURVEY_CHOICES}`).kind).toBe('unknown');

    // Caution stages (working, permission, question, trust, confirmation) keep their own reading.
    expect(readScreen('antigravity', `${WORKING}\n${SURVEY_PROMPT}\n${SURVEY_CHOICES}`).kind).toBe('working');
    expect(readScreen('antigravity', `${PERMISSION_DIALOG}\n${SURVEY_PROMPT}\n${SURVEY_CHOICES}`).kind).toBe('permission');
    expect(readScreen('antigravity', `${QUESTION_DIALOG}\n${SURVEY_PROMPT}\n${SURVEY_CHOICES}`).kind).toBe('question');
    expect(readScreen('antigravity', `${TRUST_DIALOG}\n${SURVEY_PROMPT}\n${SURVEY_CHOICES}`).kind).toBe('trust');
    expect(readScreen('antigravity', `${CONFIRMATION_DIALOG}\n${SURVEY_PROMPT}\n${SURVEY_CHOICES}`).kind).toBe('confirmation');
  });
});

describe('the antigravity typed wake: the profile’s own screens gate the keys', () => {
  test('a recurring task panel leaves the empty shortcuts prompt idle and wakeable', async () => {
    expect(readScreen('antigravity', BACKGROUND_TASKS_IDLE).kind).toBe('idle');
    const oneTask = BACKGROUND_TASKS_IDLE.replace('  ● [13:35:46] project report running\n', '').replace('2 task(s)', '1 task(s)');
    expect(readScreen('antigravity', oneTask).kind).toBe('idle');
    const active = BACKGROUND_TASKS_IDLE.replace('? for shortcuts', 'esc to cancel');
    expect(readScreen('antigravity', active).kind).toBe('working');
    const pane = wakeFake((_read, enters) => (enters > 0 ? active : BACKGROUND_TASKS_IDLE));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toMatchObject({ delivered: true, typed: true, tries: 1 });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.keys).toEqual([]);
  });

  test('a draft with the 2 task(s) shortcuts footer is unsent and receives no wake keys', async () => {
    const draft = BACKGROUND_TASKS_IDLE.replace(/^>$/m, '> a draft');
    expect(readBox('antigravity', draft)).toMatchObject({ first: 'a draft', rows: [] });
    expect(readBox('antigravity', draft.replace('? for shortcuts', 'esc to cancel'))).toMatchObject({ first: 'a draft', rows: [] });
    expect(readScreen('antigravity', draft, { working: 'cluster' }).kind).toBe('unsent');
    const pane = wakeFake(() => draft);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toMatchObject({ delivered: false, typed: false, tries: 0 });
    expect([...pane.prompts, ...pane.typed, ...pane.keys]).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a completed task row above a running row leaves the composer unknown', async () => {
    const mixed = BACKGROUND_TASKS_IDLE.replace('project check running', 'project check completed');
    expect(readScreen('antigravity', mixed, { working: 'cluster' }).kind).toBe('unknown');
    expect(readBox('antigravity', mixed)).toBeNull();
    const pane = wakeFake(() => mixed);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', { ...FAST, rereadMs: 1 });
    expect(out).toMatchObject({ delivered: false, typed: false, tries: 0 });
    expect([...pane.prompts, ...pane.typed, ...pane.keys]).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a foreground turn or an unproven task panel blocks the wake', async () => {
    const active = BACKGROUND_TASKS_IDLE.replace('? for shortcuts', 'esc to cancel');
    const unproven = BACKGROUND_TASKS_IDLE.replace('project check running', 'unrelated transcript row');
    expect(readScreen('antigravity', unproven).kind).toBe('unknown');
    for (const screen of [active, unproven]) {
      const pane = wakeFake(() => screen);
      const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', { ...FAST, rereadMs: 1 });
      expect(out).toMatchObject({ delivered: false, typed: false, tries: 0 });
      expect([...pane.prompts, ...pane.typed, ...pane.keys]).toEqual([]);
      expect(pane.enters).toBe(0);
    }
  });

  test('two idle reads, one line, one Enter on the captured frames: the spinner row is the delivery', async () => {
    const pane = wakeFake((read, enters, typed) => (enters > 0 ? WORKING : read < 2 ? IDLE : holding(typed[typed.length - 1] ?? '')));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({ delivered: true, typed: true, tries: 1, reason: 'the working screen showed after the agent prompt', submittedAt: expect.any(Number), workingAt: expect.any(Number) });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a working screen that still holds the line is not delivered until the box empties', async () => {
    const held = workingHolding(LINE);
    expect(readScreen('antigravity', held).kind).toBe('working');
    expect(boxHoldsText('antigravity', LINE, held)).toBe(true);
    let post = 0;
    const pane = wakeFake((read, enters) => {
      if (read < 2) return IDLE;
      if (enters === 0) return holding(LINE);
      post += 1;
      return post < 3 ? held : WORKING;
    });
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', { ...FAST, verifyMs: 3 });
    expect(post).toBe(3);
    expect(out).toEqual({ delivered: true, typed: true, tries: 1, reason: 'the working screen showed after the agent prompt', submittedAt: expect.any(Number), workingAt: expect.any(Number) });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a working screen that keeps the line through the bound is not delivered', async () => {
    const pane = wakeFake((read, enters) => (enters > 0 ? workingHolding(LINE) : read < 2 ? IDLE : holding(LINE)));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({
      delivered: false,
      typed: true,
      tries: 1,
      reason: 'the working screen showed with the line still in the box after the agent prompt; the line was not submitted',
    });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a drawn line that one Enter leaves unsent is submitted again, and the line is not retyped', async () => {
    const drawn = holding(LINE);
    let settleReads = 0;
    const pane = wakeFake((read, enters) => {
      if (read < 2) return IDLE;
      if (enters === 0) {
        settleReads += 1;
        return settleReads === 1 ? holding('Read') : drawn;
      }
      return enters === 1 ? drawn : WORKING;
    });
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(settleReads).toBe(0);
    expect(readScreen('antigravity', drawn).kind).toBe('unsent');
    expect(boxHoldsText('antigravity', LINE, drawn)).toBe(true);
    expect(out).toEqual({
      delivered: true,
      typed: true,
      tries: 2,
      reason: 'the working screen showed after the agent prompt and 1 retry Enter',
      submittedAt: expect.any(Number),
      workingAt: expect.any(Number),
    });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(1);
  });

  test('the compacted-transcript idle frame still types: a long transcript is not a refusal', async () => {
    const pane = wakeFake((read, enters, typed) => (enters > 0 ? WORKING : read < 2 ? IDLE_COMPACTED : holding(typed[typed.length - 1] ?? '')));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out.delivered).toBe(true);
    expect(out.tries).toBe(1);
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a working pane is never typed into', async () => {
    const pane = wakeFake(() => WORKING);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({ delivered: false, typed: false, tries: 0, deferred: true, reason: 'the screen stayed working until the bound; nothing was typed' });
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('an idle box under the shortcuts line is prompted once; a turn footer is not', async () => {
    const shortcuts = IDLE.replace(/\? for shortcuts[\s\S]*$/, 'Press ? to see keyboard shortcuts.\n');
    expect(readScreen('antigravity', shortcuts).kind).toBe('idle');
    const idlePane = wakeFake(() => shortcuts);
    const woken = await deliverTypedWake(idlePane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(woken.delivered).toBe(false);
    expect(woken.reason).toBe('no working screen showed after the agent prompt');
    expect(idlePane.prompts).toEqual([LINE]);
    expect(idlePane.typed).toEqual([]);
    expect(idlePane.enters).toBe(0);
    const interrupt = IDLE.replace(/\? for shortcuts[\s\S]*$/, 'Press esc to interrupt generation.\n');
    expect(readScreen('antigravity', interrupt).kind).toBe('working');
    const livePane = wakeFake(() => interrupt);
    const refused = await deliverTypedWake(livePane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(refused).toEqual({ delivered: false, typed: false, tries: 0, deferred: true, reason: 'the screen stayed working until the bound; nothing was typed' });
    expect(livePane.prompts).toEqual([]);
    expect(livePane.typed).toEqual([]);
    expect(livePane.enters).toBe(0);
    expect(readScreen('antigravity', WORKING).kind).toBe('working');
  });

  test('the exit-completion frame refuses before a key: its box holds /exit', async () => {
    const pane = wakeFake(() => EXIT_UNSENT);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the box held a draft; it was kept in a file and no Enter was pressed' });
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a second read that shows the exit-completion frame stops the wake before any key', async () => {
    const pane = wakeFake((read) => (read === 0 ? IDLE : EXIT_UNSENT));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the second read showed unsent, not an empty idle prompt; nothing was typed' });
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a box that already holds the line is not prompted and nothing is typed', async () => {
    const held = holding(LINE);
    expect(readScreen('antigravity', held).kind).toBe('unsent');
    expect(boxHoldsText('antigravity', LINE, held)).toBe(true);
    const pane = wakeFake(() => held);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({
      delivered: false,
      typed: false,
      tries: 0,
      reason: 'the box already held the line; the agent prompt was not sent and nothing was typed',
    });
    expect(pane.prompts).toEqual([]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
    expect(pane.keys).toEqual([]);
  });

  test('the typed line plus the exact tasks hint row is submitted', async () => {
    const drawn = holdingUnder(LINE, TASKS_HINT);
    expect(readScreen('antigravity', drawn).kind).toBe('unsent');
    expect(boxHoldsText('antigravity', LINE, drawn)).toBe(true);
    const pane = wakeFake((read, enters) => (read < 2 ? IDLE : enters > 0 ? WORKING : drawn));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({ delivered: true, typed: true, tries: 1, reason: 'the working screen showed after the agent prompt', submittedAt: expect.any(Number), workingAt: expect.any(Number) });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('the typed line plus a row that only starts like the tasks hint gets no Enter', async () => {
    const drawn = holdingUnder(LINE, `${TASKS_HINT} now`);
    expect(boxHoldsText('antigravity', LINE, drawn)).toBe(false);
    const pane = wakeFake((read) => (read < 2 ? IDLE : drawn));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a sitting line plus the exact tasks hint row is not prompted and nothing is typed', async () => {
    const drawn = holdingUnder(LINE, TASKS_HINT);
    expect(readScreen('antigravity', drawn).kind).toBe('unsent');
    expect(boxHoldsText('antigravity', LINE, drawn)).toBe(true);
    const pane = wakeFake(() => drawn);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({
      delivered: false,
      typed: false,
      tries: 0,
      reason: 'the box already held the line; the agent prompt was not sent and nothing was typed',
    });
    expect(pane.prompts).toEqual([]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
    expect(pane.keys).toEqual([]);
  });

  test('a sitting line whose second read is other text gets no Enter', async () => {
    const held = holding(LINE);
    const pane = wakeFake((read) => (read === 0 ? held : EXIT_UNSENT));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out.delivered).toBe(false);
    expect(out.tries).toBe(0);
    expect(out.typed).toBe(false);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('an exit-completion frame drawn after the line was typed gets no Enter', async () => {
    const pane = wakeFake((read) => (read < 2 ? IDLE : EXIT_UNSENT));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(out).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a box with only spaces or altered internal spacing after typing gets no Enter', async () => {
    const spacesOnly = wakeFake((read) => (read < 2 ? IDLE : holding('    ')));
    const outSpaces = await deliverTypedWake(spacesOnly.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(boxHoldsText('antigravity', LINE, holding('    '))).toBe(false);
    expect(outSpaces).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt', submittedAt: expect.any(Number) });
    expect(spacesOnly.prompts).toEqual([LINE]);
    expect(spacesOnly.typed).toEqual([]);
    expect(spacesOnly.enters).toBe(0);

    const doubledSpace = LINE.replace(' ', '  ');
    const internalSpaces = wakeFake((read) => (read < 2 ? IDLE : holding(doubledSpace)));
    const outInternal = await deliverTypedWake(internalSpaces.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(readScreen('antigravity', holding(doubledSpace)).kind).toBe('unsent');
    expect(boxHoldsText('antigravity', LINE, holding(doubledSpace))).toBe(false);
    expect(outInternal).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
    expect(internalSpaces.prompts).toEqual([LINE]);
    expect(internalSpaces.typed).toEqual([]);
    expect(internalSpaces.enters).toBe(0);
  });

  test('a box with partial text refuses before any key and gets no Enter if drawn after typing', async () => {
    const prefix = LINE.slice(0, 12);
    const suffix = LINE.slice(5);
    expect(readScreen('antigravity', holding(prefix)).kind).toBe('unsent');
    expect(boxHoldsText('antigravity', LINE, holding(prefix))).toBe(false);
    expect(boxHoldsText('antigravity', LINE, holding(suffix))).toBe(false);

    const beforeKey = wakeFake(() => holding(prefix));
    const outBefore = await deliverTypedWake(beforeKey.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(outBefore).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the box held a draft; it was kept in a file and no Enter was pressed' });
    expect(beforeKey.typed).toEqual([]);
    expect(beforeKey.enters).toBe(0);

    const afterPrefix = wakeFake((read) => (read < 2 ? IDLE : holding(prefix)));
    const outPrefix = await deliverTypedWake(afterPrefix.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(outPrefix).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
    expect(afterPrefix.prompts).toEqual([LINE]);
    expect(afterPrefix.typed).toEqual([]);
    expect(afterPrefix.enters).toBe(0);

    const afterSuffix = wakeFake((read) => (read < 2 ? IDLE : holding(suffix)));
    const outSuffix = await deliverTypedWake(afterSuffix.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(outSuffix).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
    expect(afterSuffix.prompts).toEqual([LINE]);
    expect(afterSuffix.typed).toEqual([]);
    expect(afterSuffix.enters).toBe(0);
  });

  test('captured dialog frames (permission, question, trust, confirmation) refuse before any key and before Enter', async () => {
    const dialogs: ReadonlyArray<readonly [kind: Screen['kind'], frame: string]> = [
      ['permission', PERMISSION_DIALOG],
      ['question', QUESTION_DIALOG],
      ['trust', TRUST_DIALOG],
      ['confirmation', CONFIRMATION_DIALOG],
    ];
    for (const [kind, frame] of dialogs) {
      expect(readScreen('antigravity', frame).kind).toBe(kind);
      expect(boxHoldsText('antigravity', LINE, frame)).toBe(false);

      const firstRead = wakeFake(() => frame);
      const outFirst = await deliverTypedWake(firstRead.host, 'pane-1', LINE, 'antigravity', FAST);
      expect(outFirst).toEqual({ delivered: false, typed: false, tries: 0, reason: `the first read showed ${kind}, not an empty idle prompt; nothing was typed` });
      expect(firstRead.typed).toEqual([]);
      expect(firstRead.enters).toBe(0);

      const secondRead = wakeFake((read) => (read === 0 ? IDLE : frame));
      const outSecond = await deliverTypedWake(secondRead.host, 'pane-1', LINE, 'antigravity', FAST);
      expect(outSecond).toEqual({ delivered: false, typed: false, tries: 0, reason: `the second read showed ${kind}, not an empty idle prompt; nothing was typed` });
      expect(secondRead.typed).toEqual([]);
      expect(secondRead.enters).toBe(0);

      const afterType = wakeFake((read) => (read < 2 ? IDLE : frame));
      const outAfter = await deliverTypedWake(afterType.host, 'pane-1', LINE, 'antigravity', FAST);
      expect(outAfter).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
      expect(afterType.keys).toEqual([]);
      expect(afterType.prompts).toEqual([LINE]);
      expect(afterType.typed).toEqual([]);
      expect(afterType.enters).toBe(0);
    }
  });

  test('the feedback survey is answered once with 0 (Skip), then two idle reads and guarded Enter deliver', async () => {
    for (const survey of [FEEDBACK_SURVEY, BARE_FEEDBACK_SURVEY]) {
      const screens = [survey, IDLE, IDLE, WORKING];
      const pane = wakeFake((read) => screens[Math.min(read, screens.length - 1)] ?? null);
      const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
      expect(out).toEqual({ delivered: true, typed: true, tries: 1, reason: 'the working screen showed after the agent prompt', submittedAt: expect.any(Number), workingAt: expect.any(Number) });
      expect(pane.keys).toEqual(['0']);
      expect(pane.prompts).toEqual([LINE]);
      expect(pane.typed).toEqual([]);
      expect(pane.enters).toBe(0);
    }
  });

  test('the feedback survey is never answered a second time if 0 does not reveal an empty idle prompt', async () => {
    // Still showing the feedback survey after '0'.
    const staysSurvey = wakeFake(() => FEEDBACK_SURVEY);
    const outStays = await deliverTypedWake(staysSurvey.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(outStays).toEqual({
      delivered: false,
      typed: true,
      tries: 0,
      reason: 'the screen read feedback survey after the skip key, not an empty idle prompt; no wake line was typed',
    });
    expect(staysSurvey.keys).toEqual(['0']);
    expect(staysSurvey.typed).toEqual([]);
    expect(staysSurvey.enters).toBe(0);

    // Reveals an unsent draft after '0'.
    const revealsDraft = wakeFake((read) => (read === 0 ? FEEDBACK_SURVEY : holding('an owner draft')));
    const outDraft = await deliverTypedWake(revealsDraft.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(outDraft).toEqual({
      delivered: false,
      typed: true,
      tries: 0,
      reason: 'the screen read unsent after the skip key, not an empty idle prompt; no wake line was typed',
    });
    expect(revealsDraft.keys).toEqual(['0']);
    expect(revealsDraft.typed).toEqual([]);
    expect(revealsDraft.enters).toBe(0);

    // Second idle read after '0' is not idle.
    const secondNotIdle = wakeFake((read) => (read === 0 ? FEEDBACK_SURVEY : read === 1 ? IDLE : FEEDBACK_SURVEY));
    const outSecond = await deliverTypedWake(secondNotIdle.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(outSecond).toEqual({
      delivered: false,
      typed: true,
      tries: 0,
      reason: 'the screen read feedback survey on the second idle read, not an empty idle prompt; nothing was typed',
    });
    expect(secondNotIdle.keys).toEqual(['0']);
    expect(secondNotIdle.typed).toEqual([]);
    expect(secondNotIdle.enters).toBe(0);

    // Host without key binding or key rejected refuses without typing.
    const unbound = wakeFake(() => FEEDBACK_SURVEY, { key: false });
    const outUnbound = await deliverTypedWake(unbound.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(outUnbound).toEqual({
      delivered: false,
      typed: false,
      tries: 0,
      reason: 'the screen is at a feedback survey and no skip key is bound; nothing was typed',
    });
    expect(unbound.keys).toEqual([]);
    expect(unbound.typed).toEqual([]);
    expect(unbound.enters).toBe(0);

    const rejected = wakeFake(() => FEEDBACK_SURVEY, { keyOk: false });
    const outRejected = await deliverTypedWake(rejected.host, 'pane-1', LINE, 'antigravity', FAST);
    expect(outRejected).toEqual({
      delivered: false,
      typed: false,
      tries: 0,
      reason: 'the pane did not take the skip key; nothing was typed',
    });
    expect(rejected.keys).toEqual(['0']);
    expect(rejected.typed).toEqual([]);
    expect(rejected.enters).toBe(0);
  });
});

describe('team send: the antigravity typed wake', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
  });

  /** An antigravity seat with no declared order: the build's own default (`mcp-inbox, typed,
   *  drop`) is the walk these scenes read. */
  function agyWorld() {
    const made = world(null, [{ name: 'agy', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
    cleanups.push(made.cleanup);
    return made;
  }

  test('messaging.store none is not kept and nothing is written', async () => {
    const made = world(['socket'], [{ name: 'agy', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
    cleanups.push(made.cleanup);
    const pane = wakeFake(() => IDLE);
    const host = fake(made, {
      store: 'none',
      agents: () => [{ name: 'agy', pane: 'pane-1' }],
      processInfo: () => ({ shell: 111, foreground: [111] }),
      typedWake: () => pane.host,
    });
    const io = owner(made.root);
    expect(await runSend(['agy', 'hello'], io, host), io.err + io.out).toBe(1);
    expect(io.err + io.out).toContain('agy: not delivered: no CLI; not kept (store none)');
    expect(pane.prompts).toEqual([]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
    expect(existsSync(join(made.dir, 'send-drops', 'acme', 'agy'))).toBe(false);
  });
});

describe('antigravity Gemini 4 Neon wide and narrow/cut idle footers (cases a, b, c)', () => {
  // Profile-derived wide and narrow screens for Gemini 4 Neon:
  // (a) unframed / single-rule idle prompt with whole or pane-width-cut footer (`auto · Gemini 4 Ne…`);
  // (b) framed background-task panel whose narrow pane clips `· N task(s) · /tasks` or wraps the footer;
  // (c) framed two-rule idle prompt with whole, clipped, or wrapped `auto · Gemini 4 Ne…` footer.
  // Captured 163-column agy 1.5.31 idle frame with a compound-duration timer panel between the
  // second and third horizontal rules (neutralised from the 2026-12-16 live capture).
  const RULE_163 = '─'.repeat(163);
  const AGY_1531_TIMER_PANEL = [
    '  Synthetic turn complete. Standing by.',
    '',
    RULE_163,
    '>',
    RULE_163,
    '  ● [00:59:37] 1m 30s timer running',
    RULE_163,
    '? for shortcuts                                                                                                    auto · Gemini 4 Neon · high · 1 task(s) · /tasks',
  ].join('\n');

  const AGY_NEON_WIDE = [
    '  Synthetic check complete.',
    '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
    '? for shortcuts                                                                              auto · Gemini 4 Neon · high',
  ].join('\n');

  const AGY_NEON_NARROW_FRAMED = [
    '  Synthetic check complete.',
    '──────────────────────────────────────────────',
    '>',
    '──────────────────────────────────────────────',
    '? for shortcuts          auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_NARROW_WRAPPED = [
    '  Synthetic check complete.',
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts',
    'auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_UNFRAMED_WIDE = [
    '  Synthetic check complete.',
    '>',
    '? for shortcuts                                                                              auto · Gemini 4 Neon · high',
  ].join('\n');

  const AGY_NEON_UNFRAMED_NARROW = [
    '  Synthetic check complete.',
    '>',
    '? for shortcuts          auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_SINGLE_RULE_NARROW = [
    '  Synthetic check complete.',
    '>',
    '──────────────────────────────────────────────',
    '? for shortcuts          auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_UNFRAMED_TASKS_NARROW = [
    '>',
    '  ● [00:00:00] 1m timer running',
    '? for shortcuts          auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_PANEL_NARROW_CUT = [
    '  Inbox is clear; standing by.',
    '──────────────────────────────────────────────',
    '>',
    '──────────────────────────────────────────────',
    '  ● [00:00:00] cron (every hour) running',
    '──────────────────────────────────────────────',
    '? for shortcuts          auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_PANEL_WRAPPED = [
    '  Inbox is clear; standing by.',
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '  ● [00:00:00] cron (every hour) running',
    '────────────────────────────────────────',
    '? for shortcuts',
    'auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_WORKING_CUT = [
    '  Synthetic step in progress.',
    '──────────────────────────────────────────────',
    '>',
    '──────────────────────────────────────────────',
    'esc to cancel            auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_WORKING_UNFRAMED_CUT = [
    '>',
    'esc to cancel            auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_WORKING_WRAPPED = [
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    'esc to cancel',
    'auto · Gemini 4 Ne…',
  ].join('\n');

  const AGY_NEON_WORKING_UNFRAMED_WRAPPED = [
    '>',
    'esc to cancel',
    'auto · Gemini 4 Ne…',
  ].join('\n');

  function idleObservation(raw: string): SeatObservation {
    const screen = readScreen('antigravity', raw);
    return {
      name: 'lead',
      seat: { cli: 'antigravity', model: 'Gemini Neon', version: '4', display: 'Gemini 4 Neon' },
      rule: undefined,
      agent: undefined,
      herdr: true,
      screen,
      ...(screen.kind === 'unknown' ? { screenTail: sanitisedScreenTail(raw) } : {}),
      cli: 'antigravity',
      vendor: 'google',
      account: 'google',
      quota: [],
      identity: 'same',
      launcher: false,
      continuity: 'other',
      running: true,
      recorded: 'ready',
      quiet: true,
      working: false,
      prompt: false,
      lead: true,
      parked: false,
      stopped: false,
      attention: null,
      dialogText: null,
      model: null,
      history: { lastWorking: undefined, idleSince: undefined },
      liveness: { idle_lead_seconds: 300, idle_owner_seconds: 900, blind_after_seconds: 120 },
      queued: false,
    };
  }

  test('wide and narrow/cut Gemini 4 Neon idle screens read as idle and never fire the unknown-screen stuck notice', async () => {
    const idleFrames: ReadonlyArray<readonly [name: string, frame: string]> = [
      ['1.5.31 163-col timer panel', AGY_1531_TIMER_PANEL],
      ['wide framed', AGY_NEON_WIDE],
      ['narrow framed cut footer', AGY_NEON_NARROW_FRAMED],
      ['narrow framed wrapped footer', AGY_NEON_NARROW_WRAPPED],
      ['unframed wide', AGY_NEON_UNFRAMED_WIDE],
      ['unframed narrow cut footer', AGY_NEON_UNFRAMED_NARROW],
      ['single closing rule narrow cut footer', AGY_NEON_SINGLE_RULE_NARROW],
      ['unframed task panel narrow cut footer', AGY_NEON_UNFRAMED_TASKS_NARROW],
      ['framed task panel narrow cut footer', AGY_NEON_PANEL_NARROW_CUT],
      ['framed task panel wrapped footer', AGY_NEON_PANEL_WRAPPED],
    ];

    for (const [name, frame] of idleFrames) {
      expect(readScreen('antigravity', frame).kind, name).toBe('idle');
      const reading = seatReadingOf(idleObservation(frame), new Set());
      expect(reading, name).toEqual({ kind: 'idle' });
      const pane = wakeFake((_read, enters) => (enters > 0 ? AGY_NEON_WORKING_CUT : frame));
      const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'antigravity', FAST);
      expect(out, name).toMatchObject({ delivered: true, typed: true, tries: 1 });
      expect(pane.prompts, name).toEqual([LINE]);
    }
    // Compound timer duration (`1m 30s timer`) is recurring/timer wait, not one-shot background work.
    expect(hasBackgroundWork('antigravity', AGY_1531_TIMER_PANEL)).toBe(false);
    expect(readScreen('antigravity', AGY_1531_TIMER_PANEL)).toEqual({ kind: 'idle' });
  });

  test('drafts under narrow/cut Gemini 4 Neon frames stay unsent and working/cancel footers never read as idle', () => {
    for (const frame of [AGY_NEON_NARROW_FRAMED, AGY_NEON_UNFRAMED_NARROW, AGY_NEON_SINGLE_RULE_NARROW, AGY_NEON_PANEL_NARROW_CUT]) {
      const draft = frame.replace(/^>$/m, '> draft text');
      expect(readScreen('antigravity', draft).kind).toBe('unsent');
      expect(readBox('antigravity', draft)).toMatchObject({ first: 'draft text', rows: [] });
    }

    expect(readScreen('antigravity', AGY_NEON_WORKING_CUT).kind).toBe('working');
    expect(readScreen('antigravity', AGY_NEON_WORKING_UNFRAMED_CUT).kind).toBe('working');
    // Wrapped cancel footers must fail closed (never read as idle).
    expect(readScreen('antigravity', AGY_NEON_WORKING_WRAPPED).kind).not.toBe('idle');
    expect(readScreen('antigravity', AGY_NEON_WORKING_UNFRAMED_WRAPPED).kind).not.toBe('idle');
  });
});

// The Grok Build typed wake. The empty idle box is the sanitized 1.0.70 welcome frame in
// test/fixtures/grok/1.0.70/. The working turn and the answer widget are the shipped 1.0.52
// frames. The gate is the profile's own screens: nothing is typed unless two reads showed the
// empty idle prompt. A working turn, text in the box, or the answer widget refuses. The scenes
// below script the pane; no CLI runs and no key leaves the process.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { boxHoldsText } from '../src/launch/deliver.ts';
import { listUnread } from '../src/mcp/inbox.ts';
import { profileFor } from '../src/profiles/index.ts';
import { readHistory } from '../src/send/history.ts';
import { NO_EVENT_ADAPTER_TOOK_IT, queuedLine } from '../src/send/no-pane-messaging.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { readBox, readScreen, type Screen } from '../src/watch/screen.ts';
import { recordBody } from './helpers.ts';
import { withoutSendId } from './helpers/output.ts';
import { fake, filed, owner, world } from './send-native-fixtures.ts';

const IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.70', 'idle.txt'), 'utf8');
const WORKING = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.52', 'working.txt'), 'utf8');
const WORKING_START = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.50', 'working-start.txt'), 'utf8');
const WORKING_TOOL = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.50', 'working-tool.txt'), 'utf8');
const QUESTION = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.52', 'question.txt'), 'utf8');
const PERMISSION = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.52', 'permission.txt'), 'utf8');
const UNSENT = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.50', 'unsent.txt'), 'utf8');
const UNSENT_WRAP = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.50', 'unsent-wrap.txt'), 'utf8');
const SLASH_MENU = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.50', 'slash-menu.txt'), 'utf8');
// The 1.0.77 fresh start: the welcome card over the empty box, a `Tip:` row between them.
const WELCOME = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.77', 'welcome.txt'), 'utf8');
const TRUST_1077 = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.77', 'trust.txt'), 'utf8');
const PERMISSION_1077 = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.77', 'permission.txt'), 'utf8');
const PERMISSION_1092 = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.92', 'permission-macos.txt'), 'utf8');

const LINE = 'Read /t/mail/abc and do that.';
const FAST = { settleMs: 1, enterSettleMs: 1, pollMs: 1, verifyMs: 1 };

/** The captured idle frame with `text` drawn in its empty input row: the `❯` row between the
 *  box's two rules. The right-edge border stays, and the padding shrinks by the text. */
function drawn(frame: string, text: string): string {
  return frame.replace(/^( {2}│ ❯)(.*)$/m, (_match, prompt: string, rest: string) => {
    const trimmed = rest.trimEnd();
    const edge = trimmed.endsWith('│') ? '│' : '';
    const room = trimmed.length - edge.length;
    const gap = Math.max(1, room - text.length);
    return `${prompt} ${text}${' '.repeat(gap)}${edge}`;
  });
}

function holding(text: string): string {
  return drawn(IDLE, text);
}

/** The captured working frame with `text` still in the composer. The spinner row keeps the
 *  screen working; the composer read is unsent while the line sits there. */
function workingHolding(text: string): string {
  return drawn(WORKING, text);
}

/** A pane scripted by how many reads and Enters it has seen, and by the lines typed into it.
 *  The trigger a send composes is not known until the send runs, so a scene that wants the box
 *  to read back the line draws the text the wake itself typed. `wait` costs nothing. */
function wakeFake(
  screen: (read: number, enters: number, typed: readonly string[]) => string | null,
  options: { typeOk?: boolean; enterOk?: boolean; promptOk?: boolean } = {},
): { host: TypedWakeHost; typed: string[]; prompts: string[]; enters: number; reads: number } {
  const typed: string[] = [];
  const prompts: string[] = [];
  const state = { enters: 0, prompts: 0, reads: 0 };
  const host: TypedWakeHost = {
    read: () => screen(state.reads++, state.enters + state.prompts, prompts.length > 0 ? prompts : typed),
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
  return {
    host,
    typed,
    prompts,
    get enters() {
      return state.enters;
    },
    get reads() {
      return state.reads;
    },
  };
}

describe('the frames the Grok wake reads back', () => {
  test('the profile declares the wake, and the captured frames read as the gate needs', () => {
    expect(profileFor('grok')?.typedWake).toBe('screen');
    expect(readScreen('grok', IDLE).kind).toBe('idle');
    expect(readScreen('grok', WORKING).kind).toBe('working');
    expect(readScreen('grok', QUESTION).kind).toBe('question');
    expect(readScreen('grok', UNSENT).kind).toBe('unsent');
    expect(readBox('grok', UNSENT)).toMatchObject({ first: 'RULES_RECEIVED', rows: [] });
    expect(boxHoldsText('grok', LINE, UNSENT)).toBe(false);
    expect(readScreen('grok', holding(LINE)).kind).toBe('unsent');
    expect(boxHoldsText('grok', LINE, holding(LINE))).toBe(true);
  });
});

describe('the Grok typed wake: the profile’s own screens gate the keys', () => {
  test('a Linux wake waits for the composer after a working read', async () => {
    const pane = wakeFake((read, enters, typed) => {
      if (enters > 0) return WORKING;
      if (typed.length > 0) return holding(typed[0]!);
      return read < 2 ? WORKING : IDLE;
    });
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', {
      ...FAST, workingBoundMs: 5, grokPaneKeys: true, beforeEachKey: () => true,
    });
    expect(out.delivered).toBe(true);
    expect(pane.typed).toEqual([LINE]);
    expect(pane.enters).toBe(1);
    expect(pane.prompts).toEqual([]);
  });

  test('two idle reads, one line, one Enter on the captured frames: the spinner row is the delivery', async () => {
    const pane = wakeFake((read, enters, typed) => (enters > 0 ? WORKING : read < 2 ? IDLE : holding(typed[typed.length - 1] ?? '')));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out).toEqual({ delivered: true, typed: true, tries: 1, reason: 'the working screen showed after the agent prompt', submittedAt: expect.any(Number), workingAt: expect.any(Number) });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a working screen that still holds the line is not delivered until the box empties', async () => {
    const held = workingHolding(LINE);
    expect(readScreen('grok', held).kind).toBe('working');
    expect(boxHoldsText('grok', LINE, held)).toBe(true);
    let post = 0;
    const pane = wakeFake((read, enters) => {
      if (read < 2) return IDLE;
      if (enters === 0) return holding(LINE);
      post += 1;
      return post < 3 ? held : WORKING;
    });
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', { ...FAST, verifyMs: 3 });
    expect(post).toBe(3);
    expect(out).toEqual({ delivered: true, typed: true, tries: 1, reason: 'the working screen showed after the agent prompt', submittedAt: expect.any(Number), workingAt: expect.any(Number) });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a working screen that keeps the line through the bound is not delivered', async () => {
    const pane = wakeFake((read, enters) => (enters > 0 ? workingHolding(LINE) : read < 2 ? IDLE : holding(LINE)));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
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

  test('a working pane is never typed into', async () => {
    const pane = wakeFake(() => WORKING);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    // 1345 never-drop: the busy screen waits to the bound, and the refusal reason says so.
    expect(out).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the screen stayed working until the bound; nothing was typed' });
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('an idle prompt with a stale spinner above it is prompted once; a live working pane is not', async () => {
    const lines = IDLE.split('\n');
    const frame = lines.findLastIndex((line) => line.includes('╭'));
    lines[frame - 12] = '   ⠸ Waiting for response…        16s ⇣20.7k [stop]';
    const stale = lines.join('\n');
    expect(readScreen('grok', stale, { working: 'cluster' }).kind).toBe('idle');
    const idlePane = wakeFake(() => stale);
    const woken = await deliverTypedWake(idlePane.host, 'pane-1', LINE, 'grok', FAST);
    expect(woken.delivered).toBe(false);
    expect(woken.reason).toBe('no working screen showed after the agent prompt');
    expect(idlePane.prompts).toEqual([LINE]);
    expect(idlePane.typed).toEqual([]);
    expect(idlePane.enters).toBe(0);
    expect(readScreen('grok', WORKING).kind).toBe('working');
    const livePane = wakeFake(() => WORKING);
    const refused = await deliverTypedWake(livePane.host, 'pane-1', LINE, 'grok', FAST);
    expect(refused).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the screen stayed working until the bound; nothing was typed' });
    expect(livePane.prompts).toEqual([]);
    expect(livePane.typed).toEqual([]);
    expect(livePane.enters).toBe(0);
  });

  test('the answer widget refuses before a key', async () => {
    const pane = wakeFake(() => QUESTION);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the first read showed question, not an empty idle prompt; nothing was typed' });
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('text already in the box refuses before a key', async () => {
    const pane = wakeFake(() => UNSENT);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the box held a draft; it was kept in a file and no Enter was pressed' });
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a second read that shows the answer widget stops the wake before any key', async () => {
    const pane = wakeFake((read) => (read === 0 ? IDLE : QUESTION));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the second read showed question, not an empty idle prompt; nothing was typed' });
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('text drawn into the box after the line was typed gets no Enter', async () => {
    const pane = wakeFake((read) => (read < 2 ? IDLE : UNSENT));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
    expect(pane.prompts).toEqual([LINE]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a box with only spaces or altered internal spacing after typing gets no Enter', async () => {
    const spacesOnly = wakeFake((read) => (read < 2 ? IDLE : holding('    ')));
    const outSpaces = await deliverTypedWake(spacesOnly.host, 'pane-1', LINE, 'grok', FAST);
    expect(readScreen('grok', holding('    ')).kind).toBe('idle');
    expect(boxHoldsText('grok', LINE, holding('    '))).toBe(false);
    expect(outSpaces).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt', submittedAt: expect.any(Number) });
    expect(spacesOnly.prompts).toEqual([LINE]);
    expect(spacesOnly.typed).toEqual([]);
    expect(spacesOnly.enters).toBe(0);

    const doubledSpace = LINE.replace(' ', '  ');
    const internalSpaces = wakeFake((read) => (read < 2 ? IDLE : holding(doubledSpace)));
    const outInternal = await deliverTypedWake(internalSpaces.host, 'pane-1', LINE, 'grok', FAST);
    expect(readScreen('grok', holding(doubledSpace)).kind).toBe('unsent');
    expect(boxHoldsText('grok', LINE, holding(doubledSpace))).toBe(false);
    expect(outInternal).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
    expect(internalSpaces.prompts).toEqual([LINE]);
    expect(internalSpaces.typed).toEqual([]);
    expect(internalSpaces.enters).toBe(0);
  });

  test('partial or wrapped text in the box refuses before any key and gets no Enter if drawn after typing', async () => {
    const prefix = LINE.slice(0, 12);
    const suffix = LINE.slice(5);
    for (const draft of [holding(prefix), holding(suffix), UNSENT_WRAP, SLASH_MENU]) {
      expect(readScreen('grok', draft).kind).toBe('unsent');
      expect(boxHoldsText('grok', LINE, draft)).toBe(false);

      const firstRead = wakeFake(() => draft);
      const outFirst = await deliverTypedWake(firstRead.host, 'pane-1', LINE, 'grok', FAST);
      expect(outFirst).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the box held a draft; it was kept in a file and no Enter was pressed' });
      expect(firstRead.typed).toEqual([]);
      expect(firstRead.enters).toBe(0);

      const secondRead = wakeFake((read) => (read === 0 ? IDLE : draft));
      const outSecond = await deliverTypedWake(secondRead.host, 'pane-1', LINE, 'grok', FAST);
      expect(outSecond).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the second read showed unsent, not an empty idle prompt; nothing was typed' });
      expect(secondRead.typed).toEqual([]);
      expect(secondRead.enters).toBe(0);

      const afterType = wakeFake((read) => (read < 2 ? IDLE : draft));
      const outAfter = await deliverTypedWake(afterType.host, 'pane-1', LINE, 'grok', FAST);
      expect(outAfter).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
      expect(afterType.prompts).toEqual([LINE]);
      expect(afterType.typed).toEqual([]);
      expect(afterType.enters).toBe(0);
    }
  });

  test('captured dialog and working frames refuse before any key and before Enter', async () => {
    const dialogs: ReadonlyArray<readonly [kind: Screen['kind'], frame: string]> = [
      ['question', QUESTION],
      ['question', PERMISSION],
      ['permission', PERMISSION_1092],
    ];
    for (const [kind, frame] of dialogs) {
      expect(readScreen('grok', frame).kind).toBe(kind);
      expect(boxHoldsText('grok', LINE, frame)).toBe(false);

      const firstRead = wakeFake(() => frame);
      const outFirst = await deliverTypedWake(firstRead.host, 'pane-1', LINE, 'grok', FAST);
      expect(outFirst).toEqual({ delivered: false, typed: false, tries: 0, reason: `the first read showed ${kind}, not an empty idle prompt; nothing was typed` });
      expect(firstRead.prompts).toEqual([]);
      expect(firstRead.typed).toEqual([]);
      expect(firstRead.enters).toBe(0);

      const secondRead = wakeFake((read) => (read === 0 ? IDLE : frame));
      const outSecond = await deliverTypedWake(secondRead.host, 'pane-1', LINE, 'grok', FAST);
      expect(outSecond).toEqual({ delivered: false, typed: false, tries: 0, reason: `the second read showed ${kind}, not an empty idle prompt; nothing was typed` });
      expect(secondRead.prompts).toEqual([]);
      expect(secondRead.typed).toEqual([]);
      expect(secondRead.enters).toBe(0);

      const afterType = wakeFake((read) => (read < 2 ? IDLE : frame));
      const outAfter = await deliverTypedWake(afterType.host, 'pane-1', LINE, 'grok', FAST);
      expect(outAfter).toEqual({ delivered: false, typed: true, tries: 1, reason: 'no working screen showed after the agent prompt' });
      expect(afterType.prompts).toEqual([LINE]);
      expect(afterType.typed).toEqual([]);
      expect(afterType.enters).toBe(0);
    }

    for (const workingFrame of [WORKING, WORKING_START, WORKING_TOOL]) {
      expect(readScreen('grok', workingFrame).kind).toBe('working');
      expect(boxHoldsText('grok', LINE, workingFrame)).toBe(false);

      const firstRead = wakeFake(() => workingFrame);
      const outFirst = await deliverTypedWake(firstRead.host, 'pane-1', LINE, 'grok', FAST);
      expect(outFirst).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the screen stayed working until the bound; nothing was typed' });
      expect(firstRead.typed).toEqual([]);
      expect(firstRead.enters).toBe(0);

      const secondRead = wakeFake((read) => (read === 0 ? IDLE : workingFrame));
      const outSecond = await deliverTypedWake(secondRead.host, 'pane-1', LINE, 'grok', FAST);
      expect(outSecond).toEqual({ delivered: false, typed: false, tries: 0, reason: 'the second read showed working, not an empty idle prompt; nothing was typed' });
      expect(secondRead.typed).toEqual([]);
      expect(secondRead.enters).toBe(0);

      const afterType = wakeFake((read) => (read < 2 ? IDLE : workingFrame));
      const outAfter = await deliverTypedWake(afterType.host, 'pane-1', LINE, 'grok', FAST);
      expect(outAfter.delivered).toBe(true);
      expect(outAfter.reason).toBe('the working screen showed after the agent prompt');
      expect(afterType.prompts).toEqual([LINE]);
      expect(afterType.typed).toEqual([]);
      expect(afterType.enters).toBe(0);
    }
  });
});

describe('a first read the wake cannot place is looked at once more (2026-11-17)', () => {
  // A loaded terminal host answered a wake's first read with a frame that was not the pane's
  // settled screen; the wake refused a Grok seat sitting at its empty idle prompt, and the next
  // wake 10 s later landed. The second look types nothing; the two idle reads still gate a key.
  test('a blank first read, then the idle box: the wake lands', async () => {
    const pane = wakeFake((read, enters) => (enters > 0 ? WORKING : read === 0 ? '' : IDLE));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out.delivered).toBe(true);
    expect(pane.prompts).toEqual([LINE]);
  });

  test('an unreadable first read, then the idle box: the wake lands', async () => {
    const pane = wakeFake((read, enters) => (enters > 0 ? WORKING : read === 0 ? null : IDLE));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out.delivered).toBe(true);
  });

  test('two unplaceable reads refuse with nothing typed, after exactly two reads', async () => {
    const pane = wakeFake(() => '');
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out).toMatchObject({ delivered: false, typed: false, tries: 0 });
    expect(out.reason).toContain('the first read showed unknown');
    expect(pane.reads).toBe(2);
    expect(pane.prompts).toEqual([]);
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
  });

  test('a placed screen that is not idle (the answer widget) is refused on its one read', async () => {
    const pane = wakeFake(() => QUESTION);
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out.delivered).toBe(false);
    expect(pane.reads).toBe(1);
    expect(pane.prompts).toEqual([]);
  });
});

describe('team send: the Grok typed wake', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
  });

  /** A Grok seat with the inbox tried first: the build walks mcp-inbox, then the typed wake. */
  function grokWorld() {
    const made = world(['mcp-inbox', 'typed'], [{ name: 'grok', role: 'implementer', cli: 'grok', launch: 'grok' }]);
    cleanups.push(made.cleanup);
    return made;
  }
});

describe('the Grok 1.0.77 fresh start: the welcome card over the empty box', () => {
  test('the card over an empty box is idle; text in the box is unsent; the dialogs still refuse', () => {
    expect(readScreen('grok', WELCOME).kind).toBe('idle');
    const held = drawn(WELCOME, LINE);
    expect(readScreen('grok', held).kind).toBe('unsent');
    expect(boxHoldsText('grok', LINE, held)).toBe(true);
    expect(readScreen('grok', TRUST_1077).kind).toBe('trust');
    expect(readScreen('grok', PERMISSION_1077).kind).toBe('permission');
  });

  test('the wake prompts once on two welcome reads, and types nothing into a card holding a draft', async () => {
    const pane = wakeFake((read, enters) => (enters > 0 ? WORKING : WELCOME));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'grok', FAST);
    expect(out).toMatchObject({ delivered: true, tries: 1 });
    expect(pane.prompts).toEqual([LINE]);
    const draft = wakeFake(() => drawn(WELCOME, 'half a thought'));
    const refused = await deliverTypedWake(draft.host, 'pane-1', LINE, 'grok', FAST);
    expect(refused.delivered).toBe(false);
    expect(draft.prompts).toEqual([]);
    expect(draft.typed).toEqual([]);
  });
});

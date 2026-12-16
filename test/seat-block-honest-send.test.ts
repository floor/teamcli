// Slice 2a red/green scenes for FLO-2245 item (2): shared seat-block reading,
// safety floor for unnumbered choice pairs & usage-wall overlays, Cursor's
// out-of-usage dialog, deliver.ts fail-closed look(), wake-refusal.ts coverage,
// honest `team send`, and guarded `typed-wake.ts`. Synthetic captures only.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { wakeRefusalOf } from '../src/quota/wake-refusal.ts';
import * as deliverMod from '../src/send/deliver.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import * as stateReading from '../src/status/state-reading.ts';
import { readScreen } from '../src/watch/screen.ts';
import { fake, filed, owner, world } from './send-native-fixtures.ts';

const dialogKind = deliverMod.dialogKind;
const lookPane = (deliverMod as Record<string, unknown>).lookPane as
  | ((host: unknown, pane: string, line: string, cli?: string) => { state: string })
  | undefined;
const readSeatBlock = (stateReading as Record<string, unknown>).readSeatBlock as
  | ((input: { cli: string; screenText: string | null }) => { blocked: boolean; category?: string; reset?: unknown })
  | undefined;
const formatSeatBlocked = (stateReading as Record<string, unknown>).formatSeatBlocked as
  | ((block: unknown) => string)
  | undefined;

const CURSOR_FIXTURES = join(import.meta.dir, 'fixtures', 'cursor', '2026.10.22');
const CURSOR_IDLE = readFileSync(join(CURSOR_FIXTURES, 'idle.txt'), 'utf8');
const CURSOR_IDLE_TASK = readFileSync(join(import.meta.dir, 'fixtures', 'cursor', '2026.11.20', 'idle-task-edited.txt'), 'utf8');
const CURSOR_WORKING = readFileSync(join(CURSOR_FIXTURES, 'working.txt'), 'utf8');

const CLAUDE_RULE = '────────────────────────────────────────';
const CLAUDE_IDLE = [
  CLAUDE_RULE,
  '❯ ',
  CLAUDE_RULE,
  '  ? for shortcuts',
].join('\n');

// Synthetic capture of Cursor's usage-limit modal over a still-visible composer.
const CURSOR_OUT_OF_USAGE_OVER_COMPOSER = [
  '  ╭───────────────────────────────────────────────╮',
  "  │  You're out of usage.                         │",
  '  │                                               │',
  '  │  ❯ Switch to Auto                             │',
  '  │    Try Again                                  │',
  '  ╰───────────────────────────────────────────────╯',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

const CURSOR_OUT_OF_USAGE_WITH_RESET = [
  "  You're out of usage. Your limit will reset at 3:05 PM",
  '  Switch to Auto / Try Again',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

// Generic unseen unnumbered choice pair over a visible Cursor composer (not in any profile YAML).
const UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER = [
  '  Choose how to proceed:',
  '  ❯ Continue on paid tier',
  '    Cancel',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

// Ordinary transcript line containing "try again" above a rule before an idle Claude composer.
const TRANSCRIPT_TRY_AGAIN_ABOVE_RULE = [
  '● The upstream server returned 503; please try again later.',
  '',
  CLAUDE_IDLE,
].join('\n');

// Ordinary transcript line containing "try again" above an idle Cursor composer.
const CURSOR_TRANSCRIPT_TRY_AGAIN = [
  '  The flake cleared on retry; try again with --verbose if it recurs.',
  '────────────────────────────────────────────────────',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

const UNKNOWN_SCREEN = '  an unfamiliar dialog with no known composer frame';

const LINE = 'Read /t/mail/abc and do that.';
const FAST = { settleMs: 1, enterSettleMs: 1, pollMs: 1, verifyMs: 1 };

function holdingCursor(text: string): string {
  return CURSOR_IDLE_TASK.replace(
    '  → Add a follow-up',
    () => text.split('\n').map((row, at) => (at === 0 ? `  → ${row}` : `    ${row}`)).join('\n'),
  );
}

function wakeFake(screen: (read: number, enters: number, typed: readonly string[]) => string | null): {
  host: TypedWakeHost;
  typed: string[];
  enters: number;
  keys: string[];
  prompts: string[];
} {
  const typed: string[] = [];
  const keys: string[] = [];
  const prompts: string[] = [];
  const state = { enters: 0, reads: 0 };
  const host: TypedWakeHost = {
    read: () => screen(state.reads++, state.enters, typed),
    type: (_pane: string, text: string) => {
      typed.push(text);
      return true;
    },
    enter: () => {
      state.enters += 1;
      return true;
    },
    key: (_pane: string, key: string) => {
      keys.push(key);
      return true;
    },
    prompt: (_pane: string, line: string) => {
      prompts.push(line);
      return true;
    },
    wait: async () => {},
  };
  return {
    host,
    typed,
    keys,
    prompts,
    get enters() {
      return state.enters;
    },
  };
}

function cursorWorld() {
  return world(null, [
    {
      name: 'op',
      role: 'operator',
      cli: 'cursor',
      launch: 'cursor-agent',
    },
  ]);
}

describe('FLO-2245 slice 2a: Cursor out-of-usage profile & safety floor', () => {
  test('Cursor out-of-usage modal over a visible composer reads as rate limit (vendor limit), never idle', () => {
    const screen = readScreen('cursor', CURSOR_OUT_OF_USAGE_OVER_COMPOSER);
    expect(screen.kind).toBe('rate limit');
    if (screen.kind === 'rate limit') {
      expect(screen.reason).toBe('vendor limit');
    }
    expect(wakeRefusalOf(screen)).toMatchObject({ quota: true, key: 'vendor limit' });
  });

  test('Cursor out-of-usage modal with a reset time captures the reset in readSeatBlock', () => {
    expect(typeof readSeatBlock).toBe('function');
    expect(typeof formatSeatBlocked).toBe('function');
    const block = readSeatBlock!({ cli: 'cursor', screenText: CURSOR_OUT_OF_USAGE_WITH_RESET });
    expect(block.blocked).toBe(true);
    if (block.blocked) {
      expect(block.category).toBe('quota');
      expect(block.reset).toEqual({ kind: 'at', value: '3:05 PM' });
      expect(formatSeatBlocked!(block)).toBe('seat blocked (out of usage until 3:05 PM)');
    }
  });

  test('unnumbered choice pair over a visible composer triggers the safety floor and never reads idle', () => {
    const screen = readScreen('cursor', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER);
    expect(screen.kind).toBe('unknown');
    if (screen.kind === 'unknown') {
      expect(screen.provenance).toBe('floor');
    }
    expect(typeof readSeatBlock).toBe('function');
    const block = readSeatBlock!({ cli: 'cursor', screenText: UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER });
    expect(block.blocked).toBe(true);
    if (block.blocked) {
      expect(block.category).toBe('choice-dialog');
      expect(formatSeatBlocked!(block)).toBe('seat blocked (choice dialog)');
    }
  });

  test('ordinary transcript line containing "try again" above the rule still reads idle', () => {
    expect(readScreen('claude-code', TRANSCRIPT_TRY_AGAIN_ABOVE_RULE).kind).toBe('idle');
    expect(typeof readSeatBlock).toBe('function');
    expect(readSeatBlock!({ cli: 'claude-code', screenText: TRANSCRIPT_TRY_AGAIN_ABOVE_RULE }).blocked).toBe(false);
    expect(readScreen('cursor', CURSOR_TRANSCRIPT_TRY_AGAIN).kind).toBe('idle');
    expect(readSeatBlock!({ cli: 'cursor', screenText: CURSOR_TRANSCRIPT_TRY_AGAIN }).blocked).toBe(false);
  });

  test('screen unreadable is blocked and says so plainly', () => {
    expect(typeof readSeatBlock).toBe('function');
    const block = readSeatBlock!({ cli: 'cursor', screenText: null });
    expect(block.blocked).toBe(true);
    if (block.blocked) {
      expect(block.category).toBe('unread');
      expect(formatSeatBlocked!(block)).toBe('seat blocked (screen unreadable)');
    }
  });

  test('wakeRefusalOf covers both vendor limit and out of tokens', () => {
    expect(wakeRefusalOf({ kind: 'rate limit', reset: null, reason: 'vendor limit' }))
      .toEqual({ key: 'vendor limit', quota: true, reset: null });
    expect(wakeRefusalOf({ kind: 'rate limit', reset: { kind: 'at', value: '11:00' }, reason: 'out of tokens' }))
      .toEqual({ key: 'out of tokens', quota: true, reset: { kind: 'at', value: '11:00' } });
  });
});

describe('FLO-2245 slice 2a: deliver.ts fail-closed look()', () => {
  test('an unknown screen, choice dialog, or Cursor usage dialog is never empty in deliver.ts', () => {
    for (const [label, screen] of [
      ['unknown screen', UNKNOWN_SCREEN],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER],
      ['Cursor out-of-usage', CURSOR_OUT_OF_USAGE_OVER_COMPOSER],
    ] as const) {
      const host = {
        typeText: () => { throw new Error(`typed on ${label}`); },
        pressEnter: () => { throw new Error(`enter on ${label}`); },
        status: () => 'idle',
        wait: async () => {},
        readAnsi: () => screen,
      };
      expect(typeof lookPane, label).toBe('function');
      const looked = lookPane!(host, 'pane-1', LINE, 'cursor');
      expect(looked.state, label).toBe('dialog');
      expect(dialogKind('cursor', screen), label).not.toBeNull();
    }
  });

  test('a real idle prompt still reads empty in deliver.ts', () => {
    const host = {
      typeText: () => true,
      pressEnter: () => true,
      status: () => 'idle',
      wait: async () => {},
      readAnsi: () => CURSOR_IDLE,
    };
    expect(typeof lookPane).toBe('function');
    expect(lookPane!(host, 'pane-1', LINE, 'cursor').state).toBe('empty');
  });
});

describe('FLO-2245 slice 2a: typed-wake.ts & team send honest refusal', () => {
  test('typed-wake sends zero keys on Cursor usage dialog, unnumbered choice pair, and unreadable screen', async () => {
    for (const [label, screen] of [
      ['Cursor out-of-usage', CURSOR_OUT_OF_USAGE_OVER_COMPOSER],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER],
      ['unreadable screen', null],
    ] as const) {
      const pane = wakeFake(() => screen);
      const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'cursor', FAST);
      expect(out.delivered, label).toBe(false);
      expect(out.typed, label).toBe(false);
      expect(out.tries, label).toBe(0);
      expect(pane.typed, label).toEqual([]);
      expect(pane.enters, label).toBe(0);
      expect(pane.keys, label).toEqual([]);
      expect(pane.prompts, label).toEqual([]);
    }
  });

  test('typed-wake aborts before Enter if a usage dialog appears after typing', async () => {
    const pane = wakeFake((read) => (read < 2 ? CURSOR_IDLE : CURSOR_OUT_OF_USAGE_OVER_COMPOSER));
    const out = await deliverTypedWake(pane.host, 'pane-1', LINE, 'cursor', FAST);
    expect(out.delivered).toBe(false);
    expect(out.tries).toBe(0);
    expect(pane.enters).toBe(0);
  });

  test('team send refuses with "not delivered: seat blocked (...)" on Cursor usage dialog (with and without reset), keeps inbox copy, sends zero keys', async () => {
    for (const [label, screen, expected] of [
      ['no reset', CURSOR_OUT_OF_USAGE_OVER_COMPOSER, 'not delivered: seat blocked (out of usage)'],
      ['with reset', CURSOR_OUT_OF_USAGE_WITH_RESET, 'not delivered: seat blocked (out of usage until 3:05 PM)'],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER, 'not delivered: seat blocked (choice dialog)'],
    ] as const) {
      const made = cursorWorld();
      const pane = wakeFake(() => screen);
      const host = fake(made, {
        agents: () => [{ name: 'op', pane: 'pane-1' }],
        native: {
          typeText: () => false,
          pressEnter: () => false,
          status: () => 'idle',
          paneText: () => screen,
          wait: async () => {},
        },
        typedWake: () => pane.host,
        wakeVerifyMs: 1,
        wakePollMs: 1,
      });
      const io = owner(made.root);
      const code = await runSend(['op', 'merge line ready'], io, host);
      expect(code, label).toBe(1);
      expect(io.out, label).toBe('');
      expect(io.err, label).toContain(expected);
      expect(io.err, label).toContain("kept in op's inbox");
      expect(pane.typed, label).toEqual([]);
      expect(pane.enters, label).toBe(0);
      const drops = join(made.dir, 'send-drops', 'acme', 'op');
      expect(existsSync(drops), label).toBe(true);
      const records = readdirSync(drops).filter((name) => !name.includes('.'));
      expect(records, label).toHaveLength(1);
      made.cleanup();
    }
  });

  test('team send refuses plainly on unreadable screen during typed wake, sends zero keys', async () => {
    const made = cursorWorld();
    const pane = wakeFake(() => null);
    const host = fake(made, {
      agents: () => [{ name: 'op', pane: 'pane-1' }],
      typedWake: () => pane.host,
    });
    const io = owner(made.root);
    const code = await runSend(['op', 'hello'], io, host);
    expect(code).toBe(1);
    expect(io.err).toContain('not delivered: seat blocked (screen unreadable)');
    expect(io.err).toContain("kept in op's inbox");
    expect(pane.typed).toEqual([]);
    expect(pane.enters).toBe(0);
    made.cleanup();
  });

  test('team send still delivers to a real idle Cursor prompt and one with "try again" above the rule', async () => {
    for (const [label, idleScreen] of [
      ['real idle prompt', CURSOR_IDLE],
      ['transcript try again above rule', CURSOR_TRANSCRIPT_TRY_AGAIN],
    ] as const) {
      const made = cursorWorld();
      const pane = wakeFake((read, enters, typed) => (
        enters > 0 ? CURSOR_WORKING : read < 2 ? idleScreen : holdingCursor(typed[typed.length - 1] ?? '')
      ));
      const host = fake(made, {
        agents: () => [{ name: 'op', pane: 'pane-1' }],
        native: {
          typeText: () => false,
          pressEnter: () => false,
          status: () => 'idle',
          paneText: () => idleScreen,
          wait: async () => {},
        },
        typedWake: () => pane.host,
        wakeVerifyMs: 1,
        wakePollMs: 1,
      });
      const io = owner(made.root);
      const code = await runSend(['op', 'hello'], io, host);
      expect(code, label).toBe(0);
      expect(io.out, label).toContain('delivered (typed wake)');
      expect(pane.typed, label).toHaveLength(1);
      expect(pane.enters, label).toBe(1);
      made.cleanup();
    }
  });
});

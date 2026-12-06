// A wake whose Enter did not submit can leave TeamCLI's own line in the box, where it blocks later
// wakes and a person's next words join it. The next pass takes out exactly that line and nothing
// else. The line below is the one seen on a real Claude lead.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boxHoldsText } from '../src/launch/deliver.ts';
import { attemptsOf, prepareAttemptAs, sentWakeLines, type AttemptScope } from '../src/queue/wake-attempt.ts';
import { clearLeftoverWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { installKey } from '../src/store/keys.ts';

const FIX = join(import.meta.dir, 'fixtures', 'claude-code');
const IDLE = readFileSync(join(FIX, '2.1.326', 'idle.txt'), 'utf8');
const PERMISSION = readFileSync(join(FIX, '2.1.289', 'permission-create-plain.txt'), 'utf8');
const LINE = 'team: 1 unread message waiting — read them all with: team drops --read --seat orchestrator [w:6d3e]';
const FAST = { settleMs: 1 };

function pane(box: string, options: { working?: boolean; changesTo?: string; screen?: string } = {}) {
  const state = { box, keys: [] as string[], reads: 0 };
  const draw = (): string => {
    if (options.screen !== undefined) return options.screen;
    const base = IDLE.replace(/❯[^\n]*/, state.box === '' ? '❯ ' : `❯ ${state.box}`);
    return options.working === true ? base.replace(/\n(─+\n❯)/, '\n✢ Channeling… (7s · ↓ 2 tokens)\n$1') : base;
  };
  const host: TypedWakeHost = {
    read: () => {
      state.reads += 1;
      if (state.reads === 2 && options.changesTo !== undefined) state.box = options.changesTo;
      return draw();
    },
    type: () => { throw new Error('a leftover is never typed over'); },
    enter: () => { throw new Error('a leftover is not submitted'); },
    key: (_p, key) => { state.keys.push(key); state.box = ''; return true; },
    wait: async () => {},
  };
  return { host, state, draw };
}

describe('an earlier wake line left in the box', () => {
  test('the real screen line reads as held, and exactly that line is removed', async () => {
    const p = pane(LINE);
    expect(boxHoldsText('claude-code', LINE, p.draw())).toBe(true);
    const out = await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], FAST);
    expect(out).toMatchObject({ line: LINE, removed: true });
    expect(p.state.box).toBe('');
    expect(p.state.keys).toEqual(['ctrl+u']);
  });

  for (const [what, box] of [
    ['a person\'s words after it', `${LINE} and my question`],
    ['a person\'s words before it', `my question ${LINE}`],
    ['the same words with another token', LINE.replace('6d3e', 'aaaa')],
    ['a line for another count', LINE.replace('1 unread message', '2 unread messages')],
    ['other text', 'the owner typed this'],
  ] as const) {
    test(`${what}: no key`, async () => {
      const p = pane(box);
      expect(await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], FAST)).toBeNull();
      expect(p.state.keys).toEqual([]);
      expect(p.state.box).toBe(box);
    });
  }

  test('an empty box: no key', async () => {
    const p = pane('');
    expect(await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], FAST)).toBeNull();
    expect(p.state.keys).toEqual([]);
  });

  test('a turn running over the line: no key until the pane is idle', async () => {
    const p = pane(LINE, { working: true });
    expect(await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], FAST)).toBeNull();
    expect(p.state.keys).toEqual([]);
  });

  test('a dialog on the screen: no key', async () => {
    const p = pane(LINE, { screen: PERMISSION });
    expect(await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], FAST)).toBeNull();
    expect(p.state.keys).toEqual([]);
  });

  test('a person typing between the two looks: no key', async () => {
    const p = pane(LINE, { changesTo: `${LINE} x` });
    expect(await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], FAST)).toBeNull();
    expect(p.state.keys).toEqual([]);
  });

  test('a line that stays gets one press, is reported, and a claimed line gets none', async () => {
    const p = pane(LINE);
    p.host.key = (_p, key) => { p.state.keys.push(key); return true; };
    const out = await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], { ...FAST, claim: () => true });
    expect(out).toMatchObject({ removed: false, pressed: true });
    expect(out?.note).toContain('did not leave the box after one clear');
    expect(p.state.keys).toEqual(['ctrl+u']);
    const again = await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], { ...FAST, claim: () => false });
    expect(again).toMatchObject({ removed: false, pressed: false, repeat: true });
    expect(p.state.keys).toEqual(['ctrl+u']);
  });

  test('a pane that no longer proves to be the seat takes no key, and the line is reported left', async () => {
    const p = pane(LINE);
    const out = await clearLeftoverWake(p.host, 'pane', 'claude-code', [LINE], { ...FAST, beforeEachKey: () => false });
    expect(out?.removed).toBe(false);
    expect(p.state.keys).toEqual([]);
    expect(p.state.box).toBe(LINE);
  });
});

describe('which lines count as the seat\'s own', () => {
  const made: string[] = [];
  afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  function scope(): { scope: AttemptScope; home: string } {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-wake-leftover-')));
    made.push(base);
    installKey(base, JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8')));
    return { home: base, scope: { root: base, session: 'acme', seat: 'orchestrator', incarnation: 'i0000000000000001' } };
  }
  const target = { msg_id: '11111111-0000-4000-8000-00000000000a', seq: null };

  test('an attempt that typed is listed with its exact line; one that never emitted is not', () => {
    const { scope: at, home } = scope();
    const typed = prepareAttemptAs(at, target, home, 'shadow', undefined, (token) => `line [w:${token}]`)!;
    expect(sentWakeLines(at, home)).toEqual([]);
    typed.emit();
    expect(sentWakeLines(at, home)).toEqual([`line [w:${typed.attempt.token}]`]);
    typed.settle({ delivered: false, typed: true });
    expect(sentWakeLines(at, home)).toEqual([`line [w:${typed.attempt.token}]`]);
    expect(attemptsOf(at, home)?.[0]?.state).toBe('uncertain');
  });

  test('an attempt recorded without its line names nothing', () => {
    const { scope: at, home } = scope();
    prepareAttemptAs(at, target, home, 'shadow')!.emit();
    expect(sentWakeLines(at, home)).toEqual([]);
  });
});

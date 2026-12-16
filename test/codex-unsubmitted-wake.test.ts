// Synthetic redraw only, not a capture or a claim about a new vendor layout. No pane or CLI.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { readScreen } from '../src/watch/screen.ts';
import { noteUnrecognisedScreen } from '../src/send/unrecognised-screen.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { world } from './send-native-fixtures.ts';

const LINE = 'team: 1 unread message waiting — read them all with: team drops --read --seat helper';
const UNKNOWN = readFileSync(join(import.meta.dir, 'fixtures/codex/synthetic/unrecognised-after-wake.txt'), 'utf8');
const HELD = readFileSync(join(import.meta.dir, 'fixtures/codex/own-pointer-empty-row.txt'), 'utf8').replace('--seat worker', '--seat helper');
const IDLE = HELD.replace(LINE, 'Ask Codex to do anything');
const WORKING = readFileSync(join(import.meta.dir, 'fixtures/codex/0.157.0/working.txt'), 'utf8');
const FAST = { settleMs: 1, enterSettleMs: 1, rereadMs: 1, pollMs: 1, verifyMs: 1, ackSettleMs: 1,
  reportLine: true as const, reportStuck: true as const };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function scene(options: { unknown?: number; draft?: boolean; proof?: boolean } = {}) {
  let box = '', reads = 0, padding = true, submitted = false;
  const keys: string[] = []; let enters = 0, proofs = 0;
  const host: TypedWakeHost = {
    read: () => {
      if (submitted) return WORKING;
      if (box === '') return IDLE;
      if (reads++ < (options.unknown ?? 3)) return UNKNOWN;
      if (options.draft) box = 'the owner typed a draft';
      const frame = HELD.replace(LINE, box);
      return padding ? frame : frame.replace(`${box}\n\n`, `${box}\n`);
    },
    type: (_pane, text) => { box = text; return true; },
    enter: () => { enters++; box = ''; submitted = true; return true; },
    key: (_pane, key) => {
      keys.push(key);
      if (key === 'ctrl+k') { if (padding) padding = false; else box = ''; }
      return true;
    },
    wait: async () => {},
  };
  return { host, keys, box: () => box, enters: () => enters, proof: () => { proofs++; return options.proof !== false || box === ''; }, proofs: () => proofs };
}

for (const emptyBoxOnly of [false, true]) {
  test(`unknown after paste is re-read and only the owned pointer is withdrawn (empty-only ${emptyBoxOnly})`, async () => {
    expect(readScreen('codex', UNKNOWN).kind).toBe('unknown');
    const p = scene();
    const opts = { ...FAST, ...(emptyBoxOnly ? { emptyBoxOnly: true as const, withdrawOwnTypedLine: true as const } : {}), beforeEachKey: p.proof };
    const out = await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'codex', opts);
    expect(out.delivered).toBe(false);expect(out.unrecognised).toBe(true);
    expect(p.enters()).toBe(0);expect(p.box()).toBe('');
    expect(p.keys).toEqual(['ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k']);
    expect(out.lineWritten).toBeUndefined();expect(out.stuckInBox).toBeUndefined();
    expect(out.reason).toContain('taken back out');
  });
}

test('a permanently unknown frame gets no blind key and one durable notice', async () => {
  const p = scene({ unknown: Infinity });
  const out = await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'codex', FAST);
  expect(out.unrecognised).toBe(true);expect(out.stuckInBox).toBe(true);
  expect(p.enters()).toBe(0);expect(p.keys).toEqual([]);expect(p.box()).toBe(LINE);
  const made = world(['typed']);cleanups.push(made.cleanup);
  const input = { dropDir: seatMailDirIn(made.dir, 'acme', 'helper'), root: made.root, home: made.home,
    session: 'acme', seat: 'helper', pane: 'synthetic-pane', lead: 'lead', at: new Date('2026-12-16T04:12:53Z') };
  if (out.unrecognised) { expect(noteUnrecognisedScreen(input)).toBe(true);expect(noteUnrecognisedScreen(input)).toBe(false); }
  const folder = join(made.root, '.agents/messages/lead');
  const notices = existsSync(folder) ? readdirSync(folder).filter(name => name.startsWith('unrecognised-screen-helper-')) : [];
  expect(notices).toHaveLength(1);
  expect(readFileSync(join(folder, notices[0]!), 'utf8')).not.toContain('so nothing was typed');
});

test('a person’s draft appearing during the recovery is never cleared or submitted', async () => {
  const p = scene({ draft: true });
  const out = await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'codex', FAST);
  expect(out.delivered).toBe(false);expect(p.box()).toBe('the owner typed a draft');
  expect(p.keys).toEqual([]);expect(p.enters()).toBe(0);
});

test('a refused pane ownership proof prevents all withdrawal keys', async () => {
  const p = scene({ proof: false });
  const out = await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'codex', { ...FAST, beforeEachKey: p.proof });
  expect(out.delivered).toBe(false);expect(p.keys).toEqual([]);expect(p.enters()).toBe(0);
});

test('a recognised idle composer still types once and submits once', async () => {
  const p = scene({ unknown: 0 });
  const out = await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'codex', FAST);
  expect(out.delivered).toBe(true);expect(p.enters()).toBe(1);expect(p.keys).toEqual([]);
});

test('the owner-pane empty-only fallback gains no cleanup grant', async () => {
  const p = scene();
  const out = await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'codex', { ...FAST, emptyBoxOnly: true });
  expect(out.delivered).toBe(false);expect(p.keys).toEqual([]);expect(p.enters()).toBe(0);
});

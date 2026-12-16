// Virtual time charges every host call just below its real deadline. The walk's own default
// waits, retry counts and captured frames remain in use; no terminal host or agent CLI runs.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wakeChildBudgetMs, WAKE_KILL_MS } from '../src/daemon/wake/spawn.ts';
import { SYNC_READ_LIMIT_MS } from '../src/herdr.ts';
import { CLIS } from '../src/clis.ts';
import {
  deliverTypedWake, MAX_WAKE_ENTERS, TYPED_WAKE_CALL_MS, typedWakeBudgetMs,
  WAKE_VERIFY_MS, type TypedWakeHost,
} from '../src/send/typed-wake.ts';

const frame = (cli: string, version: string, name: string): string =>
  readFileSync(join(import.meta.dir, 'fixtures', cli, version, name), 'utf8');
const AGY_IDLE = frame('antigravity', '1.4.12', 'idle.txt');
const AGY_WORKING = frame('antigravity', '1.4.12', 'working-synthetic.txt');
const CODEX_IDLE = frame('codex', '0.157.0', 'idle.txt');
const POINTER_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/own-pointer-empty-row.txt'), 'utf8');
const POINTER = 'team: 1 unread message waiting — read them all with: team drops --read --seat worker';

function timedHost(screen: () => string | null): {
  host: TypedWakeHost; now: () => number; counts: { read: number; type: number; enter: number; prompt: number; key: number };
} {
  let elapsed = 0;
  const counts = { read: 0, type: 0, enter: 0, prompt: 0, key: 0 };
  const call = (op: keyof typeof counts): void => {
    counts[op] += 1;
    // One millisecond below the existing deadline: a slow successful call, not a timeout.
    elapsed += TYPED_WAKE_CALL_MS - 1;
  };
  return {
    now: () => elapsed,
    counts,
    host: {
      read: () => { call('read'); return screen(); },
      type: () => { call('type'); return true; },
      enter: () => { call('enter'); return true; },
      prompt: () => { call('prompt'); return true; },
      key: () => { call('key'); return true; },
      wait: async (ms) => { elapsed += ms; },
    },
  };
}

function withinChild(cli: string, elapsed: number): void {
  expect(elapsed).toBeLessThan(typedWakeBudgetMs(cli));
  // The actual child has an agent-list read and a process-table read before this walk.
  expect(elapsed + SYNC_READ_LIMIT_MS + SYNC_READ_LIMIT_MS).toBeLessThan(wakeChildBudgetMs(cli));
  expect(wakeChildBudgetMs(cli)).toBeLessThanOrEqual(WAKE_KILL_MS);
}

test('slow idle reads and an agent prompt finish inside the derived child allowance', async () => {
  const at = timedHost(() => at.counts.prompt === 0 ? AGY_IDLE : AGY_WORKING);
  const out = await deliverTypedWake(at.host, 'fixture-pane', 'Synthetic wake', 'antigravity', { now: at.now });
  expect(out.delivered).toBe(true);
  expect(at.counts.prompt).toBe(1);
  expect(at.counts.type + at.counts.enter + at.counts.key).toBe(0);
  withinChild('antigravity', at.now());
});

test('slow confirmation calls stop at the existing elapsed verification bound', async () => {
  // First unreadable look exercises the legal reread before the two idle looks and prompt.
  const at = timedHost(() => at.counts.read === 1 ? null : AGY_IDLE);
  const out = await deliverTypedWake(at.host, 'fixture-pane', 'Synthetic wake', 'antigravity', { now: at.now });
  expect(out.delivered).toBe(false);
  expect(at.counts.prompt).toBe(1);
  expect(at.counts.read).toBeGreaterThan(2);
  // Three opening reads (unknown, idle, idle), one ack and one confirmation read. That last
  // near-deadline read plus its poll wait exhausts the existing verification duration.
  expect(at.counts.read).toBe(5);
  expect(at.now()).toBeGreaterThan(WAKE_VERIFY_MS);
  withinChild('antigravity', at.now());
});

test('a confirmation read already in flight may finish and prove delivery', async () => {
  // Two idle reads, one ack still idle, then a slow confirmation that shows working.
  const at = timedHost(() => at.counts.read <= 3 ? AGY_IDLE : AGY_WORKING);
  const out = await deliverTypedWake(at.host, 'fixture-pane', 'Synthetic wake', 'antigravity', { now: at.now });
  expect(out.delivered).toBe(true);
  expect(at.counts.prompt).toBe(1);
  expect(at.counts.read).toBe(4);
  withinChild('antigravity', at.now());
});

test('slow unknown redraw recovery and all exact-pointer clear rounds fit the child allowance', async () => {
  const unknown = readFileSync(join(import.meta.dir, 'fixtures/codex/synthetic/unrecognised-after-wake.txt'), 'utf8')
    .replace('--seat helper', '--seat worker');
  let afterTypeReads = 0;
  // Two unknown echo looks, the initial cleanup look, then all four allowed redraw looks.
  // The final redraw recovers; the synthetic composer then ignores every clear key.
  const at = timedHost(() => at.counts.type === 0 ? CODEX_IDLE : ++afterTypeReads <= 6 ? unknown : POINTER_FRAME);
  const out = await deliverTypedWake(at.host, 'fixture-pane', POINTER, 'codex', { now: at.now });
  expect(out.delivered).toBe(false);expect(out.unrecognised).toBe(true);
  expect(at.counts.enter).toBe(0);expect(at.counts.key).toBe(8);
  withinChild('codex', at.now());
});

for (const ownPointer of [false, true]) {
  test(`slow typed retries and ${ownPointer ? 'exact-pointer' : 'ordinary'} withdrawal fit the child allowance`, async () => {
    const line = ownPointer ? POINTER : 'Synthetic wake';
    const held = ownPointer ? POINTER_FRAME : CODEX_IDLE.replace('› Ask Codex to do anything', `› ${line}`);
    // No Enter takes: retain exactly the line through all confirmation polls and clear rounds.
    const at = timedHost(() => at.counts.type === 0 ? CODEX_IDLE : held);
    const out = await deliverTypedWake(at.host, 'fixture-pane', line, 'codex', { now: at.now });
    expect(out.delivered).toBe(false);
    expect(at.counts.type).toBe(1);
    expect(at.counts.enter).toBe(MAX_WAKE_ENTERS);
    expect(at.counts.key).toBeGreaterThan(0);
    expect(out.reason).toContain(ownPointer ? 'clear rounds' : 'clear presses');
    withinChild('codex', at.now());
  });
}

// Current source-derived sums, milliseconds:
// guards = 2 * SYNC_READ_LIMIT_MS = 20_000.
// opening = 6 calls + reread 500 + 2 settles 250 + poll (10_000 + 200 + call)
//   + idle settle 150 = 81_350. Optional opening branches are conservatively added.
// agent prompt = call + ack wait 200 + call + poll + retry (call + call + 200 + call + poll) = 90_800.
// typed submit = 2 calls + 250 + 4*(250 + call)
//   + 3*(4 calls + 200 + poll) + final poll = 262_650.
// ordinary withdrawal = 9 calls + 8*(clear-key calls + 250): 172_000 for one key,
//   252_000 for two. Codex's own-pointer clear adds four bounded unknown-redraw reads:
//   221_250 + 4*(250 + 10_000) = 262_250, now the larger withdrawal branch.
// All counts and waits above are the walk's existing limits; only confirmation now also
// charges elapsed host-call time. Non-typed profiles cannot normally reach this spawner.
const BOUNDS = [
  ['claude-code', 262_650, 172_000, 536_000],
  ['codex', 262_650, 262_250, 626_250],
  ['cursor', 262_650, 172_000, 536_000],
  ['grok', 90_800, 172_000, 364_150],
  ['antigravity', 90_800, 172_000, 364_150],
  ['gemini', 262_650, 172_000, 536_000],
  ['muse', 262_650, 172_000, 536_000],
  ['jules', 262_650, 0, 364_000],
  ['vibe', 262_650, 172_000, 536_000],
] as const;

for (const [cli, submit, withdrawal, total] of BOUNDS) {
  test(`${cli} child ceiling: guards 20000 + opening 81350 + submit ${submit} + withdrawal ${withdrawal} = ${total} ms`, () => {
    expect(wakeChildBudgetMs(cli)).toBe(total);
    expect(wakeChildBudgetMs(cli)).toBeLessThanOrEqual(WAKE_KILL_MS);
  });
}

test('the ceiling inventory covers every shipped profile', () => {
  expect(CLIS).toEqual(BOUNDS.map(([cli]) => cli));
});

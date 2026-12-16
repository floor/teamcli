// A quota wall is reported once, and again only when it changes. The provider-error check runs
// with the same in-memory once-rule the pass uses; a pass that reads the seat working for a moment
// drops that key, as a live screen does, and the durable ledger keeps the wall from going out again.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchReportEvent } from '../src/commands/watch.ts';
import type { TeamFile } from '../src/file/types.ts';
import {
  applyBlockingNotices,
  blockingSeatOf,
  CLEAR_CONFIRM_MS,
  readBlockingLedger,
  STILL_HOLDS_MS,
  walledSeat,
} from '../src/watch/blocking-notice.ts';
import type { CheckContext, Report, SeatObservation } from '../src/watch/check.ts';
import { outOfTokens } from '../src/watch/checks/out-of-tokens.ts';
import { providerError } from '../src/watch/checks/provider-error.ts';
import type { Screen } from '../src/watch/screen.ts';
import { limitContextOf, wallOf } from '../src/quota/limit-reset.ts';

const REASON = 'context full and out of quota: compaction failed on the usage limit';

function wall(name: string, reset = '2026-11-29 16:33:28', working = false): SeatObservation {
  return {
    name,
    running: true,
    working,
    stopped: false,
    parked: false,
    screen: { kind: 'rate limit', reset: { kind: 'at', value: reset }, reason: REASON } as unknown as Screen,
  } as SeatObservation;
}

function busy(name: string): SeatObservation {
  return { name, running: true, working: true, stopped: false, parked: false, screen: { kind: 'working' } as Screen } as SeatObservation;
}

function idle(name: string): SeatObservation {
  return { name, running: true, working: false, stopped: false, parked: false, screen: { kind: 'idle' } as Screen } as SeatObservation;
}

/** The pass's once-rule, in memory: a key not named in a pass is dropped at its end. */
function onceRule(): { ctx: CheckContext; finish: () => void } {
  let active = new Set<string>();
  let current = new Set<string>();
  const ctx: CheckContext = {
    now: 0,
    watch: {} as TeamFile['watch'],
    budgets: {} as TeamFile['budgets'],
    once(key: string, text: string, to: Report['to'] = 'operator'): Report | null {
      current.add(key);
      return active.has(key) ? null : { key, text, to };
    },
    keep(key: string): void {
      if (active.has(key)) current.add(key);
    },
    memory<T>(_kind: string, start: () => T): T {
      return start();
    },
  };
  return { ctx, finish() { active = current; current = new Set(); } };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function watchDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blocking-notice-')));
  dirs.push(dir);
  return dir;
}

/** One watch pass: the check over every seat, then the ledger. */
function runPass(dir: string, rule: ReturnType<typeof onceRule>, seats: SeatObservation[], now: number) {
  rule.ctx.now = now;
  const reports = seats.flatMap((seat) => [...providerError.run(seat, rule.ctx), ...outOfTokens.run(seat, rule.ctx)]);
  rule.finish();
  return applyBlockingNotices(dir, { session: 's', reports, seats: seats.map((seat) => blockingSeatOf(seat, new Set())), now });
}

const T0 = Date.parse('2026-11-28T18:00:00Z');
const STEP = 30_000;
const quota = (reports: readonly Report[]) => reports.filter((report) => report.key.startsWith('rate-limit'));

describe('the out-of-tokens notice', () => {
  const name = 'worker';
  const reset = '2026-12-06 16:33:28';
  const tokens = (value: string | null, seat = name): SeatObservation => ({
    ...wall(seat),
    vendor: 'zai',
    role: 'builder',
    screen: { kind: 'rate limit', reason: 'out of tokens', reset: value === null ? null : { kind: 'at', value } },
  });

  test('one lead notice names the reset and stays quiet across restarts and redraws', () => {
    const dir = watchDir();
    const first = Date.parse('2026-12-03T21:42:48.167Z');
    const reports = runPass(dir, onceRule(), [tokens(reset), tokens(reset, 'second-worker')], first).reports;
    expect(reports.map(({ to, text }) => [to, text])).toEqual([
      ['orchestrator', `worker (zai) is out of tokens, holding a task, resets at ${reset}`],
      ['entity', `worker (zai) is out of tokens, holding a task, resets at ${reset}`],
      ['orchestrator', `second-worker (zai) is out of tokens, holding a task, resets at ${reset}`],
      ['entity', `second-worker (zai) is out of tokens, holding a task, resets at ${reset}`],
    ]);

    expect(walledSeat(dir, 's', name)).toBe(false); // The normal hosted mailbox notice is still enabled.
    expect(runPass(dir, onceRule(), [wall(name)], first + STEP).reports).toHaveLength(3);
    for (const [time, screen] of [
      ['2026-12-03T21:51:39.000Z', { ...idle(name), screen: { kind: 'unknown' } }],
      ['2026-12-03T21:51:40.579Z', tokens(null)],
      ['2026-12-03T21:56:40.955Z', tokens(reset)],
      ['2026-12-04T00:00:00.000Z', { ...tokens(reset), stopped: true, running: false }],
      ['2026-12-06T08:33:27.999Z', { ...tokens(reset), role: 'reviewer' }],
    ] as const) {
      expect(runPass(dir, onceRule(), [screen as SeatObservation], Date.parse(time))).toEqual({ reports: [], logs: [] });
    }

    // The old screen can stay drawn past its reset. Only a new episode earns another notice.
    const passed = Date.parse('2026-12-06T08:33:28.000Z');
    const rule = onceRule();
    expect(runPass(dir, rule, [tokens(reset)], passed).reports).toEqual([]);
    const next = '2026-12-13 16:33:28';
    expect(runPass(dir, rule, [tokens(next)], passed + STEP).reports.map((report) => report.text))
      .toEqual([
        `worker (zai) is out of tokens, holding a task, resets at ${next}`,
        `worker (zai) is out of tokens, holding a task, resets at ${next}`,
      ]);
  });
});

describe('a quota wall is reported once', () => {
  test('two seats on the same wall across ten passes, one flickering to working, are told once each', () => {
    const dir = watchDir();
    const rule = onceRule();
    const told: Report[] = [];
    for (let at = 0; at < 10; at += 1) {
      // Every third pass reads the second seat working for a moment: the check's key drops.
      const second = at % 3 === 1 ? wall('seat-b', undefined, true) : wall('seat-b');
      told.push(...quota(runPass(dir, rule, [wall('seat-a'), second], T0 + at * STEP).reports));
    }
    expect(told.map((report) => `${report.to}: ${report.text}`)).toEqual([
      `operator: seat-a ${REASON}, resets at 2026-11-29 16:33:28`,
      `owner: seat-a ${REASON}, resets at 2026-11-29 16:33:28`,
      `entity: seat-a ${REASON}, resets at 2026-11-29 16:33:28`,
      `operator: seat-b ${REASON}, resets at 2026-11-29 16:33:28`,
      `owner: seat-b ${REASON}, resets at 2026-11-29 16:33:28`,
      `entity: seat-b ${REASON}, resets at 2026-11-29 16:33:28`,
    ]);
  });

  test('a daemon restart between passes repeats nothing', () => {
    const dir = watchDir();
    expect(quota(runPass(dir, onceRule(), [wall('seat-a')], T0).reports)).toHaveLength(3);
    // A new process: the once-rule's memory is empty, the ledger on disk is not.
    expect(quota(runPass(dir, onceRule(), [wall('seat-a')], T0 + STEP).reports)).toEqual([]);
    expect(readBlockingLedger(dir).sessions.s?.['seat-a']?.condition).toBe(`seat-a ${REASON}, resets at 2026-11-29 16:33:28`);
  });

  test('a new reset time is a new notice', () => {
    const dir = watchDir();
    const rule = onceRule();
    expect(quota(runPass(dir, rule, [wall('seat-a')], T0).reports)).toHaveLength(3);
    const next = quota(runPass(dir, onceRule(), [wall('seat-a', '2026-12-06 16:33:28')], T0 + STEP).reports);
    expect(next.map((report) => report.text)).toEqual([
      `seat-a ${REASON}, resets at 2026-12-06 16:33:28`,
      `seat-a ${REASON}, resets at 2026-12-06 16:33:28`,
      `seat-a ${REASON}, resets at 2026-12-06 16:33:28`,
    ]);
  });

  test('the seat back at work is told once, after a confirmed stretch, and a flicker is not it', () => {
    const dir = watchDir();
    const rule = onceRule();
    runPass(dir, rule, [wall('seat-a')], T0);
    // A moment of work, then the wall again: no recovery.
    expect(quota(runPass(dir, rule, [busy('seat-a')], T0 + STEP).reports)).toEqual([]);
    expect(quota(runPass(dir, rule, [wall('seat-a')], T0 + 2 * STEP).reports)).toEqual([]);
    const after: Report[] = [];
    for (let at = 3; at < 10; at += 1) after.push(...quota(runPass(dir, rule, [busy('seat-a')], T0 + at * STEP).reports));
    expect(after).toEqual([{ key: 'rate-limit-cleared:seat-a', text: 'seat-a is working again', to: 'operator' }]);
    expect(CLEAR_CONFIRM_MS).toBeLessThanOrEqual(6 * STEP);
    expect(readBlockingLedger(dir).sessions.s).toBeUndefined();
    // The working-again report is the bus's own unblocked event, routed to the lead.
    const event = watchReportEvent(after[0]!, 's', '2026-11-28T18:05:00.000Z');
    expect(event?.kind).toBe('seat.unblocked');
    expect(event?.seat).toBe('seat-a');
    expect(event?.reason).toBe('seat-a is working again');
  });

  test('herdr working over the wall for minutes is no recovery, and the wall is not told again', () => {
    const dir = watchDir();
    const rule = onceRule();
    const told: Report[] = [];
    told.push(...quota(runPass(dir, rule, [wall('seat-a'), wall('seat-b')], T0).reports));
    // Herdr says working for four minutes while both screens still show the wall: the check
    // stays quiet and drops its key; the ledger must hold.
    for (let at = 1; at <= 8; at += 1) {
      told.push(...quota(runPass(dir, rule, [wall('seat-a', undefined, true), wall('seat-b', undefined, true)], T0 + at * STEP).reports));
    }
    told.push(...quota(runPass(dir, rule, [wall('seat-a'), wall('seat-b')], T0 + 9 * STEP).reports));
    expect(told.map((report) => report.key)).toEqual([
      'rate-limit:seat-a', 'rate-limit:seat-a:owner', 'rate-limit:seat-a:entity',
      'rate-limit:seat-b', 'rate-limit:seat-b:owner', 'rate-limit:seat-b:entity',
    ]);
    expect(readBlockingLedger(dir).sessions.s?.['seat-a']).toBeDefined();
  });

  test('herdr working alone over a screen without the wall is no recovery either', () => {
    const dir = watchDir();
    runPass(dir, onceRule(), [wall('seat-a')], T0);
    const herdrOnly = { ...idle('seat-a'), working: true, screen: { kind: 'unknown' } as unknown as Screen } as SeatObservation;
    for (let at = 1; at <= 8; at += 1) expect(quota(runPass(dir, onceRule(), [herdrOnly], T0 + at * STEP).reports)).toEqual([]);
  });

  test('a turn seen running and finished at a clean prompt ends the wall at once', () => {
    const dir = watchDir();
    const rule = onceRule();
    runPass(dir, rule, [wall('seat-a')], T0);
    expect(quota(runPass(dir, rule, [busy('seat-a')], T0 + 10_000).reports)).toEqual([]);
    expect(quota(runPass(dir, rule, [idle('seat-a')], T0 + 20_000).reports).map((report) => report.text)).toEqual(['seat-a is working again']);
    // A clean prompt with no turn seen first is no evidence.
    const other = watchDir();
    runPass(other, onceRule(), [wall('seat-a')], T0);
    expect(quota(runPass(other, onceRule(), [idle('seat-a')], T0 + 10_000).reports)).toEqual([]);
  });

  test('a wall that still holds is logged at most once an hour, however often the check repeats it', () => {
    const dir = watchDir();
    const logs: string[] = [];
    // The worst case seen live: the check's key drops before every pass, so each one repeats it.
    for (let at = 0; at <= 12; at += 1) {
      const fold = runPass(dir, onceRule(), [wall('seat-a')], T0 + at * 10 * 60_000);
      expect(quota(fold.reports)).toHaveLength(at === 0 ? 3 : 0);
      logs.push(...fold.logs);
    }
    expect(logs).toHaveLength(Math.floor((12 * 10 * 60_000) / STILL_HOLDS_MS));
    expect(logs[0]).toContain('still holds since 18:00Z');
  });

  test('a wall refused again after its reset is told once more, for that wake, and its first reading stands', () => {
    const dir = watchDir();
    const rule = onceRule();
    runPass(dir, rule, [wall('seat-a')], T0);
    const again = (woken: number, at: number) => {
      const reports = providerError.run(wall('seat-a'), rule.ctx);
      rule.finish();
      return applyBlockingNotices(dir, { session: 's', reports, seats: [blockingSeatOf(wall('seat-a'), new Set())], now: at, raised: new Map([['seat-a', woken]]) }).reports;
    };
    const told = again(T0 + 5 * STEP, T0 + 10 * STEP);
    expect(told.map((report) => `${report.to}: ${report.text}`)).toEqual([
      `operator: seat-a ${REASON}, resets at 2026-11-29 16:33:28 (refused again after that reset: a wake ran and the limit still stands)`,
      `owner: seat-a ${REASON}, resets at 2026-11-29 16:33:28 (refused again after that reset: a wake ran and the limit still stands)`,
    ]);
    expect(again(T0 + 5 * STEP, T0 + 11 * STEP)).toEqual([]);
    expect(readBlockingLedger(dir).sessions.s?.['seat-a']?.since).toBe(T0);
  });

  test('a wall read again after a clean prompt is another wall: it owes nothing to the spent wake, and is told by no second notice', () => {
    const dir = watchDir();
    const rule = onceRule();
    runPass(dir, rule, [wall('seat-a', '5h')], T0);
    // A fast recovery: no turn is seen, only the prompt without the wall.
    expect(quota(runPass(dir, rule, [idle('seat-a')], T0 + STEP).reports)).toEqual([]);
    const again = applyBlockingNotices(dir, {
      session: 's', reports: providerError.run(wall('seat-a', '5h'), onceRule().ctx), seats: [blockingSeatOf(wall('seat-a', '5h'), new Set())],
      now: T0 + 2 * STEP, raised: new Map([['seat-a', T0]]),
    });
    expect(again.reports).toEqual([]);
    runPass(dir, rule, [wall('seat-a', '5h')], T0 + 3 * STEP);
    expect(readBlockingLedger(dir).sessions.s?.['seat-a']).toMatchObject({ since: T0, wallSince: T0 + 2 * STEP });
    const reading = limitContextOf(dir, 's', 'seat-a', T0 + 4 * STEP);
    expect(reading.seenAt?.('5h')).toBe(T0 + 2 * STEP);
    expect(wallOf({ kind: 'in', value: '5h' }, reading)).not.toBe(wallOf({ kind: 'in', value: '5h' }, { now: T0, seenAt: () => T0 }));
  });

  test('a turn over the wall, or a screen nothing places, opens no other wall', () => {
    const dir = watchDir();
    const rule = onceRule();
    runPass(dir, rule, [wall('seat-a', '5h')], T0);
    runPass(dir, rule, [{ ...idle('seat-a'), screen: { kind: 'unknown' } as Screen }], T0 + STEP);
    runPass(dir, rule, [wall('seat-a', '5h', true)], T0 + 2 * STEP);
    runPass(dir, rule, [wall('seat-a', '5h')], T0 + 3 * STEP);
    expect(readBlockingLedger(dir).sessions.s?.['seat-a']).not.toHaveProperty('wallSince');
  });

  test('a stopped seat drops its wall without a notice, and other reports pass untouched', () => {
    const dir = watchDir();
    runPass(dir, onceRule(), [wall('seat-a')], T0);
    const stopped = { ...busy('seat-a'), stopped: true } as SeatObservation;
    const other: Report = { key: 'blocked:seat-a', text: 'seat-a is blocked', to: 'operator' };
    const fold = applyBlockingNotices(dir, { session: 's', reports: [other], seats: [blockingSeatOf(stopped, new Set())], now: T0 + STEP });
    expect(fold.reports).toEqual([other]);
    expect(readBlockingLedger(dir).sessions.s).toBeUndefined();
  });
});

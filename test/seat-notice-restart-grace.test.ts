// floor/teamcli#767: after a daemon/watch restart, hold "lead cannot be reached" escalation to
// the main orchestrator during POST_RESTART_LEAD_GRACE_MS (120 s) so live leads reconnecting
// their channel/bus routes are not falsely escalated.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { POST_RESTART_LEAD_GRACE_MS, runSeatNotices, type NoticeTarget } from '../src/watch/seat-notice.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import type { Screen } from '../src/watch/screen.ts';
import { fixtureBase } from './helpers.ts';

const base = realpathSync(fixtureBase('.seat-notice-grace-'));
let serial = 0;
const fresh = (label: string): string => {
  const dir = join(base, `${label}-${serial++}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
afterAll(() => rmSync(base, { recursive: true, force: true }));

function makeSeat(name: string, patch: Partial<SeatObservation> & { kind?: Screen['kind'] } = {}): SeatObservation {
  const { kind, ...rest } = patch;
  return {
    name, seat: { cli: 'claude-code', model: 'm', version: '1', display: name }, rule: undefined, agent: undefined, herdr: true,
    screen: { kind: kind ?? 'idle' } as Screen, cli: 'claude-code', vendor: 'anthropic', account: 'v', quota: [], identity: 'same', launcher: false, continuity: 'other',
    running: true, recorded: 'ready', quiet: true, working: false, prompt: false, lead: false, parked: false, stopped: false, attention: null,
    dialogText: null, model: null, history: { lastWorking: undefined, idleSince: undefined }, queued: false,
    ...rest,
  } as SeatObservation;
}

function stuckWorker(): SeatObservation {
  return makeSeat('builder', { kind: 'login' });
}

function liveLead(): SeatObservation {
  return makeSeat('orchestrator', { working: true, quiet: false, kind: 'working', lead: true });
}

describe('seat-notice post-restart grace window (#767)', () => {
  test('does not escalate to main orchestrator during grace window, then escalates after grace expires', async () => {
    const dir = fresh('escalate-after-grace');
    const root = dir;
    const mainTarget: NoticeTarget = { root: join(base, 'floor'), session: 'floor', seat: 'zseat' };
    const sentTo: Array<{ seat: string; body: string }> = [];
    const t0 = 1_700_000_000_000;
    const restartedAt = t0 + 300_000;

    const pass = (now: number, leadOk: boolean) => runSeatNotices({
      dir,
      root,
      session: 'material',
      project: 'material',
      lead: 'orchestrator',
      observations: [liveLead(), stuckWorker()],
      nativeWorking: new Set(),
      now,
      restartedAt,
      delayOf: () => 10_000,
      history: () => [],
      main: () => mainTarget,
      send: async (target, body) => {
        sentTo.push({ seat: target.seat, body });
        if (target.seat === 'orchestrator') return { ok: leadOk, text: leadOk ? 'ok' : 'no live route' };
        return { ok: true, text: 'ok' };
      },
      log: () => {},
    });

    // Seed stuck state at t0
    await pass(t0, false);
    // Notice is due at t0 + 70_000 (10s after restart — well inside 120s grace window)
    sentTo.length = 0;
    await pass(restartedAt + 10_000, false);
    // Tried local lead, did NOT escalate to zseat during grace window
    expect(sentTo.some((s) => s.seat === 'orchestrator')).toBe(true);
    expect(sentTo.some((s) => s.seat === 'zseat')).toBe(false);

    // After grace window expires (restartedAt + POST_RESTART_LEAD_GRACE_MS + 5s), still unreachable -> escalates to zseat
    sentTo.length = 0;
    await pass(restartedAt + POST_RESTART_LEAD_GRACE_MS + 5_000, false);
    expect(sentTo.some((s) => s.seat === 'zseat' && s.body.includes('cannot be reached'))).toBe(true);
  });

  test('delivers to local lead on retry during grace window without ever escalating to main', async () => {
    const dir = fresh('recover-in-grace');
    const root = dir;
    const mainTarget: NoticeTarget = { root: join(base, 'floor'), session: 'floor', seat: 'zseat' };
    const sentTo: Array<{ seat: string; body: string }> = [];
    const t0 = 1_700_000_000_000;
    const restartedAt = t0 + 300_000;

    const pass = (now: number, leadOk: boolean) => runSeatNotices({
      dir,
      root,
      session: 'material',
      project: 'material',
      lead: 'orchestrator',
      observations: [liveLead(), stuckWorker()],
      nativeWorking: new Set(),
      now,
      restartedAt,
      delayOf: () => 10_000,
      history: () => [],
      main: () => mainTarget,
      send: async (target, body) => {
        sentTo.push({ seat: target.seat, body });
        if (target.seat === 'orchestrator') return { ok: leadOk, text: leadOk ? 'ok' : 'no live route' };
        return { ok: true, text: 'ok' };
      },
      log: () => {},
    });

    await pass(t0, false);
    sentTo.length = 0;
    await pass(restartedAt + 10_000, false);
    expect(sentTo.some((s) => s.seat === 'zseat')).toBe(false);

    // Lead route returns at restartedAt + 40_000 -> delivered to local lead, never escalated
    sentTo.length = 0;
    await pass(restartedAt + 40_000, true);
    expect(sentTo.some((s) => s.seat === 'orchestrator')).toBe(true);
    expect(sentTo.some((s) => s.seat === 'zseat')).toBe(false);
  });

  test('deterministic notice id collision on the same lead counts as delivered and never escalates (#771)', async () => {
    const dir = fresh('id-collision');
    const root = dir;
    const mainTarget: NoticeTarget = { root: join(base, 'floor'), session: 'floor', seat: 'zseat' };
    const sentTo: Array<{ seat: string; body: string }> = [];
    const t0 = 1_700_000_000_000;

    const pass = (now: number) => runSeatNotices({
      dir,
      root,
      session: 'material',
      project: 'material',
      lead: 'orchestrator',
      observations: [liveLead(), stuckWorker()],
      nativeWorking: new Set(),
      now,
      delayOf: () => 10_000,
      history: () => [],
      main: () => mainTarget,
      send: async (target, body) => {
        sentTo.push({ seat: target.seat, body });
        if (target.seat === 'orchestrator') {
          return { ok: false, text: 'team send: refused: orchestrator: the record could not be written (a different record already holds that id); nothing was sent' };
        }
        return { ok: true, text: 'ok' };
      },
      log: () => {},
    });

    await pass(t0);
    sentTo.length = 0;
    await pass(t0 + 300_000);
    // Counted as delivered to local lead; never escalated to zseat
    expect(sentTo.some((s) => s.seat === 'orchestrator')).toBe(true);
    expect(sentTo.some((s) => s.seat === 'zseat')).toBe(false);
    // Marked told so next pass does not resend or escalate
    sentTo.length = 0;
    await pass(t0 + 360_000);
    expect(sentTo).toHaveLength(0);
  });

  test('non-reachability refusal does not escalate as cannot-be-reached (#771)', async () => {
    const dir = fresh('non-reachability');
    const root = dir;
    const mainTarget: NoticeTarget = { root: join(base, 'floor'), session: 'floor', seat: 'zseat' };
    const sentTo: Array<{ seat: string; body: string }> = [];
    const t0 = 1_700_000_000_000;

    const pass = (now: number) => runSeatNotices({
      dir,
      root,
      session: 'material',
      project: 'material',
      lead: 'orchestrator',
      observations: [liveLead(), stuckWorker()],
      nativeWorking: new Set(),
      now,
      delayOf: () => 10_000,
      history: () => [],
      main: () => mainTarget,
      send: async (target, body) => {
        sentTo.push({ seat: target.seat, body });
        if (target.seat === 'orchestrator') return { ok: false, text: 'team send: refused: unexpected write lock error' };
        return { ok: true, text: 'ok' };
      },
      log: () => {},
    });

    await pass(t0);
    sentTo.length = 0;
    await pass(t0 + 300_000);
    expect(sentTo.some((s) => s.seat === 'orchestrator')).toBe(true);
    expect(sentTo.some((s) => s.seat === 'zseat')).toBe(false);
  });
});

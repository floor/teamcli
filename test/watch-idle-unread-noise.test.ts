import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVENT_THRESHOLDS } from '../src/policy/events.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { RUNTIME_FROM, RUNTIME_RULE } from '../src/send/endpoint-notice.ts';
import { SEAT_STATUS_RULE } from '../src/send/main-pane-fallback.ts';
import { signReceiptPayload, signRecord, writeReceipt, type RecordPayload } from '../src/send/record.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import type { Screen } from '../src/watch/screen.ts';
import { directUnreadSummary, isIdleByDesignRole, isTestTeamName, runSeatNotices, type NoticeTarget } from '../src/watch/seat-notice.ts';

let base: string;
let root: string;
let dir: string;
let home: string;
let mainRoot: string;

const BOUND_MS = EVENT_THRESHOLDS.held_threshold_seconds * 1000;
const SESSION = 'floor-work';

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'watch-idle-unread-noise-')));
  home = join(base, 'home');
  root = join(base, 'floor-work');
  dir = join(root, '.agents');
  mainRoot = join(base, 'floor-main');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(mainRoot, '.agents'), { recursive: true });
  messageKeyOf(home);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function writeSignedDrop(
  seat: string,
  id: string,
  patch: Partial<RecordPayload>,
): RecordPayload {
  const dropDir = seatMailDirIn(dir, SESSION, seat);
  const folder = seatMailDirIn(dir, SESSION, seat, 'stamped');
  mkdirSync(dropDir, { recursive: true });
  mkdirSync(folder, { recursive: true });
  const payload: RecordPayload = {
    kind: 'message',
    id,
    to: 'operator',
    to_id: null,
    root,
    session: SESSION,
    at: '2026-12-13T01:00:00.000Z',
    body: 'hello',
    from: 'lead',
    from_id: null,
    thread: id,
    rule: 'same team',
    ...patch,
  };
  const signed = signRecord(payload, home);
  writeFileSync(join(folder, id), `${JSON.stringify(signed, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(folder, `${id}.pending`), JSON.stringify({ from: payload.from, ts: payload.at }), { mode: 0o600 });
  return payload;
}

function idleSeat(name: string, patch: Partial<SeatObservation> & { kind?: Screen['kind'] } = {}): SeatObservation {
  const { kind, ...rest } = patch;
  return {
    name,
    seat: { cli: 'codex', model: 'GPT Sol', version: '6.1', display: name },
    rule: undefined,
    agent: undefined,
    herdr: true,
    screen: { kind: kind ?? 'idle' } as Screen,
    cli: 'codex',
    vendor: 'openai',
    account: 'openai',
    quota: [],
    identity: 'same',
    launcher: false,
    continuity: 'other',
    running: true,
    recorded: 'ready',
    quiet: true,
    working: false,
    prompt: false,
    lead: false,
    parked: false,
    stopped: false,
    attention: null,
    dialogText: null,
    model: null,
    history: { lastWorking: undefined, idleSince: undefined },
    queued: false,
    ...rest,
  } as SeatObservation;
}

describe('directUnreadSummary filters receipts, handled drops, daemon notices, and broadcasts', () => {
  test('answered/read/acked/cleared drops and their receipt files count as 0', () => {
    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    const id3 = '33333333-3333-4333-8333-333333333333';
    const id4 = '34444444-4444-4444-8444-444444444444';
    writeSignedDrop('operator', id1, { to: 'operator' });
    writeSignedDrop('operator', id2, { to: 'operator' });
    writeSignedDrop('operator', id3, { to: 'operator' });
    writeSignedDrop('operator', id4, { to: 'operator' });
    const folder = seatMailDirIn(dir, SESSION, 'operator', 'stamped');
    writeReceipt(folder, signReceiptPayload({ kind: 'receipt', id: id1, status: 'read', to: 'operator', root, session: SESSION, at: '2026-12-13T01:01:00.000Z' }, home), home);
    writeReceipt(folder, signReceiptPayload({ kind: 'receipt', id: id2, status: 'replied', to: 'operator', root, session: SESSION, at: '2026-12-13T01:02:00.000Z' }, home), home);
    writeReceipt(folder, signReceiptPayload({ kind: 'receipt', id: id3, status: 'read', read_by: 'ack', to: 'operator', root, session: SESSION, at: '2026-12-13T01:03:00.000Z' }, home), home);
    writeReceipt(folder, signReceiptPayload({ kind: 'receipt', id: id4, status: 'read', read_by: 'lead:lead', to: 'operator', root, session: SESSION, at: '2026-12-13T01:04:00.000Z' }, home), home);

    expect(directUnreadSummary({ dir, root, home, session: SESSION, seat: 'operator', lead: 'lead' })).toBeNull();
  });

  test('daemon/runtime notices and broadcasts are excluded; direct mail to the seat is counted', () => {
    writeSignedDrop('operator', '44444444-4444-4444-8444-444444444444', {
      to: 'operator', from: 'daemon', from_id: null, rule: SEAT_STATUS_RULE,
    });
    writeSignedDrop('operator', '55555555-5555-4555-8555-555555555555', {
      to: 'operator', from: RUNTIME_FROM, from_id: null, rule: RUNTIME_RULE,
    });
    writeSignedDrop('operator', '66666666-6666-4666-8666-666666666666', {
      to: 'operator', from: 'lead', rule: 'team broadcast',
    });

    expect(directUnreadSummary({ dir, root, home, session: SESSION, seat: 'operator', lead: 'lead' })).toBeNull();

    const directAt = '2026-12-13T01:05:00.000Z';
    writeSignedDrop('operator', '77777777-7777-4777-8777-777777777777', {
      to: 'operator', from: 'lead', rule: 'same team', at: directAt,
    });
    expect(directUnreadSummary({ dir, root, home, session: SESSION, seat: 'operator', lead: 'lead' })).toEqual({
      count: 1,
      oldestMs: Date.parse(directAt),
    });
  });
});

describe('idle-unread noise suppression and daily digest', () => {
  test('skips parked seats, standby seats, working builders, and test teams', async () => {
    const t0 = Date.parse('2026-12-13T01:00:00Z');
    const sent: { target: NoticeTarget; body: string; id: string }[] = [];
    const mainTarget: NoticeTarget = { root: mainRoot, session: 'main', seat: 'coord' };

    const runPass = (project: string, observations: SeatObservation[], now: number, roles: Record<string, string> = {}) =>
      runSeatNotices({
        dir, root, session: SESSION, project, lead: 'lead',
        observations,
        nativeWorking: new Set<string>(),
        launchOf: () => t0 - 600_000,
        delayOf: () => 10_000,
        history: () => [],
        leaseOf: () => null,
        main: () => mainTarget,
        unreadOf: (seat) => (seat === 'lead' ? null : { count: 152, oldestMs: t0 }),
        seatRole: (seat) => roles[seat],
        send: async (target, body, id) => { sent.push({ target, body, id }); return { ok: true, text: 'delivered' }; },
        log: () => {},
        now,
      });

    // Parked, standby, and working seats on a production team -> 0 idle-unread alerts.
    const seats = [
      idleSeat('lead', { lead: true }),
      idleSeat('parked-1', { parked: true }),
      idleSeat('standby-1'),
      idleSeat('builder-1', { working: true, quiet: false, kind: 'working' }),
    ];
    await runPass('floor-prod', seats, t0, { 'standby-1': 'standby', 'builder-1': 'builder' });
    await runPass('floor-prod', seats, t0 + BOUND_MS + 60_000, { 'standby-1': 'standby', 'builder-1': 'builder' });
    expect(sent.filter((s) => s.body.includes('unread'))).toHaveLength(0);

    // Test team (teamtest) with an idle builder and 152 unread -> 0 idle-unread alerts.
    expect(isTestTeamName('teamtest')).toBe(true);
    expect(isTestTeamName('demo-test')).toBe(true);
    expect(isTestTeamName('floor-prod')).toBe(false);
    const testTeamSeats = [idleSeat('lead', { lead: true }), idleSeat('worker-1')];
    await runPass('teamtest', testTeamSeats, t0, { 'worker-1': 'builder' });
    await runPass('teamtest', testTeamSeats, t0 + BOUND_MS + 60_000, { 'worker-1': 'builder' });
    expect(sent.filter((s) => s.body.includes('unread'))).toHaveLength(0);
  });

  test('seats idle by design (testers/reviewers) produce one digest per lead per day instead of per-seat alerts', async () => {
    expect(isIdleByDesignRole('tester')).toBe(true);
    expect(isIdleByDesignRole('reviewer')).toBe(true);
    expect(isIdleByDesignRole('builder')).toBe(false);

    const day1 = Date.parse('2026-12-13T01:00:00Z');
    const day2 = Date.parse('2026-12-14T02:00:00Z');
    const sent: { target: NoticeTarget; body: string; id: string }[] = [];
    const mainTarget: NoticeTarget = { root: mainRoot, session: 'main', seat: 'coord' };
    const roles: Record<string, string> = { 'tester-1': 'tester', 'tester-2': 'tester', 'reviewer-1': 'reviewer' };
    const counts: Record<string, number> = { 'tester-1': 3, 'tester-2': 8 };

    const runAt = (now: number, seats: SeatObservation[]) =>
      runSeatNotices({
        dir, root, session: SESSION, project: 'floor-prod', lead: 'lead',
        observations: seats,
        nativeWorking: new Set<string>(),
        launchOf: () => day1 - 600_000,
        delayOf: () => 10_000,
        history: () => [],
        leaseOf: () => null,
        main: () => mainTarget,
        unreadOf: (seat) => (counts[seat] ? { count: counts[seat]!, oldestMs: day1 } : null),
        seatRole: (seat) => roles[seat],
        send: async (target, body, id) => { sent.push({ target, body, id }); return { ok: true, text: 'delivered' }; },
        log: () => {},
        now,
      });

    const twoTesters = [idleSeat('lead', { lead: true }), idleSeat('tester-1'), idleSeat('tester-2')];
    await runAt(day1, twoTesters);
    await runAt(day1 + BOUND_MS + 5_000, twoTesters);

    // Exactly ONE digest to lead naming both testers, NOT two per-seat stuck alerts.
    const digests1 = sent.filter((s) => s.target.seat === 'lead' && s.body.includes('unread'));
    expect(digests1).toHaveLength(1);
    expect(digests1[0]!.body).toContain('tester-1');
    expect(digests1[0]!.body).toContain('tester-2');
    expect(digests1[0]!.body).not.toContain('may be stuck');

    // A third idle-by-design seat becoming overdue later the SAME day produces no second digest.
    counts['reviewer-1'] = 4;
    const threeSeats = [...twoTesters, idleSeat('reviewer-1')];
    await runAt(day1 + BOUND_MS + 3_600_000, threeSeats);
    await runAt(day1 + BOUND_MS + 3_600_000 + BOUND_MS + 5_000, threeSeats);
    expect(sent.filter((s) => s.target.seat === 'lead' && s.body.includes('unread'))).toHaveLength(1);

    // Next UTC day: one new daily digest is sent.
    await runAt(day2, threeSeats);
    expect(sent.filter((s) => s.target.seat === 'lead' && s.body.includes('unread'))).toHaveLength(2);
  });

  test('dead-connection alert and lead-down alert stay unchanged even on a test team or idle-by-design seat', async () => {
    const t0 = Date.parse('2026-12-13T01:00:00Z');
    const sent: { target: NoticeTarget; body: string; id: string }[] = [];
    const mainTarget: NoticeTarget = { root: mainRoot, session: 'main', seat: 'coord' };

    const seats = [
      idleSeat('lead', { lead: true, running: false, quiet: false }),
      idleSeat('tester-1', { screen: { kind: 'dead connection', line: 'Reconnect failed', action: 'alert' } as Screen }),
    ];
    const runAt = (now: number) =>
      runSeatNotices({
        dir, root, session: SESSION, project: 'teamtest', lead: 'lead',
        observations: seats,
        nativeWorking: new Set<string>(),
        launchOf: () => t0 - 600_000,
        delayOf: () => 10_000,
        history: () => [],
        leaseOf: () => null,
        main: () => mainTarget,
        unreadOf: () => ({ count: 5, oldestMs: t0 }),
        seatRole: (seat) => (seat === 'tester-1' ? 'tester' : 'lead'),
        send: async (target, body, id) => { sent.push({ target, body, id }); return { ok: true, text: 'delivered' }; },
        log: () => {},
        now,
      });

    await runAt(t0);
    await runAt(t0 + 15_000);
    expect(sent.some((s) => s.target.seat === 'coord' && s.body.includes('CLI has exited'))).toBe(true);
    expect(sent.some((s) => s.body.includes('dead connection'))).toBe(true);
  });
});

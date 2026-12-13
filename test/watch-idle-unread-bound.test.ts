import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVENT_THRESHOLDS } from '../src/policy/events.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import type { Screen } from '../src/watch/screen.ts';
import { runSeatNotices, type NoticeTarget } from '../src/watch/seat-notice.ts';

let base: string;
let root: string;
let dir: string;
let mainRoot: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'watch-idle-unread-')));
  root = join(base, 'conformance');
  dir = join(root, '.agents');
  mainRoot = join(base, 'floor');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(mainRoot, '.agents'), { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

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

const BOUND_MS = EVENT_THRESHOLDS.held_threshold_seconds * 1000;

describe('generic idle-with-unread-mail bound', () => {
  test('reports a seat idle with unread mail past the bound once per episode, naming seat, duration, and unread count', async () => {
    const t0 = Date.parse('2026-12-13T01:00:00Z');
    const sent: { target: NoticeTarget; body: string; id: string }[] = [];
    const mainTarget: NoticeTarget = { root: mainRoot, session: 'main', seat: 'coord' };

    const runAt = (now: number, unreadCount = 3, working = false) =>
      runSeatNotices({
        dir,
        root,
        session: 'conformance',
        project: 'conformance',
        lead: 'lead',
        observations: [
          idleSeat('lead', { lead: true }),
          idleSeat('writer-1', working ? { working: true, quiet: false, kind: 'working' } : {}),
        ],
        nativeWorking: new Set<string>(),
        launchOf: () => t0 - 600_000,
        delayOf: () => 10_000,
        history: () => [],
        leaseOf: () => null,
        main: () => mainTarget,
        unreadOf: (seat) => (seat === 'writer-1' && unreadCount > 0 ? { count: unreadCount, oldestMs: t0 } : null),
        send: async (target, body, id) => {
          sent.push({ target, body, id });
          return { ok: true, text: 'delivered' };
        },
        log: () => {},
        now,
      });

    // Before bound: no idle-unread alert yet.
    await runAt(t0);
    await runAt(t0 + BOUND_MS - 1_000);
    expect(sent.filter((s) => s.body.includes('unread'))).toHaveLength(0);

    // At bound: reported once to lead naming seat, duration, and unread count.
    await runAt(t0 + BOUND_MS);
    const alerts = sent.filter((s) => s.body.includes('unread'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.target.seat).toBe('lead');
    expect(alerts[0]!.body).toContain('writer-1');
    expect(alerts[0]!.body).toContain('3 unread');
    expect(alerts[0]!.body).toContain('10 min');

    // Subsequent passes for the same episode do NOT repeat the alert.
    await runAt(t0 + BOUND_MS + 60_000);
    await runAt(t0 + BOUND_MS + 120_000);
    expect(sent.filter((s) => s.body.includes('unread'))).toHaveLength(1);

    // Once unread clears and a new episode begins past the bound, it reports again.
    await runAt(t0 + BOUND_MS + 180_000, 0);
    await runAt(t0 + BOUND_MS + 240_000, 2);
    await runAt(t0 + BOUND_MS * 2 + 240_000, 2);
    expect(sent.filter((s) => s.body.includes('unread'))).toHaveLength(2);
  });

  test('escalates idle-with-unread-mail alert to entity coordinator when team lead is down, keeping lead attempt', async () => {
    const t0 = Date.parse('2026-12-13T01:00:00Z');
    const sent: { target: NoticeTarget; body: string; id: string }[] = [];
    const mainTarget: NoticeTarget = { root: mainRoot, session: 'main', seat: 'coord' };

    const runAt = (now: number) =>
      runSeatNotices({
        dir,
        root,
        session: 'conformance',
        project: 'conformance',
        lead: 'lead',
        observations: [
          idleSeat('lead', { lead: true }),
          idleSeat('writer-1'),
        ],
        nativeWorking: new Set<string>(),
        launchOf: () => t0 - 600_000,
        delayOf: () => 10_000,
        history: () => [],
        leaseOf: () => null,
        main: () => mainTarget,
        unreadOf: (seat) => (seat === 'writer-1' ? { count: 2, oldestMs: t0 } : null),
        send: async (target, body, id) => {
          sent.push({ target, body, id });
          if (target.seat === 'lead') return { ok: false, text: 'no CLI' };
          return { ok: true, text: 'delivered' };
        },
        log: () => {},
        now,
      });

    await runAt(t0);
    await runAt(t0 + BOUND_MS);
    await runAt(t0 + BOUND_MS + 60_000);

    // Lead attempt was made (inbox copy preserved).
    expect(sent.some((s) => s.target.seat === 'lead' && s.body.includes('writer-1') && s.body.includes('2 unread'))).toBe(true);
    // Coordinator received exactly 1 escalated alert.
    const coordAlerts = sent.filter((s) => s.target.seat === 'coord' && s.body.includes('writer-1') && s.body.includes('2 unread'));
    expect(coordAlerts).toHaveLength(1);
    expect(coordAlerts[0]!.body).toContain('Team conformance');
  });

  test('reports a lead seat itself stuck idle with unread mail directly to the entity coordinator', async () => {
    const t0 = Date.parse('2026-12-13T01:00:00Z');
    const sent: { target: NoticeTarget; body: string; id: string }[] = [];
    const mainTarget: NoticeTarget = { root: mainRoot, session: 'main', seat: 'coord' };

    const runAt = (now: number) =>
      runSeatNotices({
        dir,
        root,
        session: 'conformance',
        project: 'conformance',
        lead: 'lead',
        observations: [idleSeat('lead', { lead: true })],
        nativeWorking: new Set<string>(),
        launchOf: () => t0 - 600_000,
        delayOf: () => 10_000,
        history: () => [],
        leaseOf: () => null,
        main: () => mainTarget,
        unreadOf: (seat) => (seat === 'lead' ? { count: 4, oldestMs: t0 } : null),
        send: async (target, body, id) => {
          sent.push({ target, body, id });
          return { ok: true, text: 'delivered' };
        },
        log: () => {},
        now,
      });

    await runAt(t0);
    await runAt(t0 + BOUND_MS);
    await runAt(t0 + BOUND_MS + 60_000);

    const coordAlerts = sent.filter((s) => s.target.seat === 'coord' && s.body.includes('lead') && s.body.includes('4 unread'));
    expect(coordAlerts).toHaveLength(1);
    expect(coordAlerts[0]!.body).toContain('10 min');
    // Never sends a lead's own stuck alert only to the lead itself.
    expect(sent.filter((s) => s.target.seat === 'lead')).toHaveLength(0);
  });
});

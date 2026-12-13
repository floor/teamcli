import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendHostedBlockedEpisodes } from '../src/commands/watch.ts';
import type { TeamFile } from '../src/file/types.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import { newMemory } from '../src/watch/pass.ts';
import type { Screen } from '../src/watch/screen.ts';
import { EXITED_CONFIRM_MS, runSeatNotices, type NoticeTarget } from '../src/watch/seat-notice.ts';

function seatObs(name: string, patch: Partial<SeatObservation> & { kind?: Screen['kind'] } = {}): SeatObservation {
  const { kind, ...rest } = patch;
  return {
    name,
    seat: { cli: 'claude-code', model: 'Claude Opus', version: '5.5', display: name },
    rule: undefined,
    agent: undefined,
    herdr: true,
    screen: { kind: kind ?? 'idle' } as Screen,
    cli: 'claude-code',
    vendor: 'anthropic',
    account: 'anthropic',
    quota: [],
    identity: 'same',
    launcher: false,
    continuity: 'other',
    running: false,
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

let base: string;
let root: string;
let dir: string;
let mainRoot: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'watch-lead-down-')));
  root = join(base, 'market');
  dir = join(root, '.agents');
  mainRoot = join(base, 'floor');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(mainRoot, '.agents'), { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('watch alerts escalate to entity coordinator when team lead is down', () => {
  test('runSeatNotices escalates to entity coordinator when lead delivery fails with "no CLI", keeping lead attempt', async () => {
    const t0 = Date.parse('2026-12-13T01:00:00Z');
    const sent: { target: NoticeTarget; body: string; id: string }[] = [];
    const mainTarget: NoticeTarget = { root: mainRoot, session: 'main', seat: 'coord' };
    const common = {
      dir,
      root,
      session: 'market',
      project: 'market',
      lead: 'lead',
      observations: [
        seatObs('lead', { lead: true, running: false, identity: 'gone' }),
        seatObs('writer-1', { running: false, identity: 'gone' }),
      ],
      nativeWorking: new Set<string>(),
      launchOf: () => t0 - 600_000,
      delayOf: () => 10_000,
      history: () => [],
      leaseOf: () => null,
      main: () => mainTarget,
      send: async (target: NoticeTarget, body: string, id: string) => {
        sent.push({ target, body, id });
        if (target.seat === 'lead') return { ok: false, text: 'no CLI' };
        return { ok: true, text: 'delivered' };
      },
      log: () => {},
    };

    // Pass 1: record stuck start.
    await runSeatNotices({ ...common, now: t0 });
    // Pass 2: after EXITED_CONFIRM_MS, alerts become due.
    await runSeatNotices({ ...common, now: t0 + EXITED_CONFIRM_MS + 1_000 });

    // Local lead delivery was attempted (so lead inbox copy is kept).
    expect(sent.some((s) => s.target.seat === 'lead' && s.body.includes('writer-1'))).toBe(true);
    // Entity coordinator received the escalated alert for writer-1.
    expect(
      sent.some((s) => s.target.seat === 'coord' && s.body.includes('Team market') && s.body.includes('writer-1')),
    ).toBe(true);
  });

  test('sendHostedBlockedEpisodes sends blocked-seat alert to entity coordinator when lead has no CLI, keeping lead inbox copy', async () => {
    const sent: { target: { root: string; session: string; seat: string }; body: string; id: string }[] = [];
    const memory = newMemory();
    memory.slots['seat-cant-work'] = { 'writer-1': { since: Date.parse('2026-12-13T01:00:00Z'), open: true } };
    const team = { project: 'market', orchestrator: 'lead', session: 'market', entity: 'acme' } as unknown as TeamFile;
    const reports = [{ key: 'cant-work:writer-1', text: 'writer-1: not delivered: no CLI', to: 'lead' }];

    await sendHostedBlockedEpisodes(
      join(base, 'home'),
      root,
      team,
      'market',
      reports,
      '2026-12-13T01:05:00.000Z',
      new Set(),
      memory,
      dir,
      () => new Date('2026-12-13T01:05:00.000Z'),
      () => null,
      () => true,
      {
        main: () => ({ root: mainRoot, session: 'main', seat: 'coord' }),
        send: async (target, body, id) => {
          sent.push({ target, body, id });
          if (target.seat === 'lead') return { ok: false, text: 'not delivered: no CLI (kept in inbox)' };
          return { ok: true, text: 'delivered' };
        },
      },
    );

    // Lead copy was written (kept in inbox).
    expect(sent.some((s) => s.target.seat === 'lead' && s.body.includes('writer-1'))).toBe(true);
    // Entity coordinator received the escalated alert.
    expect(
      sent.some((s) => s.target.seat === 'coord' && s.body.includes('Team market: its lead lead cannot be reached') && s.body.includes('writer-1')),
    ).toBe(true);
  });

  test('sendHostedBlockedEpisodes sends prompt alert to entity coordinator when lead is not running, keeping lead inbox copy', async () => {
    const sent: { target: { root: string; session: string; seat: string }; body: string; id: string }[] = [];
    const memory = newMemory();
    const team = { project: 'market', orchestrator: 'lead', session: 'market', entity: 'acme' } as unknown as TeamFile;
    const reports = [{ key: 'permission:writer-1', text: 'writer-1 is at a permission prompt', to: 'lead' }];

    await sendHostedBlockedEpisodes(
      join(base, 'home'),
      root,
      team,
      'market',
      reports,
      '2026-12-13T01:06:00.000Z',
      new Set(),
      memory,
      dir,
      () => new Date('2026-12-13T01:06:00.000Z'),
      () => 'Allow tool?',
      () => true,
      {
        main: () => ({ root: mainRoot, session: 'main', seat: 'coord' }),
        send: async (target, body, id) => {
          sent.push({ target, body, id });
          if (target.seat === 'lead') return { ok: false, text: 'not running; kept in inbox' };
          return { ok: true, text: 'delivered' };
        },
      },
    );

    expect(sent.some((s) => s.target.seat === 'lead' && s.body.includes('writer-1'))).toBe(true);
    expect(
      sent.some((s) => s.target.seat === 'coord' && s.body.includes('Team market: its lead lead cannot be reached') && s.body.includes('Allow tool?')),
    ).toBe(true);
  });

  test('sendHostedBlockedEpisodes does not escalate when lead is reachable, and does not self-escalate when lead is the entity coordinator', async () => {
    const sentOk: string[] = [];
    const team = { project: 'market', orchestrator: 'lead', session: 'market', entity: 'acme' } as unknown as TeamFile;
    const reports = [{ key: 'cant-work:writer-1', text: 'writer-1: not delivered: no CLI', to: 'lead' }];

    await sendHostedBlockedEpisodes(
      join(base, 'home'),
      root,
      team,
      'market',
      reports,
      '2026-12-13T01:07:00.000Z',
      new Set(),
      newMemory(),
      dir,
      () => new Date('2026-12-13T01:07:00.000Z'),
      () => null,
      () => true,
      {
        main: () => ({ root: mainRoot, session: 'main', seat: 'coord' }),
        send: async (target) => {
          sentOk.push(target.seat);
          return { ok: true, text: 'delivered' };
        },
      },
    );
    expect(sentOk).toEqual(['lead']);

    const sentSelf: string[] = [];
    await sendHostedBlockedEpisodes(
      join(base, 'home'),
      root,
      team,
      'market',
      reports,
      '2026-12-13T01:08:00.000Z',
      new Set(),
      newMemory(),
      dir,
      () => new Date('2026-12-13T01:08:00.000Z'),
      () => null,
      () => true,
      {
        main: () => ({ root, session: 'market', seat: 'lead' }),
        send: async (target) => {
          sentSelf.push(target.seat);
          return { ok: false, text: 'not delivered: no CLI' };
        },
      },
    );
    expect(sentSelf).toEqual(['lead']);
  });

  test('three watch passes for the same episode with a lead that has no pane send exactly one coordinator message', async () => {
    const sent: { seat: string; id: string }[] = [];
    const memory = newMemory();
    memory.slots['seat-cant-work'] = { 'writer-1': { since: Date.parse('2026-12-13T01:00:00Z'), open: true } };
    const team = { project: 'market', orchestrator: 'lead', session: 'market', entity: 'acme' } as unknown as TeamFile;
    const reports = [{ key: 'cant-work:writer-1', text: 'writer-1: not delivered: no CLI', to: 'lead' }];

    for (let pass = 0; pass < 3; pass += 1) {
      const ts = new Date(Date.parse('2026-12-13T01:05:00.000Z') + pass * 60_000).toISOString();
      await sendHostedBlockedEpisodes(
        join(base, 'home'),
        root,
        team,
        'market',
        reports,
        ts,
        new Set(),
        memory,
        dir,
        () => new Date(ts),
        () => null,
        () => true,
        {
          main: () => ({ root: mainRoot, session: 'main', seat: 'coord' }),
          send: async (target, _body, id) => {
            sent.push({ seat: target.seat, id });
            if (target.seat === 'lead') return { ok: false, text: 'no pane' };
            return { ok: true, text: 'delivered' };
          },
        },
      );
    }

    const coordMessages = sent.filter((s) => s.seat === 'coord');
    expect(coordMessages).toHaveLength(1);
    expect(sent.filter((s) => s.seat === 'lead').length).toBe(3);
  });
});

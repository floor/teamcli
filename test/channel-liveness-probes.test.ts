// Probes cost an idle seat a turn, so they happen only after a real boot or on an explicit
// `team queues prove`, and one listener takes one restore probe. Fixtures only: no live pane.
import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { runQueues } from '../src/commands/queues.ts';
import type { UpSources } from '../src/commands/up.ts';
import { BOOT_PROBE_MS, noteBootSeen, relaunchRestoredSeats } from '../src/launch/restore-relaunch.ts';
import { CHANNEL_IDLE_CONFIRM_MS, claimRestoreProbe } from '../src/queue/channel-liveness.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { testIo } from './helpers.ts';
import { cleanups, dropOf, FIRST, observe, pass, place, pushedMessage, SEAT, SECOND, SESSION, stampedOf, type Place } from './channel-liveness-fixtures.ts';

afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

describe('probes', () => {
  type SeatSpec = { name: string };
  const teamOf = (seats: SeatSpec[]) => ({
    project: 'proj', entity: null, orchestrator: 'lead', operator: 'lead', trust: [], machine: {},
    seats: seats.map((one) => ({ name: one.name, cli: 'claude-code', launch: 'claude', cwd: '.' })),
  }) as never;

  async function restorePass(at: Place, afterBoot: boolean, unprovenWord: 'unproven since launch' | 'channel withdrawn' | null): Promise<string[]> {
    const probes: string[] = [];
    await relaunchRestoredSeats({
      root: at.root, dir: at.dir, session: SESSION, team: teamOf([{ name: SEAT }, { name: 'lead' }]),
      sources: { home: at.home, now: () => new Date(), agents: () => [], sessionRunning: () => true } as unknown as UpSources,
      caller: { kind: 'owner' },
      deps: { restart: async () => 0, unproven: () => unprovenWord, probe: (seat) => { probes.push(seat); }, notify: () => true, afterBoot: async () => afterBoot },
    });
    return probes;
  }

  test('after a real boot each unproven Claude seat gets a probe, a withdrawn one too', async () => {
    const at = place();
    expect(await restorePass(at, true, 'unproven since launch')).toEqual([SEAT, 'lead']);
    expect(await restorePass(at, true, 'channel withdrawn')).toEqual([SEAT, 'lead']);
    expect(await restorePass(at, true, null)).toEqual([]);
  });

  test('a restore pass in the same boot probes nobody', async () => {
    const at = place();
    expect(await restorePass(at, false, 'unproven since launch')).toEqual([]);
  });

  test('the boot record: the first sight counts for nothing, a new boot counts inside its window', () => {
    const at = place();
    const t = Date.now();
    const boot = 'AAAAAAAA-0000-4000-8000-000000000001';
    const next = 'BBBBBBBB-0000-4000-8000-000000000002';
    expect(noteBootSeen(at.dir, boot, t)).toBe(false);
    expect(noteBootSeen(at.dir, boot, t + 1_000)).toBe(false);
    expect(noteBootSeen(at.dir, next, t + 2_000)).toBe(true);
    expect(noteBootSeen(at.dir, next, t + 2_000 + BOOT_PROBE_MS)).toBe(true);
    expect(noteBootSeen(at.dir, next, t + 2_001 + BOOT_PROBE_MS)).toBe(false);
    expect(noteBootSeen(at.dir, null, t)).toBe(false);
  });

  test('one listener takes one restore probe', () => {
    const at = place();
    expect(claimRestoreProbe(dropOf(at), at.key, Date.now())).toBe(true);
    expect(claimRestoreProbe(dropOf(at), at.key, Date.now())).toBe(false);
  });

  test('a later terminal-host generation probes a surviving listener once again', () => {
    const at = place();
    expect(claimRestoreProbe(dropOf(at), at.key, Date.now(), '1:2:3')).toBe(true);
    expect(claimRestoreProbe(dropOf(at), at.key, Date.now(), '1:2:3')).toBe(false);
    expect(claimRestoreProbe(dropOf(at), at.key, Date.now(), '1:2:4')).toBe(true);
    expect(claimRestoreProbe(dropOf(at), at.key, Date.now(), '1:2:4')).toBe(false);
  });

  test('normal running places no probe, whatever the watch reads', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32));
    pushedMessage(at, SECOND, 'b'.repeat(32));
    const before = readdirSync(stampedOf(at)).filter((name) => !name.startsWith('.')).sort();
    const t = Date.now();
    for (const offset of [0, 1, 2, 3]) await wakeUnreadDrops(pass(at, new Date(t + offset * CHANNEL_IDLE_CONFIRM_MS), []), { unreadAfter: 600 });
    const ids = readdirSync(stampedOf(at)).filter((name) => /^[0-9a-f-]{36}$/.test(name));
    expect(ids.sort()).toEqual(before.filter((name) => /^[0-9a-f-]{36}$/.test(name)));
  });

  test('team queues prove reaches a withdrawn seat even when its typed pointer works', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32));
    pushedMessage(at, SECOND, 'b'.repeat(32));
    const t = Date.now();
    await observe(at, t);
    await observe(at, t + CHANNEL_IDLE_CONFIRM_MS);
    const io = testIo(at.root, { kind: 'owner' });
    const owner = { agents: () => [{ name: SEAT, pane: `pane-${SEAT}`, cli: 'claude' }, { name: 'lead', pane: 'pane-lead', cli: 'claude' }] };
    const exit = await runQueues(['prove', SEAT], io, { home: at.home, now: () => new Date(t + CHANNEL_IDLE_CONFIRM_MS + 1), paneOwner: owner as never });
    expect(`${io.out}${io.err}`).toContain(`${SEAT}: probe `);
    expect(exit).toBe(0);
  });
});

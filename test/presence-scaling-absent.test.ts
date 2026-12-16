import { afterEach, describe, expect, test } from 'bun:test';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createPresenceActivity } from '../src/daemon/presence/activity.ts';
import { PRESENCE_FORMAT, PRESENCE_STATE_OF, type PresenceEvent, type PresenceLogLine } from '../src/daemon/presence/contract.ts';
import { presencePaths } from '../src/daemon/presence/spool.ts';
import { STATE_FILE } from '../src/state.ts';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeNineMbPresenceLog(path: string, session: string, seat: string, binding: string): number {
  mkdirSync(dirname(path), { recursive: true });
  const targetBytes = 9 * 1024 * 1024;
  const events: readonly PresenceEvent[] = ['turn-start', 'turn-end', 'human-wait'];
  const baseMs = Date.parse('2026-12-16T00:00:00.000Z');
  const fd = openSync(path, 'w', 0o600);
  let seq = 0;
  let totalBytes = 0;
  let buf = '';
  const flush = () => {
    if (!buf) return;
    const b = Buffer.from(buf, 'utf8');
    let at = 0;
    while (at < b.length) at += writeSync(fd, b, at, b.length - at);
    buf = '';
  };
  try {
    while (totalBytes < targetBytes) {
      seq += 1;
      const event = events[seq % events.length]!;
      const ts = new Date(baseMs + seq * 1000).toISOString();
      const line: PresenceLogLine = {
        v: PRESENCE_FORMAT,
        id: `${ts}-${seq.toString(16).padStart(8, '0')}`,
        ts,
        session,
        seat,
        binding,
        source: 'runtime-hook',
        event,
        raw: `hook-${event}-${'p'.repeat(48)}`,
        seq,
        observedAt: ts,
        state: PRESENCE_STATE_OF[event],
        applied: true,
      };
      const serialized = `${JSON.stringify(line)}\n`;
      buf += serialized;
      totalBytes += Buffer.byteLength(serialized, 'utf8');
      if (buf.length >= 256 * 1024) flush();
    }
    flush();
  } finally {
    closeSync(fd);
  }
  return totalBytes;
}

describe('presence activity scaling: absent seats are skipped', () => {
  test('skips reading a 9 MB presence log for a seat absent from team state across repeated beats', async () => {
    const stateDir = tempDir('presence-absent-seat-');
    const session = 'alpha';
    const liveSeat = 'worker-a';
    const removedSeat = 'worker-removed';
    const binding = 'prs_0123456789ab';

    // Only worker-a is in team.state.json; worker-removed has a 9 MB presence log left on disk.
    writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: {
        [session]: {
          seats: {
            [liveSeat]: { id: 'seat_0123456789ab', stage: 'ready', presence_binding: binding },
          },
          worktrees: {},
        },
      },
    }));

    const removedPaths = presencePaths(stateDir, session, removedSeat)!;
    const bytes = writeNineMbPresenceLog(removedPaths.log, session, removedSeat, 'prs_fedcba987654');
    expect(bytes).toBeGreaterThanOrEqual(9 * 1024 * 1024);

    // Seed an unreadably huge/corrupt file? No — a valid 9 MB log must simply never be read for an absent seat!
    const step = createPresenceActivity({ stateDir, session });
    const t0 = new Date('2026-12-16T01:00:00.000Z');
    const first = await step(t0);
    expect(first.failed).toBeNull();
    // Absent seat must be skipped (either omitted or reported with read=0 and never opening the log).
    const row = first.seats.find((s) => s.seat === removedSeat);
    expect(row?.read ?? 0).toBe(0);

    // Verify the absent seat's log is truly not opened by replacing it with a non-file/corrupt line?
    // Even cleaner: append corrupt bytes at byte 0 of another absent seat and confirm activity ignores it!
    const corruptRemoved = 'worker-old';
    const corruptPaths = presencePaths(stateDir, session, corruptRemoved)!;
    mkdirSync(dirname(corruptPaths.log), { recursive: true });
    const fd = openSync(corruptPaths.log, 'w', 0o600);
    writeSync(fd, 'not-json-at-all\n');
    closeSync(fd);

    const second = await step(new Date('2026-12-16T01:00:05.000Z'));
    expect(second.failed).toBeNull();
    const corruptRow = second.seats.find((s) => s.seat === corruptRemoved);
    expect(corruptRow?.bad ?? null).toBeNull();
    expect(corruptRow?.read ?? 0).toBe(0);
  });
});

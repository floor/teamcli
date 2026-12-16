import { afterEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync,
  unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  PRESENCE_FORMAT,
  PRESENCE_STATE_OF,
  type PresenceEvent,
  type PresenceLogLine,
} from '../src/daemon/presence/contract.ts';
import { createPresenceActivity } from '../src/daemon/presence/activity.ts';
import { presencePaths } from '../src/daemon/presence/spool.ts';
import { STATE_FILE, readState } from '../src/state.ts';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function readProcRchar(): number | null {
  if (!existsSync('/proc/self/io')) return null;
  try {
    const text = readFileSync('/proc/self/io', 'utf8');
    const match = /^rchar:\s*(\d+)/m.exec(text);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function makeLine(seq: number, ts: string, session: string, seat: string, binding: string, event: PresenceEvent): PresenceLogLine {
  return {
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
}

function writeNineMbPresenceLog(
  path: string,
  session: string,
  seat: string,
  binding: string,
): { lastSeq: number; totalBytes: number } {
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
      const ts = new Date(baseMs + seq * 1000).toISOString();
      const serialized = `${JSON.stringify(makeLine(seq, ts, session, seat, binding, events[seq % events.length]!))}\n`;
      buf += serialized;
      totalBytes += Buffer.byteLength(serialized, 'utf8');
      if (buf.length >= 256 * 1024) flush();
    }
    flush();
  } finally {
    closeSync(fd);
  }
  return { lastSeq: seq, totalBytes };
}

describe('presence activity persisted byte cursor', () => {
  test('restarted activity reconciler resumes from persisted activity-cursor.json without crawling from offset 0', async () => {
    const stateDir = tempDir('presence-activity-cursor-');
    const session = 'alpha';
    const seat = 'worker-a';
    const seatId = 'seat_0123456789ab';
    const binding = 'prs_0123456789ab';
    const paths = presencePaths(stateDir, session, seat)!;
    mkdirSync(paths.spool, { recursive: true, mode: 0o700 });

    const { lastSeq, totalBytes } = writeNineMbPresenceLog(paths.log, session, seat, binding);
    expect(totalBytes).toBeGreaterThanOrEqual(9 * 1024 * 1024);

    // Seed team state already caught up near the tail, append 1 line, and run activity #1 so it persists its cursor.
    writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: {
        [session]: {
          seats: {
            [seat]: {
              id: seatId,
              stage: 'ready',
              presence_binding: binding,
              presence_scan: { binding, seq: lastSeq, offset: totalBytes },
            },
          },
          worktrees: {},
        },
      },
    }));
    const ts1 = '2026-12-16T12:00:01.000Z';
    appendFileSync(paths.log, `${JSON.stringify(makeLine(lastSeq + 1, ts1, session, seat, binding, 'turn-start'))}\n`, 'utf8');

    const act1 = createPresenceActivity({ stateDir, session });
    const res1 = await act1(new Date('2026-12-16T12:00:02.000Z'));
    expect(res1.failed).toBeNull();
    expect(res1.seats[0]?.cursor).toBe(lastSeq + 1);

    // Simulate a restart where team.state.json was rebuilt without presence_scan (e.g. seat relaunch / reset).
    writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: {
        [session]: {
          seats: {
            [seat]: { id: seatId, stage: 'ready', presence_binding: binding },
          },
          worktrees: {},
        },
      },
    }));
    const ts2 = '2026-12-16T12:00:05.000Z';
    appendFileSync(paths.log, `${JSON.stringify(makeLine(lastSeq + 2, ts2, session, seat, binding, 'turn-end'))}\n`, 'utf8');

    const rcharBefore = readProcRchar();
    const act2 = createPresenceActivity({ stateDir, session });
    const res2 = await act2(new Date('2026-12-16T12:00:06.000Z'));
    const rcharAfter = readProcRchar();

    expect(res2.failed).toBeNull();
    expect(res2.seats[0]?.read).toBe(1);
    expect(res2.seats[0]?.cursor).toBe(lastSeq + 2);
    expect(res2.seats[0]?.stamped).toBe(ts2);
    expect(readState(stateDir).sessions[session]?.seats[seat]?.presence_scan?.seq).toBe(lastSeq + 2);
    if (rcharBefore !== null && rcharAfter !== null) {
      expect(rcharAfter - rcharBefore).toBeLessThanOrEqual(64 * 1024);
    }

    // Replacing events.jsonl with a new inode invalidates the persisted cursor and starts cleanly from seq 1.
    unlinkSync(paths.log);
    const tsNew = '2026-12-16T12:01:00.000Z';
    writeFileSync(paths.log, `${JSON.stringify(makeLine(1, tsNew, session, seat, binding, 'turn-start'))}\n`, 'utf8');
    writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: {
        [session]: {
          seats: {
            [seat]: { id: seatId, stage: 'ready', presence_binding: binding },
          },
          worktrees: {},
        },
      },
    }));

    const act3 = createPresenceActivity({ stateDir, session });
    const res3 = await act3(new Date('2026-12-16T12:01:01.000Z'));
    expect(res3.failed).toBeNull();
    expect(res3.seats[0]?.read).toBe(1);
    expect(res3.seats[0]?.cursor).toBe(1);
    expect(res3.seats[0]?.stamped).toBe(tsNew);
  }, 30_000);
});

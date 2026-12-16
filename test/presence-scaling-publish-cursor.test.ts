import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PRESENCE_FORMAT, PRESENCE_STATE_OF, type PresenceEvent, type PresenceLogLine } from '../src/daemon/presence/contract.ts';
import { createPresencePublisher } from '../src/daemon/presence/publish.ts';
import { presencePaths } from '../src/daemon/presence/spool.ts';
import { STATE_FILE } from '../src/state.ts';
import { messageKeyOf } from '../src/store/keys.ts';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeNineMbPresenceLog(path: string, session: string, seat: string, binding: string): { lastSeq: number; totalBytes: number } {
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
  return { lastSeq: seq, totalBytes };
}

describe('presence publish scaling: persisted publish cursor', () => {
  test('a restarted publisher resumes from its persisted cursor without replaying a 9 MB log', async () => {
    const base = tempDir('presence-pub-cursor-');
    const root = join(base, 'repo');
    const home = join(base, 'home');
    const stateDir = join(root, '.agents');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    messageKeyOf(home);

    const session = 'alpha';
    const seat = 'worker-a';
    const oldBinding = 'prs_000000000001';
    const liveBinding = 'prs_0123456789ab';

    // Historical 9 MB log belongs to an earlier binding (skipped fast while advancing cursor to EOF).
    const paths = presencePaths(stateDir, session, seat)!;
    const { lastSeq, totalBytes } = writeNineMbPresenceLog(paths.log, session, seat, oldBinding);
    expect(totalBytes).toBeGreaterThanOrEqual(9 * 1024 * 1024);

    writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: {
        [session]: {
          seats: {
            [seat]: { id: 'seat_0123456789ab', stage: 'ready', presence_binding: liveBinding },
          },
          worktrees: {},
        },
      },
    }));

    // Run first publisher to catch up across the 9 MB log (using larger batch sizes for test speed).
    const pub1 = createPresencePublisher({
      stateDir,
      session,
      project: 'acme',
      root,
      home,
      maxRecords: 100_000,
      maxBytes: 12 * 1024 * 1024,
    });
    const caughtUp = await pub1(new Date('2026-12-16T02:00:00.000Z'));
    expect(caughtUp.failed).toBeNull();
    expect(caughtUp.seats[0]!.cursor).toBe(lastSeq);

    // Append 1 new current-binding line after EOF.
    const nextSeq = lastSeq + 1;
    const ts = '2026-12-16T02:01:00.000Z';
    const liveLine: PresenceLogLine = {
      v: PRESENCE_FORMAT,
      id: `${ts}-${nextSeq.toString(16).padStart(8, '0')}`,
      ts,
      session,
      seat,
      binding: liveBinding,
      source: 'runtime-hook',
      event: 'turn-start',
      raw: 'live-after-restart',
      seq: nextSeq,
      observedAt: ts,
      state: PRESENCE_STATE_OF['turn-start'],
      applied: true,
    };
    appendFileSync(paths.log, `${JSON.stringify(liveLine)}\n`, 'utf8');

    // A brand-new publisher instance (simulating a daemon/chores restart) with default 64 KB cap
    // must resume directly at EOF and read ONLY the 1 newly appended line, not replay from byte 0.
    const pub2 = createPresencePublisher({
      stateDir,
      session,
      project: 'acme',
      root,
      home,
    });
    const afterRestart = await pub2(new Date('2026-12-16T02:01:05.000Z'));
    expect(afterRestart.failed).toBeNull();
    const row = afterRestart.seats[0]!;
    expect(row.read).toBe(1);
    expect(row.published).toBe(1);
    expect(row.skipped).toBe(0);
    expect(row.duplicate).toBe(0);
    expect(row.cursor).toBe(nextSeq);
  });
});

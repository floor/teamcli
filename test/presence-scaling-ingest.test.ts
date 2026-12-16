import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  PRESENCE_FORMAT,
  PRESENCE_STATE_OF,
  type PresenceEvent,
  type PresenceLogLine,
} from '../src/daemon/presence/contract.ts';
import { createPresenceIngester } from '../src/daemon/presence/ingest.ts';
import { presencePaths, stagePresenceRecord } from '../src/daemon/presence/spool.ts';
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

function writeNineMbPresenceLog(
  path: string,
  session: string,
  seat: string,
  binding: string,
): { firstId: string; firstTs: string; lastSeq: number; totalBytes: number } {
  mkdirSync(dirname(path), { recursive: true });
  const targetBytes = 9 * 1024 * 1024;
  const events: readonly PresenceEvent[] = ['turn-start', 'turn-end', 'human-wait'];
  const baseMs = Date.parse('2026-12-16T00:00:00.000Z');
  const fd = openSync(path, 'w', 0o600);
  let seq = 0;
  let totalBytes = 0;
  let firstId = '';
  let firstTs = '';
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
      const id = `${ts}-${seq.toString(16).padStart(8, '0')}`;
      if (seq === 1) { firstId = id; firstTs = ts; }
      const line: PresenceLogLine = {
        v: PRESENCE_FORMAT,
        id,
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
  return { firstId, firstTs, lastSeq: seq, totalBytes };
}

describe('presence ingest scaling: incremental checkpoint on restart', () => {
  test('restarted ingester resumes from checkpoint reading only appended bytes on a 9 MB log while preserving exact replay dedupe', async () => {
    const stateDir = tempDir('presence-ingest-scale-');
    const session = 'alpha';
    const seat = 'worker-a';
    const binding = 'prs_0123456789ab';

    writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: {
        [session]: {
          seats: {
            [seat]: { id: 'seat_0123456789ab', stage: 'ready', presence_binding: binding },
          },
          worktrees: {},
        },
      },
    }));

    const paths = presencePaths(stateDir, session, seat)!;
    mkdirSync(paths.spool, { recursive: true, mode: 0o700 });
    const { firstId, firstTs, lastSeq, totalBytes } = writeNineMbPresenceLog(paths.log, session, seat, binding);
    expect(totalBytes).toBeGreaterThanOrEqual(9 * 1024 * 1024);

    // Cold ingester #1 builds and persists the checkpoint once.
    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');
    const ing1 = createPresenceIngester({ stateDir, session, now: () => new Date(nowMs) });
    for (let i = 0; i < 60; i++) {
      const r = await ing1.step();
      if (r.healthy && !r.pending) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    await ing1.close();

    // Stage 1 new live event, then restart a fresh ingester #2.
    const liveTs = '2026-12-16T12:00:01.000Z';
    const staged = stagePresenceRecord(stateDir, {
      session,
      seat,
      binding,
      source: 'runtime-hook',
      event: 'turn-start',
      raw: 'after-restart',
      ts: liveTs,
    });
    expect(staged.kind).toBe('staged');

    const tStart = performance.now();
    const ing2 = createPresenceIngester({ stateDir, session, now: () => new Date(nowMs + 2000) });
    const res2 = await ing2.step();
    const elapsedMs = performance.now() - tStart;

    // Must resume directly from checkpoint in a single step without re-scanning 9 MB!
    expect(res2.errors).toEqual([]);
    expect(res2.ingested).toHaveLength(1);
    expect(res2.ingested[0]!.seq).toBe(lastSeq + 1);
    expect(res2.pending).toBe(false);
    expect(res2.healthy).toBe(true);
    expect(elapsedMs).toBeLessThan(1000);

    // Replay of seq 1's id (from byte 0 of the 9 MB log!) must still be caught as exact duplicate.
    const replay = stagePresenceRecord(stateDir, {
      session,
      seat,
      binding,
      source: 'runtime-hook',
      event: 'turn-end',
      raw: 'old-replay',
      ts: firstTs,
      id: firstId,
    });
    expect(replay.kind).toBe('staged');
    const resReplay = await ing2.step();
    expect(resReplay.errors).toEqual([]);
    expect(resReplay.ingested).toHaveLength(0);
    await ing2.close();

    // Appended valid line + torn trailing line after checkpoint must be caught incrementally on restart #3.
    const appendedSeq = lastSeq + 2;
    const appendedTs = '2026-12-16T12:00:05.000Z';
    const appendedLine: PresenceLogLine = {
      v: PRESENCE_FORMAT,
      id: `${appendedTs}-${appendedSeq.toString(16).padStart(8, '0')}`,
      ts: appendedTs,
      session,
      seat,
      binding,
      source: 'runtime-hook',
      event: 'turn-end',
      raw: 'appended-tail',
      seq: appendedSeq,
      observedAt: appendedTs,
      state: PRESENCE_STATE_OF['turn-end'],
      applied: true,
    };
    appendFileSync(paths.log, `${JSON.stringify(appendedLine)}\n{"v":1,"torn":`, 'utf8');

    const ing3 = createPresenceIngester({ stateDir, session, now: () => new Date(nowMs + 6000) });
    const res3 = await ing3.step();
    expect(res3.errors).toEqual([]);
    expect(res3.repaired.some((line) => line.includes('truncated an incomplete trailing log line'))).toBe(true);
    expect(res3.healthy).toBe(true);
    await ing3.close();
  });
});

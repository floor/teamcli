import { afterEach, describe, expect, test } from 'bun:test';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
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

function writeNineMbPresenceLog(
  path: string,
  session: string,
  seat: string,
  binding: string,
  opts: { duplicateFirstAtEnd?: boolean } = {},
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
    if (opts.duplicateFirstAtEnd) {
      seq += 1;
      const dupLine: PresenceLogLine = {
        v: PRESENCE_FORMAT,
        id: firstId,
        ts: firstTs,
        session,
        seat,
        binding,
        source: 'runtime-hook',
        event: 'turn-end',
        raw: 'dup-tail',
        seq,
        observedAt: firstTs,
        state: PRESENCE_STATE_OF['turn-end'],
        applied: true,
      };
      const serialized = `${JSON.stringify(dupLine)}\n`;
      buf += serialized;
      totalBytes += Buffer.byteLength(serialized, 'utf8');
    }
    flush();
  } finally {
    closeSync(fd);
  }
  return { firstId, firstTs, lastSeq: seq, totalBytes };
}

function writeTeamState(stateDir: string, session: string, seat: string, binding: string): void {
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
}

describe('presence ingest cold-load Bloom rescan elimination', () => {
  test('cold load of a 9 MB log makes zero full rescans and reads the log once', async () => {
    const stateDir = tempDir('presence-bloom-cold-');
    const session = 'alpha';
    const seat = 'worker-a';
    const binding = 'prs_0123456789ab';
    writeTeamState(stateDir, session, seat, binding);

    const paths = presencePaths(stateDir, session, seat)!;
    mkdirSync(paths.spool, { recursive: true, mode: 0o700 });
    const { firstId, firstTs, totalBytes, lastSeq } = writeNineMbPresenceLog(paths.log, session, seat, binding);
    expect(totalBytes).toBeGreaterThanOrEqual(9 * 1024 * 1024);

    let coldRescans = 0;
    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');
    const coldStartMs = performance.now();
    const rcharBefore = readProcRchar();
    const ing = createPresenceIngester({
      stateDir,
      session,
      now: () => new Date(nowMs),
      onLogRescan: () => { coldRescans += 1; },
    });
    for (let i = 0; i < 600; i++) {
      const r = await ing.step();
      if (r.healthy && !r.pending) break;
      await new Promise((res) => setTimeout(res, 25));
    }
    const rcharAfter = readProcRchar();
    const coldElapsedMs = performance.now() - coldStartMs;
    await ing.close();

    expect(lastSeq).toBeGreaterThan(25_000);
    expect(coldRescans).toBe(0);
    expect(coldElapsedMs).toBeLessThan(2000);
    if (rcharBefore !== null && rcharAfter !== null) {
      const readBytes = rcharAfter - rcharBefore;
      console.log(`COLD_LOAD_STATS bytes=${String(totalBytes)} readBytes=${String(readBytes)} rescans=${String(coldRescans)} ms=${coldElapsedMs.toFixed(1)}`);
      // Single linear pass over the 9 MB log plus tiny metadata reads — never O(N^2) prefix rescans.
      expect(readBytes).toBeLessThanOrEqual(Math.ceil(totalBytes * 1.25));
    }

    // Restart from the persisted 64 KiB k=5 Bloom filter: exact replay of seq 1 is still caught,
    // and steady-state false positives across 500 fresh IDs stay under 1%.
    let steadyRescans = 0;
    const ing2 = createPresenceIngester({
      stateDir,
      session,
      now: () => new Date(nowMs + 5000),
      onLogRescan: () => { steadyRescans += 1; },
    });
    const replay = stagePresenceRecord(stateDir, {
      session,
      seat,
      binding,
      source: 'runtime-hook',
      event: 'turn-end',
      raw: 'replay-seq-1',
      ts: firstTs,
      id: firstId,
    });
    expect(replay.kind).toBe('staged');
    const rReplay = await ing2.step();
    expect(rReplay.errors).toEqual([]);
    expect(rReplay.ingested).toHaveLength(0);
    expect(steadyRescans).toBe(1);

    steadyRescans = 0;
    for (let i = 0; i < 200; i++) {
      const ts = new Date(nowMs + 1000 + i).toISOString();
      const s = stagePresenceRecord(stateDir, {
        session,
        seat,
        binding,
        source: 'runtime-hook',
        event: i % 2 === 0 ? 'turn-start' : 'turn-end',
        raw: `fresh-${String(i)}`,
        ts,
      });
      expect(s.kind).toBe('staged');
    }
    for (let i = 0; i < 20; i++) {
      const r = await ing2.step();
      expect(r.errors).toEqual([]);
      if (!r.pending) break;
    }
    await ing2.close();
    // 64 KiB k=5 Bloom at ~36k items has ~0.2% FP rate (~0.4 hits in 200); old 32 KiB k=3 had ~3.85% (~8 hits).
    expect(steadyRescans).toBeLessThanOrEqual(3);
  }, 60_000);

  test('cold load still detects and faults on a duplicate event id in a 9 MB log', async () => {
    const stateDir = tempDir('presence-bloom-dup-');
    const session = 'alpha';
    const seat = 'worker-a';
    const binding = 'prs_0123456789ab';
    writeTeamState(stateDir, session, seat, binding);

    const paths = presencePaths(stateDir, session, seat)!;
    mkdirSync(paths.spool, { recursive: true, mode: 0o700 });
    const { firstId } = writeNineMbPresenceLog(paths.log, session, seat, binding, { duplicateFirstAtEnd: true });

    let rescans = 0;
    const ing = createPresenceIngester({
      stateDir,
      session,
      now: () => new Date('2026-12-16T12:00:00.000Z'),
      onLogRescan: () => { rescans += 1; },
    });
    let faulted = '';
    for (let i = 0; i < 200; i++) {
      const r = await ing.step();
      const err = r.errors.find((e) => e.why.includes('repeats event id'));
      if (err) {
        faulted = err.why;
        break;
      }
      await new Promise((res) => setTimeout(res, 25));
    }
    await ing.close();

    expect(faulted).toContain(`the log repeats event id ${firstId}`);
    expect(rescans).toBe(1);
  }, 60_000);
});

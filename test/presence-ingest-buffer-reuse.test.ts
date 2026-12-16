import { afterEach, describe, expect, test } from 'bun:test';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  PRESENCE_FORMAT,
  PRESENCE_STATE_OF,
  type PresenceEvent,
  type PresenceLogLine,
} from '../src/daemon/presence/contract.ts';
import { createPresenceIngester } from '../src/daemon/presence/ingest.ts';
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

function writeNineMbPresenceLog(
  path: string,
  session: string,
  seat: string,
  binding: string,
): { totalBytes: number; lastSeq: number } {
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
      const id = `${ts}-${seq.toString(16).padStart(8, '0')}`;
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
  return { totalBytes, lastSeq: seq };
}

describe('presence ingest shift-in-place read buffer reuse', () => {
  test('cold load of a 9 MB log performs zero Buffer.concat calls and reuses one read buffer', async () => {
    const stateDir = tempDir('presence-ingest-buf-');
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
    const { totalBytes, lastSeq } = writeNineMbPresenceLog(paths.log, session, seat, binding);
    expect(totalBytes).toBeGreaterThanOrEqual(9 * 1024 * 1024);

    let concatCalls = 0;
    let concatBytes = 0;
    const origConcat = Buffer.concat;
    Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
      const out = origConcat.call(Buffer, list, totalLength);
      if (out.length >= 4096) {
        concatCalls += 1;
        concatBytes += out.length;
      }
      return out;
    }) as typeof Buffer.concat;

    try {
      const ing = createPresenceIngester({
        stateDir,
        session,
        now: () => new Date('2026-12-16T12:00:00.000Z'),
      });
      for (let i = 0; i < 600; i++) {
        const r = await ing.step();
        if (r.healthy && !r.pending) break;
        await new Promise((res) => setTimeout(res, 20));
      }
      await ing.close();
    } finally {
      Buffer.concat = origConcat;
    }

    expect(lastSeq).toBeGreaterThan(25_000);
    expect(concatCalls).toBe(0);
    expect(concatBytes).toBe(0);
  }, 60_000);
});

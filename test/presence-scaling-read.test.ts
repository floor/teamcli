import { afterEach, describe, expect, test } from 'bun:test';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PRESENCE_FORMAT, PRESENCE_STATE_OF, type PresenceEvent, type PresenceLogLine } from '../src/daemon/presence/contract.ts';
import { PRESENCE_TRANSITION_MAX_BYTES, readPresenceTransitions } from '../src/daemon/presence/read.ts';
import { presencePaths } from '../src/daemon/presence/spool.ts';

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

describe('presence read scaling: caps apply to skipped bytes', () => {
  test('readPresenceTransitions bounds skipped bytes to maxBytes on a 9 MB log when afterOffset lags afterSeq', async () => {
    const stateDir = tempDir('presence-skip-cap-');
    const session = 'alpha';
    const seat = 'worker-a';
    const binding = 'prs_0123456789ab';
    const paths = presencePaths(stateDir, session, seat)!;
    const { lastSeq, totalBytes } = writeNineMbPresenceLog(paths.log, session, seat, binding);
    expect(totalBytes).toBeGreaterThanOrEqual(9 * 1024 * 1024);
    expect(statSync(paths.log).size).toBe(totalBytes);

    // afterOffset is 0 while afterSeq is near EOF: every line is skipped (line.seq <= afterSeq).
    // One call must stop at maxBytes (~64 KB) rather than scanning all 9 MB in a single beat.
    const first = await readPresenceTransitions({
      stateDir,
      session,
      seat,
      afterSeq: lastSeq - 5,
      afterOffset: 0,
    });
    expect(first.kind).toBe('ok');
    if (first.kind !== 'ok') return;
    expect(first.transitions).toHaveLength(0);
    expect(first.more).toBe(true);
    expect(first.nextOffset).toBeGreaterThan(0);
    expect(first.nextOffset).toBeLessThanOrEqual(PRESENCE_TRANSITION_MAX_BYTES);
    expect(first.nextSeq).toBe(lastSeq - 5);

    // Resuming from nextOffset advances another bounded ~64 KB slice.
    const second = await readPresenceTransitions({
      stateDir,
      session,
      seat,
      afterSeq: first.nextSeq,
      afterOffset: first.nextOffset,
    });
    expect(second.kind).toBe('ok');
    if (second.kind !== 'ok') return;
    expect(second.transitions).toHaveLength(0);
    expect(second.more).toBe(true);
    expect(second.nextOffset).toBeGreaterThan(first.nextOffset);
    expect(second.nextOffset - first.nextOffset).toBeLessThanOrEqual(PRESENCE_TRANSITION_MAX_BYTES);
  });
});

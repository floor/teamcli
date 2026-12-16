import { afterEach, describe, expect, test } from 'bun:test';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  PRESENCE_FORMAT,
  PRESENCE_STATE_OF,
  type PresenceEvent,
  type PresenceLogLine,
} from '../src/daemon/presence/contract.ts';
import { readPresenceTransitions } from '../src/daemon/presence/read.ts';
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

function writePresenceLog(path: string, session: string, seat: string, binding: string, targetBytes: number): void {
  mkdirSync(dirname(path), { recursive: true });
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
}

describe('readPresenceTransitions pooled scratch buffer', () => {
  test('100 sequential slice reads reuse a pooled buffer with zero per-call allocUnsafe and Buffer.concat churn', async () => {
    const stateDir = tempDir('presence-read-pool-');
    const session = 'alpha';
    const seat = 'worker-a';
    const binding = 'prs_0123456789ab';
    const paths = presencePaths(stateDir, session, seat)!;
    writePresenceLog(paths.log, session, seat, binding, 4 * 1024 * 1024);

    // Warm up the pool with one call.
    const warm = await readPresenceTransitions({ stateDir, session, seat, afterSeq: 0, afterOffset: 0 });
    expect(warm.kind).toBe('ok');
    if (warm.kind !== 'ok') return;

    let allocUnsafeBytes = 0;
    let concatBytes = 0;
    const origAllocUnsafe = Buffer.allocUnsafe;
    const origConcat = Buffer.concat;
    Buffer.allocUnsafe = ((size: number) => {
      if (size >= 4096) allocUnsafeBytes += size;
      return origAllocUnsafe.call(Buffer, size);
    }) as typeof Buffer.allocUnsafe;
    Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
      const out = origConcat.call(Buffer, list, totalLength);
      if (out.length >= 4096) concatBytes += out.length;
      return out;
    }) as typeof Buffer.concat;

    let afterSeq = warm.nextSeq;
    let afterOffset = warm.nextOffset;
    let reads = 0;
    try {
      for (let i = 0; i < 100; i++) {
        const res = await readPresenceTransitions({ stateDir, session, seat, afterSeq, afterOffset });
        expect(res.kind).toBe('ok');
        if (res.kind !== 'ok') break;
        reads += 1;
        afterSeq = res.nextSeq;
        afterOffset = res.nextOffset;
        if (!res.more) break;
      }
    } finally {
      Buffer.allocUnsafe = origAllocUnsafe;
      Buffer.concat = origConcat;
    }

    expect(reads).toBe(100);
    expect(allocUnsafeBytes).toBe(0);
    expect(concatBytes).toBe(0);
  }, 30_000);
});

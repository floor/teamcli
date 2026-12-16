import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { presencePaths } from '../src/daemon/presence/spool.ts';
import { readPresenceTransitions } from '../src/daemon/presence/read.ts';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('readPresenceTransitions sized reusable chunk buffer', () => {
  test('reads small incremental tails and multi-chunk logs cleanly across boundaries', async () => {
    const stateDir = tempDir('presence-read-chunk-');
    const paths = presencePaths(stateDir, 'alpha', 'worker-a')!;
    mkdirSync(dirname(paths.log), { recursive: true });

    const makeRow = (seq: number) => {
      const ts = '2026-12-16T00:00:00.000Z';
      return JSON.stringify({
        v: 1,
        seq,
        id: `${ts}-${seq.toString(16).padStart(8, '0')}`,
        ts,
        session: 'alpha',
        seat: 'worker-a',
        binding: 'prs_0123456789ab',
        source: 'runtime-hook',
        event: 'turn-start',
        state: 'working',
        observedAt: ts,
        applied: true,
      });
    };

    // Small single-line tail (< 64 KB).
    writeFileSync(paths.log, `${makeRow(1)}\n`, 'utf8');
    const first = await readPresenceTransitions({ stateDir, session: 'alpha', seat: 'worker-a' });
    expect(first.kind).toBe('ok');
    if (first.kind !== 'ok') return;
    expect(first.transitions.length).toBe(1);
    expect(first.nextSeq).toBe(1);
    expect(first.more).toBe(false);

    // Append > 80 KB so reading spans multiple 64 KB chunks while reusing the allocated buffer.
    const extra: string[] = [];
    for (let seq = 2; seq <= 400; seq++) extra.push(makeRow(seq));
    appendFileSync(paths.log, `${extra.join('\n')}\n`, 'utf8');

    const second = await readPresenceTransitions({
      stateDir,
      session: 'alpha',
      seat: 'worker-a',
      afterSeq: first.nextSeq,
      afterOffset: first.nextOffset,
      maxRecords: 500,
      maxBytes: 256 * 1024,
    });
    expect(second.kind).toBe('ok');
    if (second.kind !== 'ok') return;
    expect(second.transitions.length).toBe(399);
    expect(second.transitions[0]?.seq).toBe(2);
    expect(second.transitions[398]?.seq).toBe(400);
    expect(second.more).toBe(false);
  });
});

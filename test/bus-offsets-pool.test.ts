import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SignedEventRecord } from '../src/bus/log.ts';
import { eventOffsetsSteps, scanEventRange } from '../src/bus/offsets.ts';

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

function drain<T>(gen: Generator<void, T, void>): T {
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}

function parsePlain(line: string): SignedEventRecord | null {
  if (!line.trim()) return null;
  try {
    const raw = JSON.parse(line) as { payload?: SignedEventRecord['payload']; signature?: string };
    if (!raw.payload || typeof raw.payload.seq !== 'number') return null;
    return { payload: raw.payload, signature: raw.signature ?? '' };
  } catch {
    return null;
  }
}

describe('bus offset scratch buffer pools', () => {
  test('interleaved incremental eventOffsetsSteps, briefs(), and scanEventRange reuse pooled buffers without interference', () => {
    const dir = tempDir('bus-offsets-pool-');
    const logA = join(dir, 'a.jsonl');
    const logB = join(dir, 'b.jsonl');
    writeFileSync(logA, '', 'utf8');
    writeFileSync(logB, '', 'utf8');

    const lineFor = (seq: number, seat: string) => `${JSON.stringify({
      payload: { seq, kind: 'seat.presence', record_id: `r-${seat}-${seq}`, session: 'alpha', seat },
    })}\n`;

    for (let seq = 1; seq <= 30; seq++) {
      appendFileSync(logA, lineFor(seq, 'seat-a'), 'utf8');
      appendFileSync(logB, lineFor(seq, 'seat-b'), 'utf8');

      // Interleave two generators so both hold pooled scratch buffers concurrently.
      const genA = eventOffsetsSteps([logA], parsePlain);
      const genB = eventOffsetsSteps([logB], parsePlain);
      let stepA = genA.next();
      let stepB = genB.next();
      while (!stepA.done || !stepB.done) {
        if (!stepA.done) stepA = genA.next();
        if (!stepB.done) stepB = genB.next();
      }
      expect(stepA.value.entries.length).toBe(seq);
      expect(stepA.value.entries.at(-1)?.seq).toBe(seq);
      expect(stepA.value.entries.at(-1)?.seat).toBe('seat-a');
      expect(stepB.value.entries.length).toBe(seq);
      expect(stepB.value.entries.at(-1)?.seq).toBe(seq);
      expect(stepB.value.entries.at(-1)?.seat).toBe('seat-b');
    }

    const idxA = drain(eventOffsetsSteps([logA], parsePlain));
    const briefs = [...idxA.entries.briefs()];
    expect(briefs.length).toBe(30);
    expect(briefs[0]?.seq).toBe(1);
    expect(briefs[29]?.seq).toBe(30);

    const range = scanEventRange(logA, parsePlain);
    expect(range).toEqual({ oldest: 1, newest: 30, declaredOldest: null });
  });

  test('absent files still return an empty collection without touching pooled catalog buffers', () => {
    const dir = tempDir('bus-offsets-absent-');
    const missing = join(dir, 'missing.jsonl');
    const idx = drain(eventOffsetsSteps([missing], parsePlain));
    expect(idx.entries.length).toBe(0);
    expect([...idx.entries.briefs()]).toEqual([]);
  });
});

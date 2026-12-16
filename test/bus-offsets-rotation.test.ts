import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SignedEventRecord } from '../src/bus/log.ts';
import { eventAt, eventOffsetsSteps, offsetKey, scanEventRange, type OffsetIndex } from '../src/bus/offsets.ts';

function drain<T>(gen: Generator<void, T, void>): T {
  for (;;) {
    const step = gen.next();
    if (step.done) return step.value;
  }
}

function makeRecord(seq: number, id: string, kind: 'message.arrived' | 'team.event-log-dropped' = 'message.arrived', extra: Record<string, unknown> = {}): SignedEventRecord {
  return {
    payload: {
      v: 1,
      seq,
      ts: '2026-12-16T00:00:00.000Z',
      kind,
      session: 'team-a',
      record_id: id,
      ...extra,
    } as SignedEventRecord['payload'],
    signature: '',
  };
}

function writeSegment(path: string, records: SignedEventRecord[]): void {
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

const parseLine = (line: string): SignedEventRecord | null => {
  if (line.trim() === '') return null;
  try {
    return JSON.parse(line) as SignedEventRecord;
  } catch {
    return null;
  }
};

test('eventOffsetsSteps reuses unchanged segments across rotations and oldest-segment drops', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offsets-rot-'));
  try {
    const live = join(dir, 'events.jsonl');
    const seg1 = join(dir, 'events.jsonl.1');
    const seg2 = join(dir, 'events.jsonl.2');

    // Initial two segments: .1 (seq 1..2) and live (seq 3..4, including one drop record).
    writeSegment(seg1, [makeRecord(1, 'r1'), makeRecord(2, 'r2')]);
    writeSegment(live, [
      makeRecord(3, 'r3'),
      makeRecord(4, 'drop-1', 'team.event-log-dropped', { dropped_oldest_seq: 1, dropped_newest_seq: 1 }),
    ]);

    const first: OffsetIndex = drain(eventOffsetsSteps([seg1, live], parseLine));
    expect(first.full).toBe(true);
    expect(first.entries.length).toBe(4);
    expect(first.drops.map((d) => d.record_id)).toEqual(['drop-1']);

    // Rotate without dropping: .1 -> .2, live -> .1, new live (seq 5).
    renameSync(seg1, seg2);
    renameSync(live, seg1);
    writeSegment(live, [makeRecord(5, 'r5')]);

    let parseCalls = 0;
    const countingParse = (line: string): SignedEventRecord | null => {
      parseCalls++;
      return parseLine(line);
    };
    const rotated = drain(eventOffsetsSteps([seg2, seg1, live], countingParse));
    expect(rotated.full).toBe(false);
    // Only the new 1-line live segment was parsed; .2 and .1 were reused from cache.
    expect(parseCalls).toBe(1);
    expect(rotated.entries.length).toBe(5);
    expect(rotated.entries.map((e) => e.record_id)).toEqual(['r1', 'r2', 'r3', 'drop-1', 'r5']);
    expect(rotated.drops.map((d) => d.record_id)).toEqual(['drop-1']);
    // File indices remapped cleanly so eventAt resolves the shifted segment files.
    const r1 = [...rotated.entries.matching(offsetKey({ kind: 'message.arrived', record_id: 'r1', session: 'team-a' }))][0];
    expect(r1?.file).toBe(0);
    expect(eventAt(rotated, r1!, parseLine)?.payload.record_id).toBe('r1');
    const r5 = [...rotated.entries.matching(offsetKey({ kind: 'message.arrived', record_id: 'r5', session: 'team-a' }))][0];
    expect(r5?.file).toBe(2);
    expect(eventAt(rotated, r5!, parseLine)?.payload.record_id).toBe('r5');

    // Rotate AND drop oldest (.2 removed, .1 -> .2, live -> .1, new live with seq 6..7).
    rmSync(seg2);
    renameSync(seg1, seg2);
    renameSync(live, seg1);
    writeSegment(live, [makeRecord(6, 'r6'), makeRecord(7, 'r7')]);

    parseCalls = 0;
    const dropped = drain(eventOffsetsSteps([seg2, seg1, live], countingParse));
    expect(dropped.full).toBe(false);
    expect(parseCalls).toBe(2);
    expect(dropped.entries.map((e) => e.record_id)).toEqual(['r3', 'drop-1', 'r5', 'r6', 'r7']);
    expect([...dropped.entries.briefs()].map((b) => b.record_id)).toEqual(['r3', 'drop-1', 'r5', 'r6', 'r7']);
    // Dropped rows from removed segment are never returned by matching().
    expect([...dropped.entries.matching(offsetKey({ kind: 'message.arrived', record_id: 'r1', session: 'team-a' }))]).toEqual([]);
    const r3 = [...dropped.entries.matching(offsetKey({ kind: 'message.arrived', record_id: 'r3', session: 'team-a' }))][0];
    expect(r3?.file).toBe(0);
    expect(eventAt(dropped, r3!, parseLine)?.payload.record_id).toBe('r3');
    expect(dropped.drops.map((d) => d.record_id)).toEqual(['drop-1']);
    expect(dropped.drops[0]?.file).toBe(0);
    expect(eventAt(dropped, dropped.drops[0]!, parseLine)?.payload.record_id).toBe('drop-1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('eventOffsetsSteps verifies prefix hashes across rotation and rebuilds on tampered segment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offsets-verify-'));
  try {
    const live = join(dir, 'events.jsonl');
    const seg1 = join(dir, 'events.jsonl.1');
    writeSegment(live, [makeRecord(1, 'a1', 'message.arrived', { reason: 'original' })]);

    const first = drain(eventOffsetsSteps([live], parseLine, { scope: 'signed:test', verifyPrefix: true }));
    expect(first.full).toBe(true);

    // Rotate cleanly, then tamper with the rotated segment while keeping size >= original.
    renameSync(live, seg1);
    writeSegment(live, [makeRecord(2, 'a2')]);
    const cleanRot = drain(eventOffsetsSteps([seg1, live], parseLine, { scope: 'signed:test', verifyPrefix: true }));
    // Since 4a2c6474d, an unsealed signed source changed outside an owned append
    // rebuilds and verifies every record, even when the change is a clean rotation.
    expect(cleanRot.full).toBe(true);
    expect(cleanRot.entries.length).toBe(2);

    // Tamper seg1 in place without changing length, and append to live.
    const raw = readFileSync(seg1, 'utf8');
    writeFileSync(seg1, raw.replace('original', 'tampered'), 'utf8');
    appendFileSync(live, `${JSON.stringify(makeRecord(3, 'a3'))}\n`, 'utf8');
    const rebuilt = drain(eventOffsetsSteps([seg1, live], parseLine, { scope: 'signed:test', verifyPrefix: true }));
    expect(rebuilt.full).toBe(true);
    expect(rebuilt.entries.length).toBe(3);
    const changed = [...rebuilt.entries.matching(offsetKey({ kind: 'message.arrived', record_id: 'a1', session: 'team-a' }))][0];
    expect(eventAt(rebuilt, changed!, parseLine)?.payload.reason).toBe('tampered');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanEventRange streams sequence bounds and declared drop floor without catalog allocation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offsets-range-'));
  try {
    const seg = join(dir, 'events.jsonl.50');
    writeSegment(seg, [
      makeRecord(10, 'm10'),
      makeRecord(11, 'drop-a', 'team.event-log-dropped', { dropped_oldest_seq: 3, dropped_newest_seq: 9 }),
      makeRecord(12, 'm12'),
    ]);
    expect(scanEventRange(seg, parseLine)).toEqual({ oldest: 10, newest: 12, declaredOldest: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

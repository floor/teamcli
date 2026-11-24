// A seat's own read of a message that was already pushed to it takes the next copy number, as every
// copy does, but it is not a re-send: nothing went out again. Only a copy that left again says so.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyFor, takeCopyNumber, unwrapCopy, type CopySender } from '../src/queue/handover.ts';

const ID = '5d1f0c2a-1111-4222-8333-444455556666';
const SENDER: CopySender = { name: 'worker', label: 'worker @acme' };
const TEXT = 'worker · worker@acme · Model 1 · 2026-11-24 18:00Z · admitted: the owner\n\nthe report is done';
const folders: string[] = [];
afterEach(() => { for (const one of folders.splice(0)) rmSync(one, { recursive: true, force: true }); });

function dropDir(): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), 'read-copy-label-')));
  folders.push(made);
  return made;
}

test('a read after a channel push keeps its number and is not called a re-send', () => {
  const dir = dropDir();
  expect(takeCopyNumber(dir, ID, 'channel')).toBe(1);
  const read = copyFor(TEXT, dir, ID, true, 'read', () => SENDER);
  expect(read).toContain(`message ${ID} · delivery 2`);
  expect(read).not.toContain('re-send');
  expect(read.split('\n')[0]).toBe('worker @acme: the report is done');
  // The copy still comes apart into the record's own text.
  expect(unwrapCopy(read, ID)).toBe(TEXT);
});

test('a second read is the seat seeing it again, and says so', () => {
  const dir = dropDir();
  expect(takeCopyNumber(dir, ID, 'channel')).toBe(1);
  expect(copyFor(TEXT, dir, ID, true, 'read', () => SENDER)).not.toContain('re-send');
  const again = copyFor(TEXT, dir, ID, true, 'read', () => SENDER);
  expect(again).toContain(`message ${ID} · delivery 3 — a re-send`);
  expect(again.split('\n')[0]).toContain('(re-send 3)');
});

test('a copy that leaves again on a leg is still called a re-send', () => {
  const dir = dropDir();
  expect(takeCopyNumber(dir, ID, 'channel')).toBe(1);
  const again = copyFor(TEXT, dir, ID, true, 'typed', () => SENDER);
  expect(again).toContain(`message ${ID} · delivery 2 — a re-send`);
  expect(again.split('\n')[0]).toContain('(re-send 2)');
});

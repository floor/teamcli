import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendEvent, eventLogPath, hydrateEventLog, openEventBriefCatalog,
  readEvents, readEventsFromCursor, readEventsFromCursorSliced, readEventsSliced, verifySignedEvent } from '../src/bus/log.ts';
import { enableSignedHistory } from './signed-history-fixture.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(signed: boolean) {
  const base = mkdtempSync(join(tmpdir(), 'empty-history-')); roots.push(base);
  const root = join(base, 'repo'), home = join(base, 'home');
  mkdirSync(root); mkdirSync(home);
  if (signed) enableSignedHistory(root, home);
  const path = eventLogPath('synthetic', root, home);
  return { base, root, home, path, store: dirname(path) };
}
const wanted = { kind: 'message.arrived' as const, record_id: 'first', session: 'synthetic' };

for (const signed of [false, true]) {
  const mode = signed ? 'signed' : 'plain';
  for (const shape of ['missing-store', 'empty-store', 'empty-file'] as const) {
    test(`${mode} ${shape}: every history reader returns empty without creating storage`, async () => {
      const w = fixture(signed);
      if (shape !== 'missing-store') mkdirSync(w.store, { recursive: true });
      if (shape === 'empty-file') writeFileSync(w.path, '');
      const before = readdirSync(w.home, { recursive: true }).sort();
      const sync = readEvents('synthetic', w.root, w.home);
      expect(sync.ok).toBe(true);
      if (!sync.ok) throw new Error(sync.reason);
      expect(sync.events).toEqual([]); expect(sync.unverified).toBe(0);
      expect(sync.oldestSeq).toBeNull(); expect(sync.newestSeq).toBeNull(); expect(sync.checked).toBe(0);
      const sliced = await readEventsSliced('synthetic', w.root, w.home);
      expect(sliced.ok && sliced.events).toEqual([]);
      const cursor = readEventsFromCursor('synthetic', w.root, w.home, 7);
      expect(cursor).toMatchObject({ ok: true, kind: 'events', cursor: 7, events: [], unverified: 0 });
      expect(await readEventsFromCursorSliced('synthetic', w.root, w.home, 7)).toMatchObject({ ok: true, kind: 'events', cursor: 7, events: [] });
      const hydrated = hydrateEventLog('synthetic', w.root, w.home);
      expect(hydrated.ok && hydrated.entries).toEqual([]);
      const opened = openEventBriefCatalog('synthetic', w.root, w.home);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.reason);
      expect([...opened.catalog.entries()]).toEqual([]);
      expect(opened.catalog.find(wanted)).toEqual({ ok: true, entry: null });
      expect(readdirSync(w.home, { recursive: true }).sort()).toEqual(before);
      if (shape === 'missing-store') expect(existsSync(w.store)).toBe(false);
    });
  }
  test(`${mode}: a cached empty read observes the first real append and dedupes it`, () => {
    const w = fixture(signed);
    expect(readEvents('synthetic', w.root, w.home)).toMatchObject({ ok: true, events: [] });
    const input = { ...wanted, ts: '2026-12-16T00:00:00.000Z' };
    const added = appendEvent('synthetic', w.root, w.home, input);
    expect(added.ok).toBe(true);
    if (!added.ok) throw new Error(added.reason);
    expect(added.duplicate).toBe(false); expect(added.record.payload.seq).toBe(1);
    if (signed) expect(verifySignedEvent(added.record, w.home)).toBe(true);
    const read = readEventsFromCursor('synthetic', w.root, w.home, 0);
    expect(read.ok && read.kind === 'events' && read.events.map(record => record.payload.record_id)).toEqual(['first']);
    const again = appendEvent('synthetic', w.root, w.home, input);
    expect(again.ok && again.duplicate).toBe(true);
    expect(again.ok && again.record.payload.seq).toBe(1);
    const opened = openEventBriefCatalog('synthetic', w.root, w.home);
    expect(opened.ok && opened.catalog.find(wanted)).toMatchObject({ ok: true, entry: wanted });
  });
  test(`${mode}: a linked empty store and a directory at a source path still refuse`, () => {
    const w = fixture(signed), target = join(w.base, 'target'); mkdirSync(target);
    mkdirSync(dirname(w.store), { recursive: true }); symlinkSync(target, w.store);
    expect(readEvents('synthetic', w.root, w.home).ok).toBe(false);
    expect(readdirSync(target)).toEqual([]);
    const other = fixture(signed); mkdirSync(other.path, { recursive: true });
    expect(readEvents('synthetic', other.root, other.home).ok).toBe(false);
  });
  test(`${mode}: an existing invalid line is disclosed instead of mistaken for an absent store`, () => {
    const w = fixture(signed); mkdirSync(w.store, { recursive: true }); writeFileSync(w.path, 'not JSON\n');
    const read = readEvents('synthetic', w.root, w.home);
    expect(read).toMatchObject({ ok: true, events: [], unverified: 1 });
    expect(readFileNameCount(w.store)).toBe(1);
  });
}
function readFileNameCount(store: string): number { return readdirSync(store).length; }

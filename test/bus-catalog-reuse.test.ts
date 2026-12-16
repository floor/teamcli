import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, appendIndexReads, eventLogPath, openEventBriefCatalog, resetAppendIndexReads } from '../src/bus/log.ts';
import { indexPathOf, sealPathOf } from '../src/bus/seal.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { enableSignedHistory } from './signed-history-fixture.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function world(signing: boolean) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-reuse-')));
  dirs.push(base);
  const root = join(base, 'root'), home = join(base, 'home');
  mkdirSync(root); mkdirSync(home);
  enableSignedHistory(root, home);
  for (const id of ['first', 'second']) {
    const result = appendEvent('synthetic', root, home, { ts: '2026-12-16T00:00:00Z',
      kind: 'message.arrived', session: 'synthetic', record_id: id, reason: 'x'.repeat(2500) },
    { maxBytes: 2000, kept: 4, retentionSeconds: 0 });
    if (!result.ok) throw new Error(result.reason);
  }
  if (!signing) {
    const result = writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root,
      name: 'bus-signed-history', value: 'off' });
    if (!result.ok) throw new Error(result.why);
  }
  const path = eventLogPath('synthetic', root, home);
  return { root, home, path, segment: `${path}.1` };
}
function append(w: ReturnType<typeof world>) {
  resetAppendIndexReads();
  const result = appendEvent('synthetic', w.root, w.home, { ts: '2026-12-16T00:00:01Z',
    kind: 'message.arrived', session: 'synthetic', record_id: 'third' },
  { maxBytes: 1_000_000, kept: 4, retentionSeconds: 0 });
  expect(result.ok).toBe(true);
  return appendIndexReads();
}

test('history off reuses an existing verified seal without reading raw closed bytes', () => {
  const w = world(false), activeBytes = statSync(w.path).size;
  // This is an old ON segment retained after the owner turns signing OFF,
  // matching the 2026-12-16 Mac stores. OFF rotation itself creates no seal.
  expect(append(w)).toEqual({ files: 1, lines: 0, bytes: activeBytes });
  const opened = openEventBriefCatalog('synthetic', w.root, w.home, { kept: 4 });
  expect(opened.ok).toBe(true);
  if (opened.ok) expect([...opened.catalog.entries()].map(entry => entry.record_id)).toEqual(['first', 'second', 'third']);
});

for (const signing of [false, true]) {
  for (const sidecar of ['seal', 'index'] as const) {
    test(`history ${signing ? 'on' : 'off'} falls back to original bytes after a changed ${sidecar}`, () => {
      const w = world(signing);
      const sidecarPath = sidecar === 'seal' ? sealPathOf(w.segment) : indexPathOf(w.segment);
      const original = readFileSync(sidecarPath, 'utf8');
      writeFileSync(sidecarPath, original.replace('"first"', '"other"') === original ? '{}\n' : original.replace('"first"', '"other"'));
      const rawBytes = statSync(w.path).size + statSync(w.segment).size;
      expect(append(w).bytes).toBe(rawBytes);
      const opened = openEventBriefCatalog('synthetic', w.root, w.home, { kept: 4 });
      expect(opened.ok).toBe(true);
      if (opened.ok) expect([...opened.catalog.entries()].map(entry => entry.record_id)).toEqual(['first', 'second', 'third']);
    });
  }
}

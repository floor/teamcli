import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTrashPurge } from '../src/daemon/disk-hygiene.ts';
import { createMachineDiskHygiene } from '../src/daemon/chores/disk.ts';

const roots: string[] = [];
const closes: Array<() => void> = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const NOW = new Date(2026, 11, 16, 12, 0, 0);
const OLD = '2026-12-14T12:00:00';
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'disk-hygiene-'))); roots.push(root);
  const home = join(root, 'home'), trash = join(home, '.local', 'share', 'Trash');
  const files = join(trash, 'files'), info = join(trash, 'info');
  mkdirSync(files, { recursive: true, mode: 0o700 }); mkdirSync(info, { mode: 0o700 });
  return { root, home, trash, files, info };
}
function add(w: ReturnType<typeof fixture>, name: string, date: string | null, directory = false) {
  const path = join(w.files, name);
  if (directory) mkdirSync(path); else writeFileSync(path, 'synthetic');
  if (date !== null) writeFileSync(join(w.info, name + '.trashinfo'), '[Trash Info]\nPath=/ignored/untrusted/original\nDeletionDate=' + date + '\n');
  return path;
}
function purge(w: ReturnType<typeof fixture>, extra: Partial<Parameters<typeof createTrashPurge>[0]> = {}) {
  const p = createTrashPurge({ home: w.home, platform: 'linux', now: () => NOW, ...extra }); closes.push(() => p.close()); return p;
}

test('only entries with an owned valid deletion date strictly older than 24 hours are purged', async () => {
  const w = fixture();
  const old = add(w, 'old', OLD), recent = add(w, 'recent', '2026-12-16T01:00:00');
  const exact = add(w, 'exact', '2026-12-15T12:00:00'), missing = add(w, 'missing', null);
  const invalid = add(w, 'invalid', '2026-02-31T12:00:00'), future = add(w, 'future', '2027-01-01T00:00:00');
  await purge(w).pass();
  expect(existsSync(old)).toBe(false); expect(existsSync(join(w.info, 'old.trashinfo'))).toBe(false);
  for (const path of [recent, exact, missing, invalid, future]) expect(existsSync(path)).toBe(true);
});

test('a payload symlink is unlinked without touching its target; linked info is left alone', async () => {
  const w = fixture(), outside = join(w.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'keep'), 'safe');
  symlinkSync(outside, join(w.files, 'linked'));
  writeFileSync(join(w.info, 'linked.trashinfo'), '[Trash Info]\nPath=/outside\nDeletionDate=' + OLD + '\n');
  const kept = add(w, 'linked-info', null), source = join(w.root, 'info');
  writeFileSync(source, '[Trash Info]\nPath=/outside\nDeletionDate=' + OLD + '\n'); symlinkSync(source, join(w.info, 'linked-info.trashinfo'));
  await purge(w).pass();
  expect(existsSync(join(w.files, 'linked'))).toBe(false); expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('safe');
  expect(existsSync(kept)).toBe(true);
});

test('unsupported platforms, a linked trash root, and foreign ownership never remove payloads', async () => {
  const w = fixture(), old = add(w, 'old', OLD);
  await purge(w, { platform: 'darwin' }).pass(); expect(existsSync(old)).toBe(true);
  await purge(w, { uid: () => (process.getuid?.() ?? 0) + 1 }).pass(); expect(existsSync(old)).toBe(true);
  const moved = join(w.root, 'moved'); renameSync(w.trash, moved); symlinkSync(moved, w.trash);
  await purge(w).pass(); expect(existsSync(join(moved, 'files', 'old'))).toBe(true);
});

test('a root swapped before an unlink refuses and leaves the foreign target alone', async () => {
  const w = fixture(); add(w, 'old', OLD); const outside = join(w.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'old'), 'safe');
  let swapped = false;
  const p = purge(w, { beforeRemove: () => { if (!swapped) { swapped = true; renameSync(w.files, join(w.trash, 'held-files')); symlinkSync(outside, w.files); } } });
  const result = await p.pass(); expect(result.refused.length).toBeGreaterThan(0);
  expect(readFileSync(join(outside, 'old'), 'utf8')).toBe('safe');
});

test('one large top-level entry resumes inside its payload and keeps info until the tree is gone', async () => {
  const w = fixture(), tree = add(w, 'tree', OLD, true);
  for (let i = 0; i < 80; i++) writeFileSync(join(tree, 'file-' + i), 'synthetic');
  const p = purge(w, { limit: 16 }); const first = await p.pass();
  expect(first.visited).toBeLessThanOrEqual(16); expect(first.removed, JSON.stringify(first)).toBeGreaterThan(0); expect(first.pending).toBe(true);
  expect(existsSync(join(w.info, 'tree.trashinfo'))).toBe(true);
  let turns = 1;
  while (existsSync(tree) && turns++ < 30) { const result = await p.pass(); expect(result.visited).toBeLessThanOrEqual(16); }
  expect(existsSync(tree)).toBe(false); expect(existsSync(join(w.info, 'tree.trashinfo'))).toBe(false);
});


test('a 100k-file payload drains through bounded resumable turns with measured headroom', async () => {
  const w = fixture(), tree = add(w, 'large-tree', OLD, true);
  for (let i = 0; i < 100_000; i++) writeFileSync(join(tree, 'file-' + i), '');
  const p = purge(w); let turns = 0, removed = 0, maxMs = 0, visited = 0;
  const start = performance.now();
  while (existsSync(tree) && turns < 2000) {
    const begin = performance.now(), result = await p.pass(); maxMs = Math.max(maxMs, performance.now() - begin);
    expect(result.visited).toBeLessThanOrEqual(2048); expect(result.refused).toEqual([]);
    removed += result.removed; visited += result.visited; turns++;
    if (existsSync(tree)) expect(existsSync(join(w.info, 'large-tree.trashinfo'))).toBe(true);
  }
  expect(existsSync(tree)).toBe(false); expect(existsSync(join(w.info, 'large-tree.trashinfo'))).toBe(false);
  expect(removed).toBe(100_001); expect(maxMs).toBeLessThan(2100);
  console.log('TRASH_THROUGHPUT', JSON.stringify({ files: 100_000, turns, visited, removed, measuredWorkMs: performance.now() - start, maxTurnMs: maxMs, scheduledMinutesAt5s: turns * 5 / 60 }));
}, 180_000);


test('the machine chore expires trash even with zero hosted teams', async () => {
  if (process.platform !== 'linux') return; // Adapter selection; no live trash is used.
  const w = fixture(), old = add(w, 'machine-old', OLD), recent = add(w, 'machine-recent', '2026-12-16T01:00:00');
  const machine = createMachineDiskHygiene({ home: w.home, now: () => NOW, notify: async () => true });
  try { await machine.beat(); expect(existsSync(old)).toBe(false); expect(existsSync(recent)).toBe(true); }
  finally { await machine.close(); }
});

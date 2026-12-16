import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDiskPressure, scanOwnedFolderSizes } from '../src/daemon/disk-pressure.ts';
const made: string[] = [];
afterEach(() => { for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() { const home = realpathSync(mkdtempSync(join(tmpdir(), 'disk-pressure-'))); made.push(home); return home; }

test('pressure is one durable episode per crossing, failed sends retry the same id, and recovery rearms', async () => {
  const home = fixture(); let used = 84, works = false; const calls: string[] = [];
  const options = { home, volumes: async () => [{ id: 'fixture-volume', used, roots: [] }], notify: async (n: { id: string; text: string }) => { calls.push(n.id); expect(n.text).toContain('85%'); return works; } };
  const pressure = createDiskPressure(options); await pressure.pass(); expect(calls).toEqual([]);
  used = 85; await pressure.pass(); expect(calls).toHaveLength(1);
  works = true; await createDiskPressure(options).pass(); expect(calls).toHaveLength(2); expect(calls[1]).toBe(calls[0]);
  await pressure.pass(); expect(calls).toHaveLength(2);
  used = 84; await pressure.pass(); used = 90; await pressure.pass();
  expect(calls).toHaveLength(3); expect(calls[2]).not.toBe(calls[0]);
});

test('a deep large folder scan is bounded, estimates are labelled and links never traverse outside', async () => {
  const home = fixture(), scope = join(home, 'runs'); mkdirSync(scope, { mode: 0o700 });
  for (let i = 0; i < 10; i++) { const folder = join(scope, 'fixture-' + i); mkdirSync(folder); for (let n = 0; n < 20; n++) writeFileSync(join(folder, 'file-' + n), 'x'.repeat(4096)); }
  const elsewhere = fixture(); writeFileSync(join(elsewhere, 'foreign'), 'x'.repeat(1_000_000)); symlinkSync(elsewhere, join(scope, 'foreign-link'));
  const scan = await scanOwnedFolderSizes({ home, roots: [scope], limit: 32, depth: 2 });
  expect(scan.visited).toBeLessThanOrEqual(32); expect(scan.folders.length).toBeGreaterThan(0); expect(scan.folders.length).toBeLessThanOrEqual(5);
  expect(scan.partial).toBe(true); expect(scan.folders.some(row => row.path.includes('foreign-link'))).toBe(false);
  const timed = await scanOwnedFolderSizes({ home, roots: [scope], deadline: Date.now() - 1 });
  expect(timed.visited).toBe(0); expect(timed.partial).toBe(true);
});


test('the bounded top five names trash when its sampled payload is largest', async () => {
  const home = fixture(); const scopes = ['seat-tmp', 'runs', 'trash'].map(name => join(home, name));
  for (const scope of scopes) { mkdirSync(scope, { mode: 0o700 }); mkdirSync(join(scope, 'payload'), { mode: 0o700 }); writeFileSync(join(scope, 'payload', 'data'), 'x'.repeat(scope.endsWith('trash') ? 1_000_000 : 4096)); }
  const sizes = await scanOwnedFolderSizes({ home, roots: scopes });
  expect(sizes.folders[0]?.path.startsWith(scopes[2]!)).toBe(true); expect(sizes.folders.some(row => row.path === scopes[2])).toBe(true); expect(sizes.partial).toBe(false);
});

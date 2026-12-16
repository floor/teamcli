import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createKeptRunsNotice } from '../src/daemon/kept-runs.ts';
const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() { const home = mkdtempSync(join(tmpdir(), 'kept-runs-')); made.push(home); const root = join(home, 'worktrees', 'teamcli-runs'); mkdirSync(join(home, 'worktrees'), { mode: 0o700 }); mkdirSync(root, { mode: 0o700 }); return { home, root }; }
test('unknown run trees stay and one daily main notice gives count, bounded size and oldest folder age', async () => {
  const { home, root } = fixture(); for (const run of ['first', 'second']) { mkdirSync(join(root, run)); writeFileSync(join(root, run, 'data'), 'x'.repeat(8192)); }
  mkdirSync(join(root, 'bundles')); const notices: { id: string; text: string }[] = [];
  let now = new Date('2026-12-17T00:00:00Z');
  const service = createKeptRunsNotice({ home, now: () => now, notify: async n => { notices.push(n); return true; } });
  for (let i = 0; i < 10; i++) await service.pass(); service.close();
  expect(notices.length).toBe(1); expect(notices[0]!.text).toContain('kept: no end proof'); expect(notices[0]!.text).toContain('2 run trees'); expect(notices[0]!.text).toContain('oldest'); expect(notices[0]!.text).toContain('MiB');
  expect(existsSync(join(root, 'first', 'data'))).toBe(true);
  const again = createKeptRunsNotice({ home, now: () => now, notify: async n => { notices.push(n); return true; } });
  await again.pass(); expect(notices.length).toBe(1); now = new Date(now.getTime() + 86400000);
  for (let i = 0; i < 10; i++) await again.pass(); again.close(); expect(notices.length).toBe(2);
});
test('linked run roots are not traversed and failed daily delivery retries the same episode', async () => {
  const { home, root } = fixture(); mkdirSync(join(root, 'one')); writeFileSync(join(root, 'one', 'data'), 'safe');
  const outside = join(home, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'untouched'), 'safe'); symlinkSync(outside, join(root, 'linked'));
  const ids: string[] = []; let success = false;
  const service = createKeptRunsNotice({ home, notify: async n => { ids.push(n.id); return success; } });
  for (let i = 0; i < 4; i++) await service.pass(); success = true; await service.pass(); service.close();
  expect(ids.length).toBeGreaterThan(1); expect(new Set(ids).size).toBe(1); expect(existsSync(join(outside, 'untouched'))).toBe(true);
});

test('an unrecorded removed seat scratch is named daily while a known live binding is excluded', async () => {
  const { home } = fixture(), scratch = join(home, '.config', 'team', 'seat-tmp');
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const unknown = 'a'.repeat(20), live = 'b'.repeat(20);
  mkdirSync(join(scratch, unknown)); mkdirSync(join(scratch, live));
  writeFileSync(join(scratch, unknown, 'kept'), 'without end proof');
  const messages: string[] = [];
  const service = createKeptRunsNotice({ home, liveScratch: () => new Set([live]), notify: async n => { messages.push(n.text); return true; } });
  for (let i = 0; i < 10; i++) await service.pass(); service.close();
  expect(messages.length).toBe(1); expect(messages[0]).toContain(join(scratch, unknown)); expect(messages[0]).not.toContain(join(scratch, live));
  expect(messages[0]).toContain('1 seat temporary folders'); expect(existsSync(join(scratch, unknown, 'kept'))).toBe(true);
});

test('deep kept payload size carries across bounded turns instead of freezing a shallow sample', async () => {
  const { home } = fixture(), scratch = join(home, '.config', 'team', 'seat-tmp'), slot = 'c'.repeat(20);
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  let nested = join(scratch, slot); mkdirSync(nested);
  // Eight levels exceed the old four-level sampling depth. Two 4 MiB files
  // make the measured 8 MiB floor explicit, without sparse-file assumptions.
  for (let i = 0; i < 8; i++) { nested = join(nested, 'level-' + i); mkdirSync(nested); }
  for (let i = 0; i < 2; i++) writeFileSync(join(nested, 'data-' + i), Buffer.alloc(4 * 1024 * 1024, i + 1));
  const messages: string[] = [];
  const service = createKeptRunsNotice({ home, liveScratch: () => new Set(), notify: async n => { messages.push(n.text); return true; } });
  try {
    for (let turn = 0; turn < 200; turn++) {
      const report = await service.pass({ limit: 4 }); expect(report.visited).toBeLessThanOrEqual(4);
      if (messages.some(text => Number(text.match(/([\d.]+) MiB/)?.[1] ?? 0) >= 8)) break;
    }
    const final = messages.at(-1) ?? '';
    expect(Number(final.match(/([\d.]+) MiB/)?.[1] ?? 0)).toBeGreaterThanOrEqual(8);
    expect(final).toContain('fully measured');
    const partial = messages.find(text => text.includes('not fully measured'));
    expect(partial).toContain('at least'); expect(partial).toContain('unfinished');
  } finally { service.close(); }
});

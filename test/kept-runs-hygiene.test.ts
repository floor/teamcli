import { afterEach, expect, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createKeptSize, keptSizeText } from '../src/daemon/kept-size.ts';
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


test('an already-sent legacy shallow estimate is corrected on upgrade that day', async () => {
  const { home } = fixture(), scratch = join(home, '.config', 'team', 'seat-tmp'), slot = 'd'.repeat(20);
  mkdirSync(join(scratch, slot), { recursive: true, mode: 0o700 }); writeFileSync(join(scratch, slot, 'payload'), Buffer.alloc(1024 * 1024, 1));
  const day = new Date().toISOString().slice(0, 10);
  writeFileSync(join(home, '.config', 'team', 'kept-scratch.json'), JSON.stringify({ day, id: 'legacy-size-notice', text: 'total estimate 0.5 MiB', sent: true }), { mode: 0o600 });
  const messages: string[] = []; const service = createKeptRunsNotice({ home, liveScratch: () => new Set(), notify: async n => { messages.push(n.text); return true; } });
  try { for (let i = 0; i < 10; i++) await service.pass(); expect(messages.length).toBe(1); expect(messages[0]).toContain('1.0 MiB allocated observed'); expect(messages[0]).toContain('fully measured'); }
  finally { service.close(); }
});
test('allocation cursors obey deadlines, disclose skipped hard links and do not follow links', async () => {
  const { home, root } = fixture(), folder = join(root, 'payload'), outside = join(home, 'outside'); mkdirSync(folder); mkdirSync(outside);
  writeFileSync(join(folder, 'data'), Buffer.alloc(1024 * 1024, 1)); writeFileSync(join(outside, 'linked-data'), Buffer.alloc(1024 * 1024, 2));
  linkSync(join(outside, 'linked-data'), join(folder, 'hard-link')); symlinkSync(outside, join(folder, 'directory-link'));
  const scan = createKeptSize({ home, root, select: () => true });
  try {
    expect((await scan.step({ deadline: Date.now() - 1 })).visited).toBe(0);
    let last = scan.snapshot(); for (let i = 0; i < 20 && !last.complete; i++) { const next = await scan.step({ limit: 2 }); expect(next.visited).toBeLessThanOrEqual(2); last = next; }
    expect(last.complete).toBe(true); expect(last.skippedEntries).toBe(1); expect(last.bytes).toBeLessThan(2 * 1024 * 1024);
    expect(keptSizeText(last, 1)).toContain('not fully measured'); expect(keptSizeText(last, 1)).toContain('1 unmeasured entries');
  } finally { scan.close(); }
});
test('a replaced scan root refuses without following the new link', async () => {
  const { home, root } = fixture(); mkdirSync(join(root, 'payload')); writeFileSync(join(root, 'payload', 'data'), 'safe');
  const scan = createKeptSize({ home, root, select: () => true });
  try {
    await scan.step({ limit: 1 }); const outside = join(home, 'outside'); mkdirSync(outside); renameSync(root, root + '-old'); symlinkSync(outside, root);
    await expect(scan.step()).rejects.toThrow('boundary is unsafe'); expect(existsSync(join(root + '-old', 'payload', 'data'))).toBe(true);
  } finally { scan.close(); }
});

test('a finished walk names hard-linked entries and keeps removal proof separate from size coverage', async () => {
  const { home } = fixture(), scratch = join(home, '.config', 'team', 'seat-tmp');
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const shared = join(home, 'shared-data'); writeFileSync(shared, Buffer.alloc(4096, 1));
  for (let i = 0; i < 20; i++) {
    const folder = join(scratch, i.toString(16).padStart(20, '0')); mkdirSync(folder);
    writeFileSync(join(folder, 'owned-data'), Buffer.alloc(4096, 2));
    for (let j = 0; j < 2; j++) linkSync(shared, join(folder, 'shared-' + j));
  }
  const scan = createKeptSize({ home, root: scratch, select: () => true });
  try {
    let size = scan.snapshot();
    for (let turn = 0; turn < 100 && !size.complete; turn++) size = await scan.step({ limit: 16 });
    expect(size.complete).toBe(true); expect(size.completedFolders).toBe(20);
    expect(size.pendingDirectories).toBe(0); expect(size.skippedSubtrees).toBe(0); expect(size.skippedEntries).toBe(40);
    expect(size.multiplyLinkedFiles).toBe(40); expect(size.statFailures).toBe(0);
    expect(size.foreignOwnedEntries).toBe(0); expect(size.invalidBlockCounts).toBe(0);
    const text = keptSizeText(size, 20);
    console.log('kept-size scene:', JSON.stringify(size), text);
    expect(text).toContain('0 unfinished folders, 0 open directory cursors, 0 skipped subtrees, 40 unmeasured entries');
    expect(text).toContain('40 multiply-linked files (allocation not attributed)');
    expect(text).toContain('traversal finished');
  } finally { scan.close(); }
  // An old completed ledger has no reason counters. Upgrade must remeasure it
  // that day instead of repeating an ambiguous completed notice until tomorrow.
  const dir = join(home, '.config', 'team'), messages: string[] = [];
  writeFileSync(join(dir, 'kept-scratch.json'), JSON.stringify({ v: 2, day: '2026-12-17', id: 'old-kept-notice', text: 'ambiguous old measurement', sent: true, stage: 'complete' }), { mode: 0o600 });
  const service = createKeptRunsNotice({ home, now: () => new Date('2026-12-17T00:00:00Z'), liveScratch: () => new Set(), notify: async n => { messages.push(n.text); return true; } });
  try {
    for (let turn = 0; turn < 100; turn++) await service.pass({ limit: 16 });
    const final = messages.at(-1) ?? '';
    expect(final).toContain('kept: no end proof for removal: 20 seat temporary folders');
    expect(final).toContain('40 multiply-linked files (allocation not attributed)');
    expect(final).toContain('traversal finished');
    expect(existsSync(shared)).toBe(true);
    const before = messages.length; await service.pass(); expect(messages.length).toBe(before);
  } finally { service.close(); }
});

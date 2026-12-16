import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { HYGIENE_TURN_MS } from '../src/daemon/disk-hygiene.ts';
import { createSeatCleanup, queueDeclaredScratchEnd, queueSeatScratchEnd } from '../src/daemon/seat-cleanup.ts';
import { prepareSeatTemp, seatTempOf } from '../src/launch/seat-temp.ts';
import type { Agent } from '../src/registry/agents.ts';
import { LockBusyError, type SeatState } from '../src/state.ts';

const made: string[] = [];
const closes: Array<() => Promise<void>> = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    try { child.kill('SIGKILL'); } catch {}
  }
  for (const close of closes.splice(0)) await close();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-cleanup-wait-')));
  made.push(base);
  const home = join(base, 'home');
  const root = join(base, 'root');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root, { mode: 0o700 });
  const temp = seatTempOf(home, root, 'fixture', 'member');
  prepareSeatTemp(temp);
  writeFileSync(join(temp.path, 'old'), 'old');
  const queueDir = join(home, '.config', 'team', 'cleanup-seats');
  mkdirSync(queueDir, { recursive: true, mode: 0o700 });
  const agent = {
    id: 'agt_000000000001',
    seat_handle: 'seat_000000000001',
    lifecycle: 'stopped',
    reach: { pane: 'fixture-pane', agent_session: 'old-conversation' },
  } as Agent;
  const state: SeatState = {
    stage: 'ready',
    id: agent.seat_handle!,
    pane: 'fixture-pane',
    agent_session: 'old-conversation',
    launched: { shell: 100, cli: [101], cli_start: [1000] },
  };
  return { base, home, root, temp, queueDir, slot: basename(temp.path), session: 'fixture', seat: 'member', agent, state };
}

/** Spawns a separate process holding `cleanup-seats/team.lock` for `holdMs` (or until killed when `holdMs < 0`),
 *  optionally retiring/replacing `retirePath` mid-hold before releasing. */
async function spawnLockHolder(input: {
  queueDir: string;
  readyFile: string;
  holdMs: number;
  retireMode?: 'remove' | 'replace';
  retirePath?: string;
}): Promise<ChildProcess> {
  const stateTs = join(import.meta.dir, '..', 'src', 'state.ts');
  const script = `
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { acquireLock } from ${JSON.stringify(stateTs)};
const release = acquireLock(${JSON.stringify(input.queueDir)}, { waitMs: 0 });
writeFileSync(${JSON.stringify(input.readyFile)}, String(process.pid));
const holdMs = ${input.holdMs};
if (holdMs < 0) {
  setInterval(() => {}, 60_000);
} else {
  setTimeout(() => {
    const mode = ${JSON.stringify(input.retireMode ?? '')};
    const target = ${JSON.stringify(input.retirePath ?? '')};
    if (mode === 'remove' && target) {
      rmSync(target, { recursive: true, force: true });
    } else if (mode === 'replace' && target) {
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { mode: 0o700 });
      writeFileSync(target + '/successor', 'new');
    }
    release();
    process.exit(0);
  }, holdMs);
}
`;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  children.push(child);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (existsSync(input.readyFile)) return child;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('lock holder child did not signal readiness');
}

test('producers racing a held cleanup-seats lock succeed once released, with no LockBusyError', async () => {
  // 1. queueDeclaredScratchEnd (team remove)
  const w1 = fixture();
  const ready1 = join(w1.base, 'ready1');
  await spawnLockHolder({ queueDir: w1.queueDir, readyFile: ready1, holdMs: 150 });
  const t1 = queueDeclaredScratchEnd({ home: w1.home, root: w1.root, session: w1.session, seat: w1.seat });
  expect(t1?.proof).toBe('explicit-remove');
  expect(existsSync(join(w1.queueDir, `${w1.slot}.json`))).toBe(true);

  // 2. queueSeatScratchEnd (registry sync / seat stop)
  const w2 = fixture();
  const ready2 = join(w2.base, 'ready2');
  await spawnLockHolder({ queueDir: w2.queueDir, readyFile: ready2, holdMs: 150 });
  const t2 = queueSeatScratchEnd(w2);
  expect(t2?.slot).toBe(w2.slot);
  expect(existsSync(join(w2.queueDir, `${w2.slot}.json`))).toBe(true);
});

test('producers whose scratch folder was retired or replaced while waiting on the lock write no ticket', async () => {
  // 1. Folder removed while queueDeclaredScratchEnd waits on the lock -> returns null, no ticket written.
  const w1 = fixture();
  const ready1 = join(w1.base, 'ready1');
  await spawnLockHolder({
    queueDir: w1.queueDir,
    readyFile: ready1,
    holdMs: 150,
    retireMode: 'remove',
    retirePath: w1.temp.path,
  });
  const t1 = queueDeclaredScratchEnd({ home: w1.home, root: w1.root, session: w1.session, seat: w1.seat });
  expect(t1).toBeNull();
  expect(existsSync(join(w1.queueDir, `${w1.slot}.json`))).toBe(false);

  // 2. Folder replaced with a fresh inode while queueSeatScratchEnd waits -> returns null, no ticket written.
  const w2 = fixture();
  const ready2 = join(w2.base, 'ready2');
  await spawnLockHolder({
    queueDir: w2.queueDir,
    readyFile: ready2,
    holdMs: 150,
    retireMode: 'replace',
    retirePath: w2.temp.path,
  });
  const t2 = queueSeatScratchEnd(w2);
  expect(t2).toBeNull();
  expect(existsSync(join(w2.queueDir, `${w2.slot}.json`))).toBe(false);
  expect(existsSync(join(w2.temp.path, 'successor'))).toBe(true);
});

test('a lock held past HYGIENE_TURN_MS still fails plainly with LockBusyError after the bounded wait', async () => {
  const w = fixture();
  const ready = join(w.base, 'ready');
  const holder = await spawnLockHolder({ queueDir: w.queueDir, readyFile: ready, holdMs: -1 });
  const start = Date.now();
  let caught: unknown;
  try {
    queueDeclaredScratchEnd({ home: w.home, root: w.root, session: w.session, seat: w.seat });
  } catch (error) {
    caught = error;
  }
  const elapsed = Date.now() - start;
  holder.kill('SIGKILL');
  expect(caught).toBeInstanceOf(LockBusyError);
  expect((caught as Error).message).toContain('cleanup-seats');
  expect(elapsed).toBeGreaterThanOrEqual(HYGIENE_TURN_MS - 100);
  expect(elapsed).toBeLessThan(HYGIENE_TURN_MS + 1500);
});

test('the daemon cleanup consumer keeps waitMs 0 and never blocks the chores loop when the lock is held', async () => {
  const w = fixture();
  const ticket = queueSeatScratchEnd(w);
  expect(ticket).not.toBeNull();
  const ready = join(w.base, 'ready');
  const holder = await spawnLockHolder({ queueDir: w.queueDir, readyFile: ready, holdMs: -1 });
  const service = createSeatCleanup({ home: w.home, verify: () => true });
  closes.push(() => service.close());
  const start = Date.now();
  const report = await service.pass({ detachOnly: true });
  const elapsed = Date.now() - start;
  holder.kill('SIGKILL');
  expect(report.held).toBeGreaterThanOrEqual(1);
  expect(report.detached).toBe(0);
  expect(existsSync(w.temp.path)).toBe(true);
  expect(elapsed).toBeLessThan(500);
});

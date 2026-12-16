import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { queueSeatScratchEnd, createSeatCleanup, awaitScratchRetirement, queueDeclaredScratchEnd } from '../src/daemon/seat-cleanup.ts';
import { prepareSeatTemp, seatTempOf } from '../src/launch/seat-temp.ts';
import type { Agent } from '../src/registry/agents.ts';
import type { SeatState } from '../src/state.ts';
const made: string[] = [], closes: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closes.splice(0)) await close(); for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-cleanup-'))); made.push(base);
  const home = join(base, 'home'), root = join(base, 'root'); mkdirSync(home, { mode: 0o700 }); mkdirSync(root, { mode: 0o700 });
  const temp = seatTempOf(home, root, 'fixture', 'member'); prepareSeatTemp(temp); writeFileSync(join(temp.path, 'old'), 'old');
  const agent = { id: 'agt_000000000001', seat_handle: 'seat_000000000001', lifecycle: 'stopped', reach: { pane: 'fixture-pane', agent_session: 'old-conversation' } } as Agent;
  return { home, root, temp, session: 'fixture', seat: 'member', agent, state: { stage: 'ready' as const, id: agent.seat_handle!, pane: 'fixture-pane', agent_session: 'old-conversation', launched: { shell: 100, cli: [101], cli_start: [1000] } } as SeatState };
}
test('an ended seat is detached before a successor prepares the stable temp path; cleanup never touches the successor', async () => {
  const w = fixture(), ticket = queueSeatScratchEnd(w); expect(ticket).not.toBeNull();
  const service = createSeatCleanup({ home: w.home, verify: () => true }); closes.push(() => service.close());
  let released = false; const barrier = awaitScratchRetirement(w.temp).then(() => { released = true; });
  await new Promise<void>(resolve => setImmediate(resolve)); expect(released).toBe(false);
  const result = await service.pass({ detachOnly: true }); expect(existsSync(w.temp.path), JSON.stringify(result)).toBe(false);
  await barrier; expect(released).toBe(true);
  expect(existsSync(join(w.home, '.config', 'team', 'seat-tmp', '.retired', ticket!.id, 'old'))).toBe(true);
  prepareSeatTemp(w.temp); writeFileSync(join(w.temp.path, 'successor'), 'live');
  for (let n = 0; n < 4; n++) await service.pass();
  expect(existsSync(join(w.temp.path, 'successor'))).toBe(true);
});
test('live or unknown end proof leaves the seat folder untouched', async () => {
  const w = fixture(); expect(queueSeatScratchEnd(w)).not.toBeNull();
  const service = createSeatCleanup({ home: w.home, verify: () => false }); closes.push(() => service.close());
  await service.pass(); expect(existsSync(join(w.temp.path, 'old'))).toBe(true);
});
test('an old record without births cannot create cleanup authority', () => {
  const w = fixture(); delete w.state.launched!.cli_start;
  expect(queueSeatScratchEnd(w)).toBeNull(); expect(existsSync(join(w.temp.path, 'old'))).toBe(true);
});


test('an authorized declared removal detaches without a legacy launch identity', async () => {
  const w = fixture(); const ticket = queueDeclaredScratchEnd({ home: w.home, root: w.root, session: w.session, seat: w.seat });
  expect(ticket?.proof).toBe('explicit-remove'); expect(ticket?.cli).toEqual([]);
  const service = createSeatCleanup({ home: w.home, verify: () => true }); closes.push(() => service.close());
  await service.pass({ detachOnly: true }); expect(existsSync(w.temp.path)).toBe(false);
});
test('explicit removal still keeps a live binding and never detaches a replacement inode', async () => {
  const w = fixture(); queueDeclaredScratchEnd({ home: w.home, root: w.root, session: w.session, seat: w.seat });
  let absent = false;
  const service = createSeatCleanup({ home: w.home, verify: () => absent }); closes.push(() => service.close());
  await service.pass({ detachOnly: true }); expect(existsSync(join(w.temp.path, 'old'))).toBe(true);
  renameSync(w.temp.path, w.temp.path + '-prior'); prepareSeatTemp(w.temp); writeFileSync(join(w.temp.path, 'successor'), 'live'); absent = true;
  await service.pass({ detachOnly: true }); expect(existsSync(join(w.temp.path, 'successor'))).toBe(true); expect(existsSync(w.temp.path + '-prior')).toBe(true);
});

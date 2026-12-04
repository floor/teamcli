import { expect, test } from 'bun:test';
import { placementObservation } from '../src/mcp/placement-observation.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { testIo } from './helpers.ts';

function fixture() {
  let now = 0;
  let pane = 'w1:p1';
  let birth = 17;
  let reads = 0;
  let agents: HerdrAgent[] | null = [];
  let release = () => {};
  const observer = placementObservation(testIo(process.cwd()), 'team', () => pane, undefined, {
    agents: async () => {
      reads++;
      await new Promise<void>((done) => { release = done; });
      return agents;
    },
    paneInfo: async () => ({ process_info: { shell_pid: 44, foreground_processes: [{ pid: 55, argv0: 'claude' }] } }),
    birth: () => birth,
    now: () => now,
  });
  return {
    observer, complete: () => release(), reads: () => reads,
    age: (ms: number) => { now += ms; },
    move: () => { pane = 'w2:p1'; },
    replaceShell: () => { birth++; },
    loseHost: () => { agents = null; },
  };
}

test('a pending Herdr refresh leaves the event loop free and all waiters share it', async () => {
  const seat = fixture();
  const first = seat.observer.prepare();
  expect(seat.observer.prepare()).toBe(first);
  await new Promise<void>((done) => setTimeout(done, 0));
  expect(seat.reads()).toBe(1);
  expect(seat.observer.get()).toBeNull();
  seat.complete();
  await first;
  const sources = seat.observer.get();
  expect(sources?.paneRootPid('w1:p1')).toBe(44);
  expect(sources?.paneRootPid('w2:p1')).toBeNull();
  expect(sources?.foreground?.('w1:p1')).toEqual(['claude']);
  expect(sources?.repairName).toBe(false);
  await seat.observer.prepare();
  expect(seat.reads()).toBe(1);
});

test('expired, moved, replaced and failed observations convey no placement', async () => {
  const seat = fixture();
  let refreshed = seat.observer.prepare();
  seat.complete();
  await refreshed;
  expect(seat.observer.get()).not.toBeNull();
  seat.replaceShell();
  expect(seat.observer.get()).toBeNull();

  refreshed = seat.observer.prepare();
  seat.move();
  seat.complete();
  await refreshed;
  expect(seat.observer.get()).toBeNull();

  refreshed = seat.observer.prepare();
  seat.complete();
  await refreshed;
  expect(seat.observer.get()).not.toBeNull();
  seat.age(2_000);
  expect(seat.observer.get()).toBeNull();
  seat.loseHost();
  refreshed = seat.observer.prepare();
  seat.complete();
  await refreshed;
  expect(seat.observer.get()).toBeNull();
});

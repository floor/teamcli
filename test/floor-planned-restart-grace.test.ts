// Planned daemon restarts (`team daemon restart` and `team daemon install`) write a bounded
// machine-scoped marker that the activation floor check honours so a slow planned restart never
// rolls active queue roots back to dark, while unplanned crashes, expired markers and non-daemon
// legacy actors still trip the rollback.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runDaemon } from '../src/commands/daemon.ts';
import { daemonPlannedRestartPath } from '../src/daemon/paths.ts';
import {
  clearPlannedDaemonRestart,
  PLANNED_RESTART_GRACE_MS,
  readPlannedDaemonRestart,
  writePlannedDaemonRestart,
} from '../src/daemon/planned-restart.ts';
import { activate, checkActors, floorState, UNREADABLE_ACTORS_ROLLBACK_MS, type FloorActor } from '../src/queue/floor.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { refreshFixture } from './adapters/service-refresh-fixture.ts';
import { testIo } from './helpers.ts';

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const daemonAtFloor: FloorActor = { kind: 'daemon', name: 'daemon', pid: 101, build: 'b', level: 3 };
const daemonBelowFloor: FloorActor = { kind: 'daemon', name: 'daemon', pid: 101, build: 'b', level: 2 };
const daemonUnknownLevel: FloorActor = { kind: 'daemon', name: 'daemon', pid: 101, build: 'b', level: null };
const serverBelowFloor: FloorActor = { kind: 'inbox-server', name: 's/seat-a', pid: 202, build: 'b', level: 2 };

function activeScene(): { root: string; home: string } {
  const base = mkdtempSync(join(tmpdir(), 'floor-grace-'));
  scratch.push(base);
  const root = join(base, 'root');
  const home = join(base, 'home');
  mkdirSync(root, { recursive: true });
  mkdirSync(home, { recursive: true });
  messageKeyOf(home);
  expect(activate(root, { home, build: 'b', actors: () => [daemonAtFloor] }).kind).toBe('activated');
  return { root, home };
}

const ownerCaller: Caller = { kind: 'owner' };

test('planned restart marker keeps active root from rolling back during unreadable or transitional daemon states, and trips once expired', () => {
  const { root, home } = activeScene();
  const t0 = Date.parse('2026-12-16T03:30:00.000Z');
  writePlannedDaemonRestart(home, 'restart', new Date(t0));

  // Unreadable daemon past the normal 90 s window stays active while inside the 180 s planned grace.
  expect(checkActors(root, home, null, t0).kind).toBe('active');
  expect(checkActors(root, home, null, t0 + UNREADABLE_ACTORS_ROLLBACK_MS + 10_000).kind).toBe('active');
  expect(checkActors(root, home, null, t0 + PLANNED_RESTART_GRACE_MS - 1).kind).toBe('active');

  // Transitional daemon actor reporting unknown or below-floor level during the planned handoff stays active.
  expect(checkActors(root, home, [daemonUnknownLevel], t0 + 100_000).kind).toBe('active');
  expect(checkActors(root, home, [daemonBelowFloor], t0 + 120_000).kind).toBe('active');

  // Once the bounded planned grace expires, an unreadable daemon or below-floor daemon trips rollback.
  expect(checkActors(root, home, null, t0 + PLANNED_RESTART_GRACE_MS).kind).toBe('active');
  expect(checkActors(root, home, null, t0 + PLANNED_RESTART_GRACE_MS + UNREADABLE_ACTORS_ROLLBACK_MS).kind).toBe('dark');
});

test('planned restart that stays unreadable past the full grace rolls back on the first check after expiry', () => {
  const { root, home } = activeScene();
  const t0 = Date.parse('2026-12-16T03:30:00.000Z');
  writePlannedDaemonRestart(home, 'install', new Date(t0));

  expect(checkActors(root, home, null, t0 + 10_000).kind).toBe('active');
  expect(checkActors(root, home, null, t0 + 110_000).kind).toBe('active');
  // Unreadable continuously since t0+10s (> 90s); the moment grace expires at t0+180s, it rolls back immediately.
  expect(checkActors(root, home, null, t0 + PLANNED_RESTART_GRACE_MS).kind).toBe('dark');
});

test('unplanned absence and unplanned below-floor daemon still roll back normally without a planned marker', () => {
  const first = activeScene();
  const t0 = Date.parse('2026-12-16T03:30:00.000Z');
  expect(checkActors(first.root, first.home, null, t0).kind).toBe('active');
  expect(checkActors(first.root, first.home, null, t0 + UNREADABLE_ACTORS_ROLLBACK_MS).kind).toBe('dark');

  const second = activeScene();
  expect(checkActors(second.root, second.home, [daemonBelowFloor], t0).kind).toBe('dark');
});

test('a non-daemon legacy actor below the floor still rolls back immediately even during a planned daemon restart', () => {
  const { root, home } = activeScene();
  const t0 = Date.parse('2026-12-16T03:30:00.000Z');
  writePlannedDaemonRestart(home, 'restart', new Date(t0));

  expect(checkActors(root, home, [daemonAtFloor, serverBelowFloor], t0 + 5_000).kind).toBe('dark');
  clearPlannedDaemonRestart(home);
});

test('a forged far-future until in the planned-restart marker is clamped to PLANNED_RESTART_GRACE_MS', () => {
  const { root, home } = activeScene();
  const t0 = Date.parse('2026-12-16T03:30:00.000Z');
  writePlannedDaemonRestart(home, 'restart', new Date(t0));
  writeFileSync(
    daemonPlannedRestartPath(home),
    `${JSON.stringify({ v: 1, at: new Date(t0).toISOString(), until: new Date(t0 + 24 * 60 * 60_000).toISOString(), reason: 'restart', pid: process.pid })}\n`,
    { mode: 0o600 },
  );
  expect(readPlannedDaemonRestart(home, t0 + PLANNED_RESTART_GRACE_MS - 1)).not.toBeNull();
  expect(readPlannedDaemonRestart(home, t0 + PLANNED_RESTART_GRACE_MS)).toBeNull();
  expect(checkActors(root, home, [daemonBelowFloor], t0 + PLANNED_RESTART_GRACE_MS).kind).toBe('dark');
});

test('team daemon restart writes the planned-restart marker during restart so floor checks stay active, and clears it once answered', async () => {
  const fixture = refreshFixture(false, true, process.cwd());
  scratch.push(fixture.base);
  fixture.seedPrevious();
  messageKeyOf(fixture.home);
  expect(activate(fixture.root, { home: fixture.home, build: 'b', actors: () => [daemonAtFloor] }).kind).toBe('activated');

  const t0 = Date.parse('2026-12-16T03:30:00.000Z');
  let sawMarkerDuringRestart = false;
  let midRestartFloor = '';
  const origRestart = fixture.manager.restart.bind(fixture.manager);
  fixture.manager.restart = (home: string) => {
    sawMarkerDuringRestart = readPlannedDaemonRestart(home, t0 + 1_000) !== null;
    // Simulate unreadable daemon state spanning > 90 s while the planned restart is running.
    checkActors(fixture.root, home, null, t0);
    midRestartFloor = checkActors(fixture.root, home, null, t0 + UNREADABLE_ACTORS_ROLLBACK_MS + 15_000).kind;
    return origRestart(home);
  };

  const io = testIo(fixture.root, ownerCaller);
  io.env = { HOME: fixture.home };
  const code = await runDaemon(['restart'], io, {
    home: fixture.home,
    program: fixture.program,
    service: fixture.manager,
    health: fixture.health,
    sleep: fixture.healthSleep,
    now: () => new Date(t0),
  });

  expect(code, io.out + io.err).toBe(0);
  expect(sawMarkerDuringRestart).toBe(true);
  expect(midRestartFloor).toBe('active');
  expect(floorState(fixture.root, fixture.home).kind).toBe('active');
  // Cleared once the restarted daemon answered so a later unplanned fault still trips.
  expect(existsSync(daemonPlannedRestartPath(fixture.home))).toBe(false);
});

test('team daemon restart --dry-run writes no planned-restart marker', async () => {
  const fixture = refreshFixture(false, true, process.cwd());
  scratch.push(fixture.base);
  fixture.seedPrevious();

  const io = testIo(fixture.root, ownerCaller);
  io.env = { HOME: fixture.home };
  const code = await runDaemon(['restart', '--dry-run'], io, {
    home: fixture.home,
    program: fixture.program,
    service: fixture.manager,
    health: fixture.health,
    sleep: fixture.healthSleep,
    now: () => new Date('2026-12-16T03:30:00.000Z'),
  });

  expect(code, io.out + io.err).toBe(0);
  expect(existsSync(daemonPlannedRestartPath(fixture.home))).toBe(false);
});

test('team daemon install writes the planned-restart marker during install and clears it once answered', async () => {
  const fixture = refreshFixture(false, false, process.cwd());
  scratch.push(fixture.base);
  messageKeyOf(fixture.home);
  expect(activate(fixture.root, { home: fixture.home, build: 'b', actors: () => [daemonAtFloor] }).kind).toBe('activated');

  const t0 = Date.parse('2026-12-16T03:30:00.000Z');
  let sawMarkerDuringInstall = false;
  let midInstallFloor = '';
  const origInstall = fixture.manager.install.bind(fixture.manager);
  fixture.manager.install = (home, program) => {
    const marker = readPlannedDaemonRestart(home, t0 + 1_000);
    sawMarkerDuringInstall = marker !== null && marker.reason === 'install';
    checkActors(fixture.root, home, null, t0);
    midInstallFloor = checkActors(fixture.root, home, null, t0 + UNREADABLE_ACTORS_ROLLBACK_MS + 15_000).kind;
    return origInstall(home, program);
  };

  const io = testIo(fixture.root, ownerCaller);
  io.env = { HOME: fixture.home };
  const code = await runDaemon(['install', '--json'], io, {
    home: fixture.home,
    program: fixture.program,
    service: fixture.manager,
    health: fixture.health,
    sleep: fixture.healthSleep,
    now: () => new Date(t0),
  });

  expect(code, io.out + io.err).toBe(0);
  expect(sawMarkerDuringInstall).toBe(true);
  expect(midInstallFloor).toBe('active');
  expect(floorState(fixture.root, fixture.home).kind).toBe('active');
  expect(existsSync(daemonPlannedRestartPath(fixture.home))).toBe(false);
});

test('one planned restart covers every active root the restarting daemon hosts without darkening any of them', async () => {
  const fixture = refreshFixture(false, true, process.cwd());
  scratch.push(fixture.base);
  fixture.seedPrevious();
  messageKeyOf(fixture.home);

  // Four active roots hosted under the same machine daemon home.
  const roots = [fixture.root];
  for (const name of ['root-b', 'root-c', 'root-d']) {
    const extra = join(fixture.base, name);
    mkdirSync(extra, { recursive: true });
    roots.push(extra);
  }
  for (const root of roots) {
    expect(activate(root, { home: fixture.home, build: 'b', actors: () => [daemonAtFloor] }).kind).toBe('activated');
  }

  const t0 = Date.parse('2026-12-16T03:30:00.000Z');
  const midStates: string[] = [];
  const origRestart = fixture.manager.restart.bind(fixture.manager);
  fixture.manager.restart = (home: string) => {
    // Simulate unreadable daemon state spanning > 90 s across every hosted root during one restart.
    for (const root of roots) checkActors(root, home, null, t0);
    for (const root of roots) {
      midStates.push(checkActors(root, home, null, t0 + UNREADABLE_ACTORS_ROLLBACK_MS + 20_000).kind);
    }
    return origRestart(home);
  };

  const io = testIo(fixture.root, ownerCaller);
  io.env = { HOME: fixture.home };
  const code = await runDaemon(['restart'], io, {
    home: fixture.home,
    program: fixture.program,
    service: fixture.manager,
    health: fixture.health,
    sleep: fixture.healthSleep,
    now: () => new Date(t0),
  });

  expect(code, io.out + io.err).toBe(0);
  expect(midStates).toEqual(['active', 'active', 'active', 'active']);
  for (const root of roots) {
    expect(floorState(root, fixture.home).kind).toBe('active');
  }
  expect(existsSync(daemonPlannedRestartPath(fixture.home))).toBe(false);
});

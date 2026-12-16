// Covers floor-actor core identity reading (src/queue/floor-actors.ts, src/daemon/state.ts):
// liveFloorActors validates only core daemon identity (format, pid, version, floorLevel) so a
// malformed or >64 KiB roots[] section cannot make actors unreadable and roll active queues back
// to dark, while genuinely corrupt, symlinked, or below-floor records still fail closed.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonStatePath } from '../src/daemon/paths.ts';
import { DAEMON_STATE_BYTES, readDaemonState } from '../src/daemon/state.ts';
import { activate, checkActors, floorState } from '../src/queue/floor.ts';
import { liveFloorActors } from '../src/queue/floor-actors.ts';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeHome(): { base: string; home: string; root: string; stateFile: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'floor-core-read-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const stateFile = daemonStatePath(home);
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  mkdirSync(join(root, '.agents'), { recursive: true });
  return { base, home, root, stateFile };
}

function activateRoot(root: string, home: string): void {
  const out = activate(root, {
    home,
    build: '0.5.26-test',
    actors: () => [{ kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26-test', level: 3 }],
  });
  expect(out.kind).toBe('activated');
}

describe('liveFloorActors core daemon identity read', () => {
  test('a malformed roots[] or stuck[] section never makes liveFloorActors unreadable while readDaemonState stays strict', () => {
    const { home, root, stateFile } = makeHome();
    activateRoot(root, home);
    const malformedRows = {
      format: 1,
      pid: process.pid,
      uid: process.getuid?.() ?? 501,
      since: '2026-12-16T03:30:00.000Z',
      startedBy: 'service-manager',
      version: '0.5.26-test',
      heartbeatAt: '2026-12-16T03:35:00.000Z',
      socket: join(home, 'daemon.sock'),
      floorLevel: 3,
      features: { broker: 'off' },
      stuck: 'malformed-stuck',
      roots: [{ root, send: 'future-enum', bus: 123, why: 42 }],
    };
    writeFileSync(stateFile, `${JSON.stringify(malformedRows)}\n`);

    // Full state reader remains strict.
    expect(readDaemonState(home).kind).toBe('unreadable');
    // Core floor-actor reader still reads live daemon identity at floor level 3 and checkActors keeps active.
    const actors = liveFloorActors(root, home);
    expect(actors).toEqual([
      { kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26-test', level: 3 },
    ]);
    expect(checkActors(root, home, actors, 1_000).kind).toBe('active');
    expect(checkActors(root, home, actors, 120_000).kind).toBe('active');

    // Non-array roots also cannot hide core identity.
    writeFileSync(stateFile, `${JSON.stringify({ ...malformedRows, roots: 'not-an-array' })}\n`);
    expect(readDaemonState(home).kind).toBe('unreadable');
    expect(liveFloorActors(root, home)).toEqual([
      { kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26-test', level: 3 },
    ]);
  });

  test('an oversized (>64 KiB) daemon.json from many roots[] rows still answers core floor actors', () => {
    const { home, root, stateFile } = makeHome();
    activateRoot(root, home);
    const roots = Array.from({ length: 80 }, (_, idx) => ({
      root: `/synthetic/workspace/team-project-${String(idx).padStart(2, '0')}`,
      team: `team-project-${String(idx).padStart(2, '0')}`,
      send: 'serving',
      bus: 'serving',
      why: null,
      detail: 'x'.repeat(1000),
    }));
    const text = `${JSON.stringify({
      format: 1,
      pid: process.pid,
      uid: process.getuid?.() ?? 501,
      since: '2026-12-16T03:30:00.000Z',
      startedBy: 'service-manager',
      version: '0.5.26-test',
      heartbeatAt: '2026-12-16T03:35:00.000Z',
      socket: join(home, 'daemon.sock'),
      floorLevel: 3,
      features: { broker: 'off' },
      stuck: [],
      roots,
    })}\n`;
    expect(Buffer.byteLength(text)).toBeGreaterThan(DAEMON_STATE_BYTES);
    writeFileSync(stateFile, text);

    expect(readDaemonState(home).kind).toBe('unreadable');
    const actors = liveFloorActors(root, home);
    expect(actors).toEqual([
      { kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26-test', level: 3 },
    ]);
    expect(checkActors(root, home, actors, 120_000).kind).toBe('active');
  });

  test('corrupt, symlinked, below-floor, or missing-floorLevel records still fail closed', () => {
    const { base, home, root, stateFile } = makeHome();

    // Missing file -> empty list (no live daemon).
    expect(liveFloorActors(root, home)).toEqual([]);

    // Below-floor level (even with malformed roots) MUST still roll an active root back to dark.
    activateRoot(root, home);
    writeFileSync(stateFile, JSON.stringify({
      format: 1, pid: process.pid, version: '0.5.25', floorLevel: 2, roots: 'bad',
    }));
    const below = liveFloorActors(root, home);
    expect(below).toEqual([{ kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.25', level: 2 }]);
    expect(checkActors(root, home, below, 1_000).kind).toBe('dark');
    expect(floorState(root, home).kind).toBe('dark');

    // Missing or malformed floorLevel -> level: null -> rolls an active root back to dark.
    for (const badLevel of [undefined, null, '3', 0, -1]) {
      activateRoot(root, home);
      writeFileSync(stateFile, JSON.stringify({
        format: 1, pid: process.pid, version: '0.5.26', ...(badLevel === undefined ? {} : { floorLevel: badLevel }),
      }));
      const unknownLevel = liveFloorActors(root, home);
      expect(unknownLevel).toEqual([{ kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26', level: null }]);
      expect(checkActors(root, home, unknownLevel, 1_000).kind).toBe('dark');
    }

    // Corrupt JSON, wrong format, invalid pid, empty version, >1 MiB -> null (fail closed).
    for (const bad of [
      '{not-json',
      JSON.stringify({ format: 2, pid: process.pid, version: '0.5.26', floorLevel: 3 }),
      JSON.stringify({ format: 1, pid: 'nope', version: '0.5.26', floorLevel: 3 }),
      JSON.stringify({ format: 1, pid: process.pid, version: '', floorLevel: 3 }),
      JSON.stringify({ format: 1, pid: process.pid, version: '0.5.26', floorLevel: 3, pad: 'x'.repeat(1024 * 1024 + 16) }),
    ]) {
      writeFileSync(stateFile, bad);
      expect(liveFloorActors('/r/a', home)).toBeNull();
    }

    // Symlink -> null (fail closed via O_NOFOLLOW).
    const target = join(base, 'target.json');
    writeFileSync(target, JSON.stringify({ format: 1, pid: process.pid, version: '0.5.26', floorLevel: 3 }));
    rmSync(stateFile);
    symlinkSync(target, stateFile);
    expect(liveFloorActors('/r/a', home)).toBeNull();
  });
});

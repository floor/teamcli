// Covers moving per-root status rows out of the fixed-size core daemon.json into their own
// bounded, epoch-checked companion file (daemon.roots.json): daemon.json stays fixed-size at
// any root count (never hitting the 64 KiB checkStateSize cap at 50+ roots), while missing,
// corrupt, oversized, or predecessor-epoch daemon.roots.json never makes liveness unreadable.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { daemonHealth } from '../src/daemon/health.ts';
import { startMachineDaemon } from '../src/daemon/host.ts';
import { daemonStatePath } from '../src/daemon/paths.ts';
import { readDaemonState, writeDaemonState, type DaemonRootState, type DaemonState } from '../src/daemon/state.ts';
import { liveFloorActors } from '../src/queue/floor-actors.ts';
import { activate, checkActors } from '../src/queue/floor.ts';

const DAEMON_ROOTS_BYTES = 4 * 1024 * 1024;
const daemonRootsPath = (home: string): string => join(dirname(daemonStatePath(home)), 'daemon.roots.json');

const AT = '2026-12-16T03:30:00.000Z';
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeRootRow(idx: number): DaemonRootState {
  const name = `team-project-${String(idx).padStart(3, '0')}`;
  const root = `/synthetic/workspace/${name}`;
  return {
    root,
    source: 'registry',
    team: name,
    send: 'serving',
    bus: 'serving',
    why: null,
    sendWhy: null,
    busWhy: null,
    sendFailedAt: null,
    busFailedAt: null,
    watch: {
      routeId: `${name}:${name}`,
      root,
      team: name,
      session: name,
      phase: 'running',
      startedAt: AT,
      lastCycleAt: AT,
      intervalSeconds: 30,
      ordinaryIntervalSeconds: 30,
      lastCycleOutcome: 'pass',
      cycles: 100,
      failures: 0,
      effects: 'open',
      required: true,
      why: null,
    },
    firstPass: { running: false, scanned: 500, doneAt: AT, errors: false },
    chores: {
      mode: 'shared',
      state: 'ok',
      pid: process.pid,
      startedAt: AT,
      heartbeatAt: AT,
      rssBytes: 200_000_000,
      busy: null,
      restarts: 0,
      missed: 0,
      lastPassAt: AT,
      lastPass: ['fallback: drained 10 records in 20ms'],
      lastChore: { name: 'presence', at: AT, ms: 12 },
      presence: { at: AT, ms: 12, proved: 8, missed: 0 },
      markerCache: { read: 50, reused: 1000, cached: 40 },
      nextStartAt: null,
      why: null,
    },
  };
}

function makeState(home: string, rootCount: number): DaemonState {
  return {
    format: 1,
    pid: process.pid,
    uid: process.getuid?.() ?? 501,
    since: AT,
    startedBy: 'service-manager',
    version: '0.5.26-test',
    gitHead: '9351f0459',
    heartbeatAt: AT,
    heartbeatSeconds: 5,
    socket: join(home, 'daemon.sock'),
    floorLevel: 3,
    features: { broker: 'off', watch: 'on' },
    stuck: [],
    roots: Array.from({ length: rootCount }, (_, idx) => makeRootRow(idx)),
  };
}

describe('separate bounded epoch-checked daemon.roots.json companion store', () => {
  test('80 hosted roots keep core daemon.json fixed-size (< 2 KiB, roots: []) and remain fully readable', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'daemon-roots-80-')));
    dirs.push(base);
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });

    const state80 = makeState(home, 80);
    // Previously this threw "exceeds 64 KiB" (~110 KiB inline).
    writeDaemonState(home, state80);

    const coreBytes = statSync(daemonStatePath(home)).size;
    expect(coreBytes).toBeLessThan(2048);
    const coreRaw = JSON.parse(readFileSync(daemonStatePath(home), 'utf8')) as { roots: unknown[]; floorLevel: number };
    expect(coreRaw.roots).toEqual([]);
    expect(coreRaw.floorLevel).toBe(3);

    expect(existsSync(daemonRootsPath(home))).toBe(true);
    const read = readDaemonState(home);
    expect(read.kind).toBe('ok');
    if (read.kind === 'ok') {
      expect(read.state.roots).toHaveLength(80);
      expect(read.state.roots[79]?.team).toBe('team-project-079');
    }
    expect(liveFloorActors('/synthetic/workspace/team-project-000', home)).toEqual([
      { kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26-test', level: 3 },
    ]);
  });

  test('missing, corrupt, oversized, or predecessor-epoch daemon.roots.json never makes core state or floor actors unreadable', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'daemon-roots-bad-')));
    dirs.push(base);
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });

    writeDaemonState(home, makeState(home, 4));
    const rootsFile = daemonRootsPath(home);

    const badPayloads: Array<string | null> = [
      null,
      '{corrupt-json',
      ' '.repeat(DAEMON_ROOTS_BYTES + 16),
      JSON.stringify({ format: 1, pid: process.pid + 99999, since: AT, roots: [makeRootRow(0)] }),
      JSON.stringify({ format: 1, pid: process.pid, since: '2020-01-01T00:00:00.000Z', roots: [makeRootRow(0)] }),
      JSON.stringify({ format: 1, pid: process.pid, since: AT, roots: 'not-an-array' }),
    ];

    for (const bad of badPayloads) {
      if (bad === null) unlinkSync(rootsFile);
      else writeFileSync(rootsFile, bad, { mode: 0o600 });

      const read = readDaemonState(home);
      expect(read.kind).toBe('ok');
      if (read.kind === 'ok') expect(read.state.roots).toEqual([]);
      expect(liveFloorActors('/synthetic/workspace/team-project-000', home)).toEqual([
        { kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26-test', level: 3 },
      ]);
    }
  });

  test('startMachineDaemon writes fixed-size daemon.json + daemon.roots.json and removes both on clean close', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'daemon-roots-live-')));
    dirs.push(base);
    const home = join(base, 'home');
    const root = join(base, 'repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(root, '.agents'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
session: acme
coordinator: seat-lead
operator: seat-lead
workspace:
  mode: shared
seats:
  - name: seat-lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    launch: claude
`);

    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.26-test',
      heartbeatMs: 50,
      restoreSweep: false,
      presenceHosting: false,
      choresHosting: false,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const h = await daemonHealth(home);
        if (h.roots[0]?.send === 'serving' && h.roots[0]?.bus === 'serving') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const coreRaw = JSON.parse(readFileSync(daemonStatePath(home), 'utf8')) as { roots: unknown[] };
      expect(coreRaw.roots).toEqual([]);
      expect(existsSync(daemonRootsPath(home))).toBe(true);

      const read = readDaemonState(home);
      expect(read.kind).toBe('ok');
      if (read.kind === 'ok') {
        expect(read.state.roots).toHaveLength(1);
        expect(read.state.roots[0]?.send).toBe('serving');
      }
    } finally {
      await started.daemon.close();
    }
    expect(existsSync(daemonStatePath(home))).toBe(false);
    expect(existsSync(daemonRootsPath(home))).toBe(false);
  }, 15_000);

  test('old-format daemon.json with inline roots and no daemon.roots.json is read by status, health, and floor actors', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'daemon-roots-legacy-')));
    dirs.push(base);
    const home = join(base, 'home');
    const root = join(base, 'repo');
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    mkdirSync(join(root, '.agents'), { recursive: true });

    const activated = activate(root, {
      home,
      build: '0.5.26-test',
      actors: () => [{ kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26-test', level: 3 }],
    });
    expect(activated.kind).toBe('activated');

    // Write an older-build daemon.json directly with inline roots[] and NO daemon.roots.json.
    const legacy = makeState(home, 2);
    writeFileSync(daemonStatePath(home), `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
    expect(existsSync(daemonRootsPath(home))).toBe(false);

    const read = readDaemonState(home);
    expect(read.kind).toBe('ok');
    if (read.kind === 'ok') {
      expect(read.state.roots).toHaveLength(2);
      expect(read.state.roots.map((r) => r.team)).toEqual(['team-project-000', 'team-project-001']);
    }

    const health = await daemonHealth(home, { timeoutMs: 50 });
    expect(health.state).toBe('running');
    expect(health.roots).toHaveLength(2);
    expect(health.roots.map((r) => r.team)).toEqual(['team-project-000', 'team-project-001']);

    const actors = liveFloorActors(root, home);
    expect(actors).toEqual([
      { kind: 'daemon', name: 'daemon', pid: process.pid, build: '0.5.26-test', level: 3 },
    ]);
    expect(checkActors(root, home, actors, 120_000).kind).toBe('active');
  });
});

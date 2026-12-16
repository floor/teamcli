// Virtual clock, synthetic daemon/children, no CLI or live pane. A healthy chores heartbeat
// cannot prove that the watch it carries still completes passes.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWatch, realWatchSources } from '../src/commands/watch.ts';
import { runStatus } from '../src/commands/status.ts';
import { startMachineDaemon } from '../src/daemon/host.ts';
import type { DaemonHealth } from '../src/daemon/health.ts';
import type { ChoresChildMessage } from '../src/daemon/chores/protocol.ts';
import type { ChoresChild, ChoresChildEvent } from '../src/daemon/chores/spawn.ts';
import { readDaemonState } from '../src/daemon/state.ts';
import { hostedWatchNotes, hostedWatchRunning } from '../src/daemon/watch_display.ts';
import { createHostedWatch } from '../src/daemon/watch.ts';
import { readWatchState } from '../src/daemon/chores/protocol.ts';
import { createStuckBook } from '../src/daemon/stuck-child.ts';
import type { HostedWatchState } from '../src/watch/hosted.ts';
import { testIo } from './helpers.ts';

const START = Date.parse('2026-12-14T11:26:00Z');
// Served pacing plus pass allowance (ef7b22976): three retained wait intervals
// plus one ordinary pass interval, independently of the child's heartbeat.
const INTERVAL = 120_000;
const STALLED = 480_000; // 3 x 120 s wait + 120 s ordinary pass.
const SLOW_STALLED = 840_000; // 3 x 240 s wait + 120 s ordinary pass.
const LONG_WAIT = 720_000;
const LONG_STALLED = 2_280_000; // 3 x 720 s served wait + 120 s ordinary pass.
const TEAM = `format: 1
entity: fixture-entity
project: fixture-project
session: fixture-session
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: antigravity
    vendor: google
    model: Gemini Neon
    version: "4"
    launch: agy
    delivery_order: [drop]
`;
const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close(); });
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'watch-cycle-')));
  clean.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.agents/team.yaml'), TEAM);
  return { root, home };
}
function state(root: string, last = START): HostedWatchState {
  return { routeId: 'fixture-route', root, team: 'fixture-project', session: 'fixture-session',
    phase: 'running', startedAt: new Date(START).toISOString(), lastCycleAt: new Date(last).toISOString(),
    intervalSeconds: 120, ordinaryIntervalSeconds: 120, lastCycleOutcome: 'pass', cycles: 1, failures: 0, effects: 'open', required: true, why: null };
}
function health(root: string, watch: HostedWatchState, now: number): DaemonHealth {
  return { daemon: 'teamcli', socket: 'fixture-socket', state: 'running', running: true, pid: 7, uid: null,
    since: new Date(START).toISOString(), startedBy: 'fixture', version: 'fixture', gitHead: null,
    heartbeatAt: new Date(now).toISOString(), heartbeatSeconds: 5, features: { broker: 'absent', watch: 'on' },
    stuck: [], roots: [{ root, team: 'fixture-project', send: 'serving', bus: 'serving', why: null, watch }],
    probe: { state: 'answered', at: new Date(now).toISOString() }, why: null } as DaemonHealth;
}
async function until(check: () => boolean, why: string) {
  const end = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error(why);
    await Bun.sleep(5);
  }
}

test('a registered but stalled watch is not called running by either reader', async () => {
  const { root, home } = fixture();
  const now = START + STALLED;
  const reading = health(root, state(root), now);
  const io = testIo(root, { kind: 'owner' });
  expect(await runWatch(['--session', 'fixture-session'], io,
    { ...realWatchSources, home, now: () => new Date(now), daemonHealth: async () => reading })).toBe(0);
  expect(io.out).toContain('stalled');
  expect(io.out).not.toContain('running in the daemon');
  expect(hostedWatchRunning(reading, root, 'fixture-session')).toBe(false);
  expect(hostedWatchNotes(reading, new Date(now)).join('\n')).toContain('stalled');
  expect(hostedWatchNotes(reading, new Date(now)).join('\n')).not.toContain('running in the daemon');
  for (const flags of [[], ['--json']]) {
    const status = testIo(root, { kind: 'owner' });
    await runStatus(flags, status, { home, now: () => new Date(now), branch: () => null,
      standing: () => ({ kind: 'none' }), daemonHealth: async () => reading,
      live: () => ({ running: true, agents: [], workspaces: [], screens: {} }),
    });
    expect(status.out, status.err).toContain('stalled');
    expect(status.out).not.toContain('running in the daemon');
  }
});

test('a slower paced watch is judged by its own interval, and a fresh cycle clears the warning', () => {
  const { root } = fixture();
  // Internal watch metadata, not a new team setting. The pass chose a 240 s interval.
  const slow = { ...state(root), intervalSeconds: 240 };
  const before = health(root, slow, START + SLOW_STALLED - 1);
  expect(hostedWatchRunning(before, root, 'fixture-session')).toBe(true);
  expect(hostedWatchNotes(before, new Date(START + SLOW_STALLED - 1)).join('\n')).not.toContain('stalled');
  const due = health(root, slow, START + SLOW_STALLED);
  expect(hostedWatchRunning(due, root, 'fixture-session')).toBe(false);
  expect(hostedWatchNotes(due, new Date(START + SLOW_STALLED)).join('\n')).toContain('stalled');
  const fresh = health(root, { ...slow, lastCycleAt: new Date(START + SLOW_STALLED).toISOString(), cycles: 2 }, START + SLOW_STALLED);
  expect(hostedWatchRunning(fresh, root, 'fixture-session')).toBe(true);
  expect(hostedWatchNotes(fresh, new Date(START + SLOW_STALLED)).join('\n')).not.toContain('stalled');
});

test('the daemon replaces a stalled watch even while its child keeps heartbeating, and passes resume', async () => {
  const { root, home } = fixture();
  const other = fixture().root;
  let at = START;
  let kills = 0;
  let starts = 0;
  let beats = 0;
  let otherKills = 0;
  const started = await startMachineDaemon({ home, roots: [root, other], startedBy: 'fixture', version: 'fixture',
    now: () => new Date(at), heartbeatMs: 20, restoreSweep: false, choresHosting: true, watchHosting: true,
    sendStart: async () => ({ kind: 'already-running', socketPath: join(home, 'send.sock'), pid: null }),
    initialBusStart: async () => ({ kind: 'busy' }), choresCpuTimeOf: () => null,
    choresFactory: spawn => {
      const childRoot = spawn.config.routes[0]!.root;
      const target = childRoot === root;
      const generation = target ? ++starts : 0;
      const listeners = new Set<(event: ChoresChildEvent) => void>();
      let alive = true;
      let finish!: () => void;
      const exited = new Promise<void>(resolve => { finish = resolve; });
      const emit = (message: ChoresChildMessage) => { for (const listen of listeners) listen({ kind: 'message', message }); };
      const child: ChoresChild = { pid: 40_000 + generation, get alive() { return alive; }, exited,
        subscribe: listen => { listeners.add(listen); return () => { listeners.delete(listen); }; },
        send: message => {
          if (!alive) return false;
          if (message.type === 'tick') {
            emit({ type: 'ready', pid: child.pid!, at: new Date(at).toISOString() });
            emit({ type: 'heartbeat', at: new Date(at).toISOString(), rssBytes: 1024, busy: null,
              markerCache: null, cpuMs: ++beats });
            // The first generation repeats an old pass while heartbeating; its replacement
            // completes fresh passes. No permission, admission or pane action is involved.
            emit({ type: 'watch-state', root: childRoot, state: state(childRoot, target && generation === 1 ? START : at) });
          }
          return true;
        },
        kill: () => {
          if (target) kills++;
          else otherKills++;
          alive = false;
          queueMicrotask(() => { for (const listen of listeners) listen({ kind: 'exit', code: 0, signal: null }); finish(); });
        },
      };
      return child;
    },
  });
  if (started.kind !== 'serving') throw new Error(`synthetic daemon did not bind: ${JSON.stringify(started)}`);
  clean.push(() => started.daemon.close());
  await until(() => beats >= 2, 'child did not heartbeat');
  at = START + STALLED - 1;
  await until(() => { const r = readDaemonState(home); return r.kind === 'ok' && r.state.heartbeatAt === new Date(at).toISOString(); }, 'beat did not advance');
  expect(kills).toBe(0);
  at++;
  await until(() => starts === 2, 'a heartbeating child with a stopped watch was never replaced');
  await until(() => { const r = readDaemonState(home); return r.kind === 'ok' && r.state.roots[0]?.watch?.lastCycleAt === new Date(at).toISOString(); }, 'replacement never completed a fresh pass');
  expect(kills).toBe(1);
  expect(otherKills).toBe(0);
  const record = readDaemonState(home);
  expect(record.kind === 'ok' ? record.state.roots.find(row => row.root === root)?.watch : null)
    .toMatchObject({ phase: 'running', lastCycleOutcome: 'pass', intervalSeconds: 120 });
}, 15_000);

test('the actual paced interval crosses the child protocol and the daemon state record', async () => {
  const { root } = fixture();
  const host = createHostedWatch({ route: { root, team: 'fixture-project', session: 'fixture-session', seats: ['lead'] },
    now: () => new Date(START),
    run: async loop => {
      loop.paced?.(240, 120);
      loop.cycled(new Date(START));
      await loop.wait(240_000);
      return 0;
    },
  });
  try {
    expect(host.state()).toMatchObject({ intervalSeconds: 240, ordinaryIntervalSeconds: 120, cycles: 1 });
    expect(readWatchState(host.state())).toMatchObject({ intervalSeconds: 240, ordinaryIntervalSeconds: 120 });
    // Older records remain readable; malformed new metadata is not accepted as a pace.
    expect(readWatchState({ ...host.state(), intervalSeconds: undefined })).not.toBeNull();
    expect(readWatchState({ ...host.state(), intervalSeconds: -1 })).toBeNull();
  } finally { await host.stop('fixture finished'); }
});

test('stalled cycle recovery keeps the existing three restarts per hour cap', () => {
  const book = createStuckBook();
  const facts = { nowMs: START + STALLED, watchPhase: 'running', watchProgressAtMs: null,
    watchLastCycleAtMs: START, watchCycleLimitMs: STALLED, cycles: 1, missed: 0,
    watchStartLimitMs: 120_000, childLateLimit: 30, child: 'chores' as const };
  for (let i = 0; i < 3; i++) {
    expect(book.consider('fixture-root', facts).action).toBe('restart');
    book.committed('fixture-root', facts.nowMs);
  }
  expect(book.consider('fixture-root', facts).action).toBe('leave');
  expect(book.consider('fixture-root', facts).action).toBe('none');
});

test('a watch hosted without a dedicated child leaves at its seam and resumes without a second run', async () => {
  const { root, home } = fixture();
  let at = START;
  let runs = 0;
  let active = 0;
  let mostActive = 0;
  const started = await startMachineDaemon({ home, roots: [root], startedBy: 'fixture', version: 'fixture',
    now: () => new Date(at), heartbeatMs: 20, restoreSweep: false, choresHosting: false, watchHosting: true,
    sendStart: async () => ({ kind: 'already-running', socketPath: join(home, 'send.sock'), pid: null }),
    initialBusStart: async () => ({ kind: 'busy' }),
    hostedWatch: () => ({ effects: 'blocked', run: async loop => {
      const generation = ++runs;
      const wait = generation === 1 ? LONG_WAIT : INTERVAL;
      mostActive = Math.max(mostActive, ++active);
      try {
        do {
          loop.cycled(new Date(at));
          // As the real watch does, announce the chosen served wait and ordinary
          // pace explicitly; wait() itself does not publish pacing metadata.
          loop.paced?.(wait / 1000, INTERVAL / 1000);
        } while (await loop.wait(wait));
        return 0;
      } finally { active--; }
    } }),
  });
  if (started.kind !== 'serving') throw new Error(`synthetic daemon did not bind: ${JSON.stringify(started)}`);
  clean.push(() => started.daemon.close());
  // The actual wait is longer than the ordinary pace. At the old ordinary-only
  // deadline it must still be left alone, then recover at the served-wait bound.
  at = START + STALLED;
  await until(() => { const r = readDaemonState(home); return r.kind === 'ok' && r.state.heartbeatAt === new Date(at).toISOString(); }, 'the served wait was not observed');
  expect(runs).toBe(1);
  at = START + LONG_STALLED;
  await until(() => runs === 2, 'the stalled in-process watch did not leave and restart');
  await until(() => { const r = readDaemonState(home); return r.kind === 'ok' && r.state.roots[0]?.watch?.lastCycleAt === new Date(at).toISOString(); }, 'no fresh pass after the fault');
  expect(mostActive).toBe(1);
  expect(active).toBe(1);
}, 15_000);

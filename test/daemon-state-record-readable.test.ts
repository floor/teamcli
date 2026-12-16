// The 2026-12-16 multi-root diagnostics regression: a real daemon writes more than the old
// 64 KiB state-reader ceiling after receiving one bounded stats frame per root.
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runQueues } from '../src/commands/queues.ts';
import { liveFloorActors } from '../src/queue/floor-actors.ts';
import { runDaemon } from '../src/commands/daemon.ts';
import { startMachineDaemon } from '../src/daemon/host.ts';
import { daemonStatePath } from '../src/daemon/paths.ts';
import { readDaemonState, writeDaemonState, type DaemonState } from '../src/daemon/state.ts';
import type { ChoresChild, ChoresChildEvent } from '../src/daemon/chores/spawn.ts';
import { createFallbackStats, fallbackSync, FALLBACK_PHASES } from '../src/diagnostics/fallback-stats.ts';
import { testIo } from './helpers.ts';

const AT = '2026-12-16T00:00:00.000Z';

async function sample() {
  const collector = createFallbackStats(AT, 2000);
  await collector.run(async () => { for (const phase of FALLBACK_PHASES) fallbackSync(phase, () => {}); });
  return collector.reading();
}

function baseRecord(home: string): DaemonState {
  return { format: 1, pid: process.pid, uid: process.getuid?.() ?? -1, since: AT,
    startedBy: 'manual', version: 'fixture', heartbeatAt: AT, socket: join(home, 'daemon.sock'),
    features: { broker: 'absent' }, stuck: [], roots: [{ root: join(home, 'repo'), team: 'synthetic',
      send: 'serving', bus: 'serving', why: null, chores: { mode: 'shared', state: 'ok', pid: null,
        startedAt: AT, heartbeatAt: AT, rssBytes: 0, busy: null, restarts: 0, missed: 0,
        lastPassAt: AT, lastPass: [], lastChore: null, presence: null, markerCache: null,
        nextStartAt: null, why: null } }] };
}

test('real daemon writer remains readable by text and JSON status with multi-root fallback stats', async () => {
  // Short synthetic home also keeps the session socket independent of a long seat TMPDIR.
  const base = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'dsr-'))), home = join(base, 'h');
  const roots: string[] = [], stats = await sample();
  const children: Array<{ roots: string[]; emit: (event: ChoresChildEvent) => void }> = [];
  mkdirSync(home);
  for (let i = 0; i < 12; i++) {
    const root = join(base, `r${i}`); roots.push(root); mkdirSync(join(root, '.agents'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root, env: { PATH: process.env.PATH, HOME: home, LANG: 'C' } });
    writeFileSync(join(root, '.agents/team.yaml'), `format: 1\nproject: synthetic-${i}\nsession: synthetic-${i}\ncoordinator: lead\noperator: lead\nworkspace:\n  mode: shared\nseats:\n  - name: lead\n    role: coordinator\n    leads: true\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: "6.1"\n    launch: codex\n`);
  }
  const started = await startMachineDaemon({ home, roots, version: 'fixture', heartbeatMs: 25,
    restoreSweep: false, presenceHosting: false, choresHosting: true, choresCpuTimeOf: () => 0,
    sendHost: { home, socketsDir: join(home, 'sockets'), now: () => new Date(), agents: () => [],
      processInfo: () => null, deliver: async () => ({ ok: false, reason: 'synthetic' }),
      native: { status: () => null, typeText: () => false, pressEnter: () => false, wait: async () => {} } },
    choresFactory: input => {
      let listener: ((event: ChoresChildEvent) => void) | undefined, alive = true, release!: () => void;
      const exited = new Promise<void>(resolve => { release = resolve; });
      const child: ChoresChild = { pid: null, get alive() { return alive; }, exited,
        subscribe: fn => { listener = fn; return () => { listener = undefined; }; },
        send: message => { if (message.type === 'stop') child.kill('done'); return alive; },
        kill: () => { alive = false; listener?.({ kind: 'exit', code: 0, signal: null }); release(); } };
      children.push({ roots: input.config.routes.map(route => route.root), emit: event => listener?.(event) });
      return child;
    } });
  if (started.kind !== 'serving') { rmSync(base, { recursive: true, force: true }); throw new Error(`daemon start: ${started.kind}`); }
  try {
    const childrenDeadline = Date.now() + 5000;
    while (children.flatMap(child => child.roots).length < 12) {
      if (Date.now() > childrenDeadline) throw new Error('the chores fleet did not start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    for (const child of children) for (const root of child.roots) {
      child.emit({ kind: 'message', message: { type: 'fallback-stats', root, stats } });
    }
    const deadline = Date.now() + 5000;
    while (!readFileSync(daemonStatePath(home), 'utf8').includes('"fallback"') && !require('node:fs').existsSync(join(home, '.config/team/daemon.stats.json'))) {
      if (Date.now() > deadline) throw new Error('the real heartbeat writer did not persist child statistics');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const bytes = statSync(daemonStatePath(home)).size;
    console.log(JSON.stringify({ diagnostic: 'daemon state with twelve roots', bytes }));

    for (const args of [['status'], ['status', '--json']]) {
      const io = testIo(roots[0]!, { kind: 'owner' });
      const code = await runDaemon(args, io, { home, version: 'fixture' });
      expect(io.out).not.toContain('unknown'); expect(code).toBe(0);
      if (args.includes('--json')) {
        const body = JSON.parse(io.out); expect(body.daemon.state).toBe('running'); expect(body.daemon.roots).toHaveLength(12);
        expect(body.daemon.roots.every((root: {chores?: {fallback?: unknown}}) => root.chores?.fallback)).toBe(true);
      } else expect(io.out).toContain('team daemon: running');
    }
    expect(bytes).toBeLessThanOrEqual(64 * 1024);
    const read = readDaemonState(home); expect(read.kind).toBe('ok');
    expect(liveFloorActors(roots[0]!, home)?.[0]?.kind).toBe('daemon');
    const queues = testIo(roots[0]!, { kind: 'owner' });
    expect(await runQueues(['status'], queues, { home })).toBe(0);
    expect(queues.out).not.toContain('daemon state record');
  } finally { await started.daemon.close(); rmSync(base, { recursive: true, force: true }); }
}, 20_000);

test('future optional diagnostics and extra fields never hide the required daemon or chores state', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsr-extra-'))), home = join(base, 'h');
  try {
    const record = baseRecord(home), stats = await sample();
    const future = { ...record, futureTop: { value: true }, roots: record.roots.map(root => ({ ...root,
      futureRoot: 'additive', chores: { ...root.chores!, futureChore: true,
        fallback: { last: { ...stats, phases: [...stats.phases, { phase: 'future-phase', value: 1 }] }, slowest: stats } } })) };
    writeDaemonState(home, future);
    const read = readDaemonState(home); expect(read.kind).toBe('ok');
    if (read.kind === 'ok') expect(read.state.roots[0]!.chores?.state).toBe('ok');
    const broken = { ...future, pid: 'invalid' };
    writeFileSync(daemonStatePath(home), JSON.stringify(broken));
    expect(readDaemonState(home).kind).toBe('unreadable');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

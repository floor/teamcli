import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWatchState } from '../src/daemon/chores/protocol.ts';
import { routeOf } from '../src/daemon/routes.ts';
import { readDaemonState, writeDaemonState } from '../src/daemon/state.ts';
import { createHostedWatch, createWatchPassGate, type HostedWatch } from '../src/daemon/watch.ts';
import type { HostedLoop, HostedWatchState } from '../src/watch/hosted.ts';

const AT = '2026-12-16T12:00:00.000Z';
const ROUTE = routeOf('/synthetic/root', 'synthetic', 'synthetic', ['worker']);
const hosts: HostedWatch[] = [];
const dirs: string[] = [];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop('scene ended');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function legacy(): HostedWatchState {
  return { routeId: 'synthetic', root: ROUTE.root, team: ROUTE.team, session: ROUTE.session,
    phase: 'running', startedAt: AT, lastCycleAt: AT, cycles: 1, failures: 0,
    lastCycleOutcome: 'pass', effects: 'blocked', required: true, why: null };
}

describe('hosted watch next wait diagnostics', () => {
  test.each(['ordinary', 'cut-retry', 'startup-backlog'] as const)('%s names its actual due time independently of pace', async (reason) => {
    const seconds = reason === 'ordinary' ? 120 : 5;
    const reports: HostedWatchState[] = [];
    const host = createHostedWatch({
      route: ROUTE, now: () => new Date(AT),
      onWaitState: (state) => { reports.push(state); },
      run: async (loop) => {
        loop.cycled(new Date(AT));
        loop.paced?.(120, 120);
        await loop.wait(seconds * 1000, { between: true, reason });
        return 0;
      },
    });
    hosts.push(host);
    const due = new Date(Date.parse(AT) + seconds * 1000).toISOString();
    expect(host.state()).toMatchObject({ nextWaitAt: due, nextWaitReason: reason, intervalSeconds: 120 });
    expect(reports.at(-1)).toMatchObject({ nextWaitAt: due, nextWaitReason: reason });
    await host.stop('scene ended');
    expect(host.state().nextWaitAt).toBeUndefined();
    expect(host.state().nextWaitReason).toBeUndefined();
  });

  test('a nudge names due-now while queued at the gate and clears when the pass starts', async () => {
    let at = Date.parse(AT);
    const gate = createWatchPassGate({ maxConcurrent: 1, now: () => new Date(at) });
    let loopSeen!: HostedLoop;
    const target = createHostedWatch({ route: ROUTE, passGate: gate, now: () => new Date(at),
      run: async (loop) => {
        loopSeen = loop;
        loop.cycled(new Date(at));
        if (await loop.wait(120_000, { between: true, reason: 'ordinary' })) await loop.wait(60_000);
        return 0;
      } });
    hosts.push(target);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const holder = createHostedWatch({ route: routeOf('/synthetic/holder', 'holder', 'holder', []),
      passGate: gate, now: () => new Date(at), run: async () => { await held; return 0; } });
    hosts.push(holder);
    try {
      at += 1000;
      loopSeen.nudge?.();
      expect(target.state()).toMatchObject({ nextWaitAt: new Date(at).toISOString(), nextWaitReason: 'nudge', waitingAtGate: true });
      release();
      await flush();
      expect(target.state().nextWaitAt).toBeUndefined();
      expect(target.state().nextWaitReason).toBeUndefined();
    } finally { release(); }
  });

  test('child frames preserve the optional pair and accept older rows without it', () => {
    const pair = { nextWaitAt: AT, nextWaitReason: 'cut-retry' };
    expect(readWatchState({ ...legacy(), ...pair })).toMatchObject(pair);
    expect(readWatchState(legacy())).toEqual(legacy());
    expect(readWatchState({ ...legacy(), nextWaitAt: AT })).toBeNull();
    expect(readWatchState({ ...legacy(), ...pair, nextWaitAt: 'not-a-time' })).toBeNull();
    expect(readWatchState({ ...legacy(), ...pair, nextWaitReason: 'invented' })).toBeNull();
  });

  test('saved daemon watch rows retain the pair for status JSON', () => {
    const home = mkdtempSync(join(tmpdir(), 'watch-wait-state-'));
    dirs.push(home);
    const pair = { nextWaitAt: AT, nextWaitReason: 'startup-backlog' };
    const watch = { ...legacy(), ...pair } as HostedWatchState;
    writeDaemonState(home, { format: 1, pid: process.pid, uid: process.getuid!(), since: AT,
      startedBy: 'manual', version: 'synthetic', heartbeatAt: AT, socket: join(home, 'daemon.sock'),
      features: { broker: 'absent' }, stuck: [], roots: [{ root: ROUTE.root, team: ROUTE.team,
        send: 'serving', bus: 'serving', why: null, watch }] });
    const read = readDaemonState(home);
    expect(read.kind).toBe('ok');
    if (read.kind === 'ok') expect(read.state.roots[0]!.watch).toMatchObject(pair);
  });
});

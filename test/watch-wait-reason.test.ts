import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { serveChoresChild } from '../src/daemon/chores/child.ts';
import { readWatchState, type ChoresChildMessage } from '../src/daemon/chores/protocol.ts';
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

  test('each chosen wait reports once, with no extra reports during beats, nudge release or stop', async () => {
    let at = Date.parse(AT);
    let loopSeen!: HostedLoop;
    const reports: HostedWatchState[] = [];
    const host = createHostedWatch({ route: ROUTE, now: () => new Date(at),
      onWaitState: (state) => { reports.push(state); },
      run: async (loop) => {
        loopSeen = loop;
        do { loop.cycled(new Date(at)); }
        while (await loop.wait(10_000, { between: true, reason: 'ordinary' }));
        return 0;
      } });
    hosts.push(host);
    expect(reports).toHaveLength(1);
    for (let beat = 0; beat < 9; beat++) {
      at += 1000;
      host.tick(new Date(at));
    }
    expect(host.state().cycles).toBe(1);
    expect(reports).toHaveLength(1);
    loopSeen.nudge?.();
    await flush();
    expect(host.state().cycles).toBe(2);
    expect(reports).toHaveLength(2);
    expect(reports.map((state) => state.nextWaitReason)).toEqual(['ordinary', 'ordinary']);
    await host.stop('scene ended');
    expect(reports).toHaveLength(2);
  });

  test('the child pipe adds one frame per chosen wait and clears stale wait fields by the next beat after a nudge', async () => {
    const home = mkdtempSync(join(tmpdir(), 'watch-wait-pipe-'));
    dirs.push(home);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames: ChoresChildMessage[] = [];
    let text = '';
    stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      let end: number;
      while ((end = text.indexOf('\n')) >= 0) {
        frames.push(JSON.parse(text.slice(0, end)) as ChoresChildMessage);
        text = text.slice(end + 1);
      }
    });
    const watches = () => frames.filter((frame): frame is Extract<ChoresChildMessage, { type: 'watch-state' }> => frame.type === 'watch-state');
    let at = Date.parse(AT);
    let passes = 0;
    let choices = 0;
    let beats = 0;
    let loopSeen: HostedLoop | undefined;
    let release!: () => void;
    const heldPass = new Promise<void>((resolve) => { release = resolve; });
    const until = async (check: () => boolean): Promise<void> => {
      const deadline = Date.now() + 3000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error('the synthetic child did not reach its watch seam');
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    };
    const served = serveChoresChild({
      config: { version: 1, home, beatMs: 10_000, sliceMs: 5, since: AT,
        routes: [{ root: ROUTE.root, team: ROUTE.team, session: ROUTE.session,
          watch: { teamFile: '/synthetic/team.yaml', presence: false } }] },
      stdin, stdout, now: () => new Date(at), pass: async () => [],
      // Only the loop is synthetic; host scheduling, child framing and stdout transport are real.
      watchFactory: (input) => {
        const host = createHostedWatch({ route: ROUTE, now: () => new Date(at),
          onWaitState: (state) => input.report(ROUTE.root, state),
          run: async (loop) => {
            loopSeen = loop;
            do {
              passes++;
              if (passes === 3) await heldPass;
              loop.cycled(new Date(at));
              choices++;
            } while (await loop.wait(10_000, { between: true, reason: 'ordinary' }));
            return 0;
          } });
        hosts.push(host);
        return {
          beat(root, when) { host.tick(when); input.report(root, host.state()); },
          fault() {},
          async stop(why) { release(); await host.stop(why); },
        };
      },
    });
    const beat = (): void => {
      beats++;
      stdin.write(`${JSON.stringify({ type: 'watch-beat', root: ROUTE.root, at: new Date(at).toISOString(), presence: null })}\n`);
    };
    try {
      await until(() => watches().length === 1);
      expect(choices).toBe(1);
      for (let early = 0; early < 9; early++) {
        at += 1000;
        beat();
      }
      await until(() => watches().length >= 10);
      expect(watches()).toHaveLength(beats + choices); // Nine existing beat frames, one registration frame.
      expect(passes).toBe(1);
      at += 1000;
      beat();
      await until(() => choices === 2);
      expect(watches()).toHaveLength(beats + choices);

      at += 1000;
      loopSeen!.nudge?.();
      await until(() => passes === 3);
      expect(watches()).toHaveLength(beats + choices); // The nudge/clear adds no new frame.
      expect(watches().at(-1)?.state.nextWaitAt).toBeDefined(); // Previous saved choice, until the existing beat.
      at += 1000;
      beat();
      await until(() => watches().at(-1)?.state.nextWaitAt === undefined);
      expect(watches().at(-1)?.state.nextWaitReason).toBeUndefined();
      expect(watches().at(-1)?.state.cycles).toBe(2); // The nudged third pass is still active, not completed.
      expect(watches()).toHaveLength(beats + choices);
      release();
      await until(() => choices === 3 && watches().at(-1)?.state.nextWaitAt !== undefined);
      expect(watches()).toHaveLength(14); // Eleven existing beat frames plus three chosen waits.
      expect(watches().length - beats).toBe(choices);
    } finally { release(); stdin.end(); await served; }
    expect(watches()).toHaveLength(14); // Cancellation adds no frame either.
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

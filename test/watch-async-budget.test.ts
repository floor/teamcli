// The hosted pass under a read budget: what a cut pass must not claim, how soon it comes back,
// what a stop does to a read in flight, and what one root's stalled read does to another root.
// Every scene drives the shared loop through its own hosted host and injects the awaited seams,
// so no scene opens a live session, reads a clock or waits a wall time: the clock, the reads and
// the waits are the scene's own, and the wait each pass asked for is recorded at the loop's seam.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WatchSources } from '../src/commands/watch.ts';
import type { AsyncLiveRead, AsyncLiveOptions } from '../src/commands/status.ts';
import { routeOf, type HostedRoute } from '../src/daemon/routes.ts';
import { createHostedWatch, type HostedWatch } from '../src/daemon/watch.ts';
import { hostedWatchRun } from '../src/daemon/watch-run.ts';
import type { HerdrAgent, HerdrWorkspace, PaneProcesses } from '../src/herdr.ts';
import { emptySession, updateState } from '../src/state.ts';
import type { Live } from '../src/status/compare.ts';
import { forgetIdleEpisodes, type WorkPushRequest } from '../src/watch/dispatch.ts';
import type { HostedLoop } from '../src/watch/hosted.ts';
import type { Machine } from '../src/watch/machine.ts';

const NOW = Date.parse('2026-11-02T09:00:00Z');
const WIN = '5.5';
const RULE = '─'.repeat(40);
const STATUS = '  main · …/acme · Opus 5.5 · S: $1.2 · W: 12%\n  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const idleScreen = `● Done.\n\n${RULE}\n❯ \n${RULE}\n${STATUS}\n`;
const fine: Machine = { loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 };
const PUSH_LAUNCH = 'claude --dangerously-load-development-channels server:team-inbox';

const CREW = `format: 1
project: acme-web
session: crew
coordinator: crew-lead
operator: crew-op
workspace:
  mode: shared
seats:
  - role: coordinator
    name: crew-lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "${WIN}"
    launch: claude
  - role: operator
    name: crew-op
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "${WIN}"
    launch: claude
  - role: worker
    name: worker-1
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "${WIN}"
    launch: ${PUSH_LAUNCH}
`;

type World = { root: string; home: string; agents: string };

let base = '';

function makeWorld(name: string): World {
  const root = join(base, name, 'repo');
  const home = join(base, name, 'home');
  const agents = join(root, '.agents');
  mkdirSync(agents, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(agents, 'team.yaml'), CREW);
  writeFileSync(join(agents, 'queue.yaml'), '- id: t1\n  title: "First"\n');
  updateState(agents, (state) => {
    const session = (state.sessions.crew ??= emptySession());
    session.seats['worker-1'] = {
      stage: 'ready',
      pane: 'pane-worker',
      last_active: new Date(NOW - 10 * 60_000).toISOString(),
    };
  });
  return { root, home, agents };
}

beforeEach(() => {
  forgetIdleEpisodes();
  base = realpathSync(mkdtempSync(join(tmpdir(), 'team-watch-async-budget-')));
});

afterEach(() => {
  forgetIdleEpisodes();
  rmSync(base, { recursive: true, force: true });
});

function routeOfWorld(world: World): HostedRoute {
  return routeOf(world.root, 'acme-web', 'crew', ['crew-lead', 'crew-op', 'worker-1']);
}

function agent(name: string, pane: string): HerdrAgent {
  return { name, agent: 'claude', pane, workspace: 'pane-ws', status: 'idle', cwd: null };
}

function workspaceOf(agent: HerdrAgent): HerdrWorkspace {
  return { id: agent.workspace, label: agent.name ?? '' };
}

/** The figures a pass reads beside its screens: one pane, read or not. */
function panesOf(names: { pane: string }[]): {
  processes: Record<string, PaneProcesses | null>;
  foreground: Record<string, string[] | null>;
} {
  const processes: Record<string, PaneProcesses | null> = {};
  const foreground: Record<string, string[] | null> = {};
  for (const { pane } of names) {
    processes[pane] = { shell: 111, foreground: [222] };
    foreground[pane] = ['claude'];
  }
  return { processes, foreground };
}

/** A watched session: every seat listed, the worker's screen the idle prompt. */
function fullLive(): Live {
  const worker = agent('worker-1', 'pane-worker');
  return {
    running: true,
    agents: [worker],
    workspaces: [workspaceOf(worker)],
    screens: { 'pane-worker': idleScreen },
    ...panesOf([worker]),
  };
}

function baseSources(world: World, clock: { at: number }, extra: Partial<WatchSources> = {}): WatchSources {
  return {
    live: () => null,
    machine: () => fine,
    standing: () => ({ kind: 'none' }),
    readChecks: () => [],
    screen: () => null,
    status: () => null,
    foreground: () => null,
    typeText: () => false,
    pressEnter: () => false,
    sleep: async () => {},
    notify: () => {},
    now: () => new Date(clock.at),
    wait: async () => false,
    alive: () => true,
    pid: process.pid,
    home: world.home,
    ...extra,
  };
}

/** The loop the scene hands the shared run: every wait it asks for is recorded, in ms. */
function asking(loop: HostedLoop, asked: number[]): HostedLoop {
  return {
    ...loop,
    wait: (ms, options) => {
      asked.push(ms);
      return loop.wait(ms, options);
    },
  };
}

type Hosted = {
  host: HostedWatch;
  asked: number[];
  log: string[];
};

function hostedOf(
  world: World,
  clock: { at: number },
  baseSourcesFor: WatchSources,
  pushWork?: (request: WorkPushRequest) => Promise<{ ok: true; outcome: string }>,
): Hosted {
  const route = routeOfWorld(world);
  const asked: number[] = [];
  const log: string[] = [];
  const host = createHostedWatch({
    route,
    now: () => new Date(clock.at),
    run: (loop) => hostedWatchRun({
      route,
      log: (text) => void log.push(text),
      base: baseSourcesFor,
      ...(pushWork === undefined ? {} : { pushWork }),
    })(asking(loop, asked)),
  });
  return { host, asked, log };
}

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for the hosted pass');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Lets the pass that is waiting end at its own due instant, and returns once the next one waits. */
async function oneMorePass(hosted: Hosted, clock: { at: number }): Promise<void> {
  const before = hosted.asked.length;
  if (before === 0) throw new Error('no pass has asked for a wait yet');
  const due = hosted.asked[before - 1]!;
  clock.at += due;
  hosted.host.tick(new Date(clock.at));
  await until(() => hosted.asked.length === before + 1);
}

function linesMatching(log: string[], needle: string): string[] {
  return log.filter((line) => line.includes(needle));
}

describe('a cut pass', () => {
  test('never prints an unreached pane as gone; a later pass where it is absent does', async () => {
    const world = makeWorld('unread');
    const clock = { at: NOW };
    let pass = 0;
    const baseFor = baseSources(world, clock, {
      liveAsync: async (): Promise<AsyncLiveRead> => {
        pass += 1;
        if (pass === 1) {
          // The session read answers and the worker's screen is in hand, but the process read
          // for its pane was never taken: the pane is unread, which is not absent.
          const worker = agent('worker-1', 'pane-worker');
          return {
            live: {
              running: true,
              agents: [worker],
              workspaces: [workspaceOf(worker)],
              screens: { 'pane-worker': idleScreen },
              processes: {},
              foreground: {},
            },
            next: 1,
            cut: true,
          } satisfies AsyncLiveRead;
        }
        return {
          live: { running: true, agents: [], workspaces: [], screens: {}, processes: {}, foreground: {} },
          next: 0,
          cut: false,
        } satisfies AsyncLiveRead;
      },
    });
    const hosted = hostedOf(world, clock, baseFor);
    await until(() => hosted.asked.length >= 1);

    // Unread: neither the identity check nor the missing check speaks for the pane.
    expect(linesMatching(hosted.log, 'no longer the process team launched')).toEqual([]);
    expect(linesMatching(hosted.log, 'was running and is gone')).toEqual([]);
    expect(linesMatching(hosted.log, 'worker-1 is in the file and is not running')).toEqual([]);
    // The cut itself is said once, in its own words.
    expect(linesMatching(hosted.log, 'the read pass ran out of its 2000 ms budget')).toHaveLength(1);

    // The next pass reads the whole session, and the pane is gone: now, and only now, it is said.
    await oneMorePass(hosted, clock);
    expect(linesMatching(hosted.log, 'worker-1 was running and is gone')).toHaveLength(1);

    await hosted.host.stop('test end');
  });

  test('backs off from five seconds by doubling to the interval when a live reader always cuts', async () => {
    const world = makeWorld('always-cut');
    const clock = { at: NOW };
    const baseFor = baseSources(world, clock, {
      liveAsync: async () => {
        clock.at += 2000;
        return { live: fullLive(), next: 0, cut: true } satisfies AsyncLiveRead;
      },
    });
    const hosted = hostedOf(world, clock, baseFor);
    await until(() => hosted.asked.length >= 1);

    for (let index = 0; index < 6; index += 1) await oneMorePass(hosted, clock);
    expect(hosted.asked).toEqual([5000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000]);
    expect(hosted.host.state()).toMatchObject({ nextWaitReason: 'cut-retry',
      nextWaitAt: new Date(clock.at + 120_000).toISOString() });
    expect(linesMatching(hosted.log, 'the read pass ran out of its 2000 ms budget')).toHaveLength(1);

    await hosted.host.stop('test end');
  });

  test('backs off by doubling on consecutive cuts and resets to five seconds after a read completes; its line prints once per episode', async () => {
    const world = makeWorld('retry');
    const clock = { at: NOW };
    let pass = 0;
    const baseFor = baseSources(world, clock, {
      liveAsync: async () => {
        pass += 1;
        // Every pass but the seventh ends at the read's own cut.
        const cut = pass !== 7;
        if (cut) clock.at += 2000;
        return { live: fullLive(), next: 0, cut } satisfies AsyncLiveRead;
      },
    });
    const hosted = hostedOf(world, clock, baseFor);
    await until(() => hosted.asked.length >= 1);

    // The first pass has cut; five more make six cut passes in a row, doubling from 5 s up to the 120 s interval.
    for (let index = 0; index < 5; index += 1) await oneMorePass(hosted, clock);
    expect(hosted.asked).toEqual([5000, 10_000, 20_000, 40_000, 80_000, 120_000]);
    expect(linesMatching(hosted.log, 'the read pass ran out of its 2000 ms budget')).toHaveLength(1);

    // The seventh pass read every pane: the count and the line are cleared together.
    await oneMorePass(hosted, clock);
    expect(hosted.asked).toEqual([5000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000]);
    expect(linesMatching(hosted.log, 'the read pass ran out of its 2000 ms budget')).toHaveLength(1);

    // A cut after a full pass is a new episode: the wait resets to 5 s and the line is said again.
    await oneMorePass(hosted, clock);
    expect(hosted.asked).toEqual([5000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000, 5000]);
    expect(linesMatching(hosted.log, 'the read pass ran out of its 2000 ms budget')).toHaveLength(2);

    await hosted.host.stop('test end');
  });

  test('pushes no work for a pane it did not read; the next full idle pass pushes once', async () => {
    const world = makeWorld('push');
    const clock = { at: NOW };
    let pass = 0;
    const baseFor = baseSources(world, clock, {
      liveAsync: async () => {
        pass += 1;
        if (pass === 1) {
          // The worker answers the session read, but its screen was not reached.
          const worker = agent('worker-1', 'pane-worker');
          return {
            live: {
              running: true,
              agents: [worker],
              workspaces: [workspaceOf(worker)],
              screens: {},
              processes: {},
              foreground: {},
            },
            next: 1,
            cut: true,
          } satisfies AsyncLiveRead;
        }
        return { live: fullLive(), next: 0, cut: false } satisfies AsyncLiveRead;
      },
    });
    const pushes: WorkPushRequest[] = [];
    const hosted = hostedOf(world, clock, baseFor, async (request) => {
      pushes.push(request);
      return { ok: true, outcome: 'typed (unconfirmed)' };
    });
    await until(() => hosted.asked.length >= 1);
    // Not idle is not idle: no route is given a seat the pass could not read.
    expect(pushes).toEqual([]);

    await oneMorePass(hosted, clock);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.seat).toBe('worker-1');

    await hosted.host.stop('test end');
  });
});

describe('a stop and two roots', () => {
  test('a stop aborts the read in flight and the run ends when that read settles', async () => {
    const world = makeWorld('stop');
    const clock = { at: NOW };
    let seen: AbortSignal | undefined;
    let rejected: unknown;
    const baseFor = baseSources(world, clock, {
      liveAsync: (_session, _team, options: AsyncLiveOptions) => new Promise<AsyncLiveRead>((_resolve, reject) => {
        seen = options.signal;
        options.signal?.addEventListener('abort', () => {
          const error = new Error('the watch stopped');
          Object.assign(error, { code: 'ABORT_ERR' });
          rejected = error;
          reject(error);
        }, { once: true });
      }),
    });
    const hosted = hostedOf(world, clock, baseFor, undefined);
    await until(() => seen !== undefined);

    await hosted.host.stop('test end');

    expect(seen?.aborted).toBe(true);
    expect((rejected as { code?: unknown } | undefined)?.code).toBe('ABORT_ERR');
    expect(hosted.host.state().phase).toBe('stopped');
    expect(linesMatching(hosted.log, 'the watch of "crew" stopped')).toHaveLength(1);
    // The pass ended by its own seam; the host did not count a deliberate stop as a failure.
    expect(hosted.host.state().failures).toBe(0);
  });

  test('one root holding its read does not hold the other root, and the held pass retries short', async () => {
    const worldA = makeWorld('a');
    const worldB = makeWorld('b');
    const clock = { at: NOW };

    let optionsA: AsyncLiveOptions | undefined;
    let releaseA: (read: AsyncLiveRead) => void = () => {};
    const pendingA = new Promise<AsyncLiveRead>((resolve) => {
      releaseA = resolve;
    });
    const baseA = baseSources(worldA, clock, {
      liveAsync: (_session, _team, options: AsyncLiveOptions) => {
        optionsA = options;
        return pendingA;
      },
    });
    const hostedA = hostedOf(worldA, clock, baseA);
    await until(() => optionsA !== undefined);

    const pushesB: WorkPushRequest[] = [];
    const baseB = baseSources(worldB, clock, {
      liveAsync: async () => ({ live: fullLive(), next: 0, cut: false }) satisfies AsyncLiveRead,
    });
    const hostedB = hostedOf(worldB, clock, baseB, async (request) => {
      pushesB.push(request);
      return { ok: true, outcome: 'typed (unconfirmed)' };
    });
    await until(() => hostedB.asked.length >= 1);
    // B finished its pass and its work push while A's read was still in flight.
    expect(hostedB.host.state().cycles).toBe(1);
    expect(pushesB.map((request) => request.seat)).toEqual(['worker-1']);

    // A's read phase holds no state lock: another writer lands while the read is pending.
    updateState(worldA.agents, (state) => {
      state.sessions.crew ??= emptySession();
      state.sessions.crew.seats['worker-1'] = { stage: 'ready', last_active: new Date(NOW).toISOString() };
    });

    // A's one read was given a bounded call: never more than the 2000 ms budget or its timeout.
    expect(optionsA?.timeoutMs).toBeLessThanOrEqual(2000);
    expect(optionsA?.until).toBeDefined();
    const remaining = (optionsA?.until ?? 0) - (optionsA?.now?.() ?? 0);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(2000);

    // The other root keeps its own heartbeat: another full interval passes and B cycles again.
    clock.at += 120_000;
    hostedB.host.tick(new Date(clock.at));
    await until(() => hostedB.asked.length >= 2);
    expect(hostedB.host.state().cycles).toBe(2);
    // A is still mid-read and has asked for no wait yet.
    expect(hostedA.asked).toEqual([]);

    // A's read is released as a cut, and the pass that follows comes back in five seconds.
    releaseA({ live: fullLive(), next: 0, cut: true });
    await until(() => hostedA.asked.length >= 1);
    expect(hostedA.asked).toEqual([5000]);

    await hostedA.host.stop('test end');
    await hostedB.host.stop('test end');
  });
});

describe('reads that outlast their pass', () => {
  const HELD = 'reads from the last pass are still running';
  const BUDGET = 'the read pass ran out of its 2000 ms budget';

  /** A synthetic whole-session reader. Each call starts one "child" and tells the watch through
   *  the read's ledger, the way the real child runner does. `outlast` leaves that child running
   *  after the call has answered (a kill that has not landed yet); otherwise it ends before the
   *  answer. `spend` moves the scene's clock past the pass's budget. */
  function syntheticReader(clock: { at: number }, plan: (call: number) => { read: AsyncLiveRead; outlast: boolean; spend: boolean }) {
    const world = { calls: 0, running: 0, most: 0, open: [] as (() => void)[] };
    const liveAsync = async (_session: string, _team: unknown, options: AsyncLiveOptions): Promise<AsyncLiveRead> => {
      world.calls += 1;
      world.running += 1;
      world.most = Math.max(world.most, world.running);
      const close = options.ledger?.start();
      let ended = false;
      const end = (): void => {
        if (ended) return;
        ended = true;
        world.running -= 1;
        close?.();
      };
      const step = plan(world.calls);
      if (step.spend) clock.at += 2000;
      if (step.outlast) world.open.push(end);
      else end();
      return step.read;
    };
    const endAll = (): void => {
      for (const end of world.open.splice(0)) end();
    };
    return { world, liveAsync, endAll };
  }

  function unreadWorker(): AsyncLiveRead {
    const worker = agent('worker-1', 'pane-worker');
    return {
      live: { running: true, agents: [worker], workspaces: [workspaceOf(worker)], screens: {}, processes: {}, foreground: {} },
      next: 1,
      cut: true,
    };
  }

  test('a pass starts no reads while the last pass\'s reads still run; reads at once never pass one pass\'s worth', async () => {
    const world = makeWorld('outlast');
    const clock = { at: NOW };
    const reader = syntheticReader(clock, () => ({ read: unreadWorker(), outlast: true, spend: true }));
    const hosted = hostedOf(world, clock, baseSources(world, clock, { liveAsync: reader.liveAsync }));
    await until(() => hosted.asked.length >= 1);

    for (let index = 0; index < 4; index += 1) await oneMorePass(hosted, clock);
    // Five passes, one read: the four after the first found it still running and started none.
    expect(reader.world.most).toBe(1);
    expect(reader.world.calls).toBe(1);
    expect(linesMatching(hosted.log, HELD)).toHaveLength(1);
    // Today's overrun line is still said for the pass whose read ran out of its budget.
    expect(linesMatching(hosted.log, BUDGET)).toHaveLength(1);
    // A skipped pass is a cut pass: it backs off like one.
    expect(hosted.asked).toEqual([5000, 10_000, 20_000, 40_000, 80_000]);

    // Once the read has ended, the next pass reads again.
    reader.endAll();
    await oneMorePass(hosted, clock);
    expect(reader.world.calls).toBe(2);
    expect(reader.world.most).toBe(1);

    await hosted.host.stop('test end');
  });

  test('control: a fast reader reads every pass, says neither line and waits the plain interval', async () => {
    const world = makeWorld('fast');
    const clock = { at: NOW };
    const reader = syntheticReader(clock, () => ({ read: { live: fullLive(), next: 0, cut: false }, outlast: false, spend: false }));
    const pushes: WorkPushRequest[] = [];
    const hosted = hostedOf(world, clock, baseSources(world, clock, { liveAsync: reader.liveAsync }), async (request) => {
      pushes.push(request);
      return { ok: true, outcome: 'typed (unconfirmed)' };
    });
    await until(() => hosted.asked.length >= 1);
    for (let index = 0; index < 2; index += 1) await oneMorePass(hosted, clock);

    expect(reader.world.calls).toBe(3);
    expect(reader.world.most).toBe(1);
    expect(linesMatching(hosted.log, HELD)).toEqual([]);
    expect(linesMatching(hosted.log, BUDGET)).toEqual([]);
    expect(hosted.asked).toEqual([120_000, 120_000, 120_000]);
    expect(hosted.host.state()).toMatchObject({ nextWaitReason: 'ordinary',
      nextWaitAt: new Date(clock.at + 120_000).toISOString() });
    expect(hosted.host.state().cycles).toBe(3);
    expect(pushes.map((request) => request.seat)).toEqual(['worker-1']);

    await hosted.host.stop('test end');
  });

  test('control: an overrun whose read has ended prints today\'s line and the next pass reads again', async () => {
    const world = makeWorld('overrun');
    const clock = { at: NOW };
    const reader = syntheticReader(clock, () => ({ read: { live: fullLive(), next: 0, cut: true }, outlast: false, spend: true }));
    const hosted = hostedOf(world, clock, baseSources(world, clock, { liveAsync: reader.liveAsync }));
    await until(() => hosted.asked.length >= 1);
    await oneMorePass(hosted, clock);

    expect(reader.world.calls).toBe(2);
    expect(linesMatching(hosted.log, BUDGET)).toHaveLength(1);
    expect(linesMatching(hosted.log, HELD)).toEqual([]);

    await hosted.host.stop('test end');
  });

  test('control: no wake is typed from an unfinished read; the first full read after it pushes once', async () => {
    const world = makeWorld('unfinished');
    const clock = { at: NOW };
    const reader = syntheticReader(clock, (call) => call === 1
      ? { read: unreadWorker(), outlast: true, spend: true }
      : { read: { live: fullLive(), next: 0, cut: false }, outlast: false, spend: false });
    const pushes: WorkPushRequest[] = [];
    const hosted = hostedOf(world, clock, baseSources(world, clock, { liveAsync: reader.liveAsync }), async (request) => {
      pushes.push(request);
      return { ok: true, outcome: 'typed (unconfirmed)' };
    });
    await until(() => hosted.asked.length >= 1);
    for (let index = 0; index < 2; index += 1) await oneMorePass(hosted, clock);
    expect(pushes).toEqual([]);

    reader.endAll();
    await oneMorePass(hosted, clock);
    expect(pushes.map((request) => request.seat)).toEqual(['worker-1']);

    await hosted.host.stop('test end');
  });
});

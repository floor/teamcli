import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMachineDaemon, type MachineDaemon } from '../src/daemon/host.ts';
import { PRESENCE_HEALTH_GRACE_MS } from '../src/daemon/presence/health.ts';
import type { PresenceHeldStep } from '../src/daemon/presence/held.ts';
import { presenceId } from '../src/daemon/presence/contract.ts';
import type { PresenceIngester } from '../src/daemon/presence/ingest.ts';
import { createNativeFeed } from '../src/daemon/presence/native-feed.ts';
import { presencePaths, stagePresenceRecord } from '../src/daemon/presence/spool.ts';
import { emptySession, updateState } from '../src/state.ts';
import { messageKeyOf } from '../src/store/keys.ts';

const dirs: string[] = [];
const daemons: MachineDaemon[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) {
    try { await d.close(); } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeIngester(onStep: () => { healthy: boolean; pending: boolean }): PresenceIngester {
  let closed = false;
  return {
    step: async () => {
      const res = onStep();
      return {
        ingested: [],
        rejected: [],
        stale: [],
        repaired: [],
        errors: [],
        closed,
        healthy: res.healthy,
        pending: res.pending,
      };
    },
    close: async () => {
      closed = true;
      return { quiesced: true };
    },
    isClosed: () => closed,
  };
}

function makeHeld(onHeld?: () => void): PresenceHeldStep {
  return async () => {
    onHeld?.();
    return { failed: null, raised: [], watching: 0 };
  };
}

function makeWorld(options?: { createPresenceDir?: boolean; binding?: string }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'presence-ev-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  if (options?.createPresenceDir === true) {
    mkdirSync(join(root, '.agents', 'presence', 'acme', 'worker', 'spool'), { recursive: true });
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
session: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: worker
    role: worker
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
`);
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.worker = {
      stage: 'ready',
      pane: 'pane-1',
      workspace: 'ws-1',
      ...(options?.binding ? { presence_binding: options.binding } : {}),
    };
  });
  messageKeyOf(home);
  return { base, root, home, stateDir: join(root, '.agents') };
}

async function waitFor(check: () => boolean, ms = 1_500): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

describe('event-driven daemon presence hosting', () => {
  test('idle default daemon runs no 500 ms periodic ingest passes while keeping presence healthy past 2 s grace', async () => {
    const w = makeWorld({ createPresenceDir: true, binding: 'prs_000000000001' });
    let ingestCalls = 0;
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => {
        ingestCalls += 1;
        return { healthy: true, pending: false };
      }),
      presenceActivity: () => async () => ({ failed: null, seats: [] }),
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    // Wait longer than PRESENCE_HEALTH_GRACE_MS (2 s) and >5x the old 500 ms timer.
    await new Promise((r) => setTimeout(r, PRESENCE_HEALTH_GRACE_MS + 700));
    const snap = started.daemon.health();
    expect(snap.roots?.[0]?.presence?.healthy).toBe(true);
    expect(snap.roots?.[0]?.presence?.state).toBe('serving');
    // Only startup pass(es) should have run, NOT 5-6 periodic 500 ms passes.
    expect(ingestCalls).toBeLessThanOrEqual(2);
  });

  test('startup pass without presence/ folder and state.json binding change trigger presence with timer disabled', async () => {
    const w = makeWorld({ createPresenceDir: false });
    let ingestCalls = 0;
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      presenceEveryMs: 300_000,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => {
        ingestCalls += 1;
        return { healthy: true, pending: false };
      }),
      presenceActivity: () => async () => ({ failed: null, seats: [] }),
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    // Initial startup pass must run even when presence/ does not exist yet.
    expect(await waitFor(() => ingestCalls >= 1, 800)).toBe(true);
    const afterStart = ingestCalls;

    // Updating team.state.json with a new presence_binding must trigger a pass via the state watcher.
    updateState(w.stateDir, (s) => {
      const sess = (s.sessions.acme ??= emptySession());
      sess.seats.worker = { stage: 'ready', pane: 'pane-1', workspace: 'ws-1', presence_binding: 'prs_000000000002' };
    });
    expect(await waitFor(() => ingestCalls > afterStart, 1_000)).toBe(true);
  });

  test('status-spool arrival triggers presence pass with timer disabled', async () => {
    const w = makeWorld({ createPresenceDir: true, binding: 'prs_000000000001' });
    let ingestCalls = 0;
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      presenceEveryMs: 300_000,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => {
        ingestCalls += 1;
        return { healthy: true, pending: false };
      }),
      presenceActivity: () => async () => ({ failed: null, seats: [] }),
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    expect(await waitFor(() => ingestCalls >= 1, 800)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    const before = ingestCalls;

    const statusSpool = join(w.stateDir, 'presence', 'acme', 'worker', 'status-spool');
    mkdirSync(statusSpool, { recursive: true });
    writeFileSync(join(statusSpool, 'evt-1.json'), JSON.stringify({ id: 'evt-1', ts: new Date().toISOString() }));
    expect(await waitFor(() => ingestCalls > before, 1_000)).toBe(true);
  });

  test('send-history.jsonl socket delivery triggers held-frame checks with timer disabled', async () => {
    const w = makeWorld({ createPresenceDir: true, binding: 'prs_000000000001' });
    let heldCalls = 0;
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      presenceEveryMs: 300_000,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => ({ healthy: true, pending: false })),
      presenceActivity: () => async () => ({ failed: null, seats: [] }),
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(() => { heldCalls += 1; }),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    expect(await waitFor(() => heldCalls >= 1, 800)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    const before = heldCalls;

    writeFileSync(
      join(w.stateDir, 'send-history.jsonl'),
      `${JSON.stringify({ ts: new Date().toISOString(), outcome: 'delivered', via: 'socket', to: 'worker', id: 'm1' })}\n`,
    );
    // Held-frame burst should trigger at least twice across the 150ms..1500ms look window.
    expect(await waitFor(() => heldCalls >= before + 2, 1_200)).toBe(true);
  });

  test('step.pending === true drains immediately without waiting on any timer', async () => {
    const w = makeWorld({ createPresenceDir: true, binding: 'prs_000000000001' });
    let ingestCalls = 0;
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      presenceEveryMs: 300_000,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => {
        ingestCalls += 1;
        return { healthy: true, pending: ingestCalls === 1 };
      }),
      presenceActivity: () => async () => ({ failed: null, seats: [] }),
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    expect(await waitFor(() => ingestCalls >= 2, 1_000)).toBe(true);
    expect(started.daemon.health().roots?.[0]?.presence?.healthy).toBe(true);
  });

  test('spool arrival into a newly created session/seat spool folder relays immediately with timer disabled', async () => {
    const w = makeWorld({ createPresenceDir: false, binding: 'prs_000000000001' });
    let ingestCalls = 0;
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      presenceEveryMs: 300_000,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => {
        ingestCalls += 1;
        return { healthy: true, pending: false };
      }),
      presenceActivity: () => async () => ({ failed: null, seats: [] }),
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    expect(await waitFor(() => ingestCalls >= 1, 800)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    const before = ingestCalls;

    const staged = stagePresenceRecord(w.stateDir, {
      session: 'acme',
      seat: 'worker',
      binding: 'prs_000000000001',
      source: 'runtime-hook',
      event: 'turn-start',
      ts: new Date().toISOString(),
    });
    expect(staged.kind).toBe('staged');
    expect(await waitFor(() => ingestCalls > before, 1_000)).toBe(true);
  });

  test('presenceEveryMs: 0 runs zero timers while spool arrival triggers ingest, and status-feed marker is written for bound seat', async () => {
    const w = makeWorld({ createPresenceDir: false, binding: 'prs_000000000001' });
    let ingestCalls = 0;
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      presenceEveryMs: 0,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => {
        ingestCalls += 1;
        return { healthy: true, pending: false };
      }),
      presenceActivity: () => async () => ({ failed: null, seats: [] }),
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    expect(await waitFor(() => ingestCalls >= 1, 800)).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    // With presenceEveryMs: 0, no timer spins during idle wait (only the single startup pass ran).
    expect(ingestCalls).toBeLessThanOrEqual(2);
    const before = ingestCalls;
    const staged = stagePresenceRecord(w.stateDir, {
      session: 'acme',
      seat: 'worker',
      binding: 'prs_000000000001',
      source: 'runtime-hook',
      event: 'turn-end',
      ts: new Date().toISOString(),
    });
    expect(staged.kind).toBe('staged');
    expect(await waitFor(() => ingestCalls > before, 1_000)).toBe(true);

    const markerPath = join(presencePaths(w.stateDir, 'acme', 'worker')!.root, 'status-feed.json');
    expect(existsSync(markerPath)).toBe(true);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { expires: number };
    expect(marker.expires).toBeGreaterThan(Date.now());
  });

  test('degraded/errored watcher loses event-backed health and ages out after PRESENCE_HEALTH_GRACE_MS', async () => {
    const w = makeWorld({ createPresenceDir: true, binding: 'prs_000000000001' });
    const fire: { fn?: () => void } = {};
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      presenceEveryMs: 0,
      presenceWatchFactory: (_dir, _cb, unavailable) => {
        fire.fn = unavailable;
        return { close: () => {} };
      },
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => ({ healthy: true, pending: false })),
      presenceActivity: () => async () => ({ failed: null, seats: [] }),
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    expect(await waitFor(() => started.daemon.health().roots?.[0]?.presence?.healthy === true, 800)).toBe(true);
    // While watcher is healthy and quiet, channel stays healthy past PRESENCE_HEALTH_GRACE_MS.
    await new Promise((r) => setTimeout(r, PRESENCE_HEALTH_GRACE_MS + 200));
    expect(started.daemon.health().roots?.[0]?.presence?.healthy).toBe(true);

    // The instant the watcher errors, health is no longer event-backed and immediately ages out
    // because no real ingest step finished inside the last 2 s (no fake timestamp was ever written).
    fire.fn?.();
    const afterError = started.daemon.health().roots?.[0]?.presence;
    expect(afterError?.healthy).toBe(false);
    expect(afterError?.why).toBe('no presence step finished inside the liveness window');
  });

  test('native-feed lease marker writes atomically without fsync while pending cursor writes keep fsync', () => {
    const w = makeWorld({ createPresenceDir: true, binding: 'prs_000000000001' });
    const feed = createNativeFeed({
      stateDir: w.stateDir,
      session: 'acme',
      project: 'acme',
      root: w.root,
      home: w.home,
      seats: ['worker'],
      daemonOwner: 'a'.repeat(32),
    });
    const fsyncSpy = spyOn(fs, 'fsyncSync');
    try {
      // Initial step writes status-feed.json lease marker without fsyncSync.
      feed.step();
      expect(fsyncSpy).toHaveBeenCalledTimes(0);

      const markerPath = join(presencePaths(w.stateDir, 'acme', 'worker')!.root, 'status-feed.json');
      expect(existsSync(markerPath)).toBe(true);
      const first = JSON.parse(readFileSync(markerPath, 'utf8')) as { expires: number };

      // Lease refresh rewrites status-feed.json atomically without fsyncSync.
      feed.refreshMarkers(first.expires - 500);
      expect(fsyncSpy).toHaveBeenCalledTimes(0);
      const renewed = JSON.parse(readFileSync(markerPath, 'utf8')) as { expires: number };
      expect(renewed.expires).toBeGreaterThan(first.expires);

      // Staging a real status-spool receipt + cursor persistence MUST still call fsyncSync.
      const paths = presencePaths(w.stateDir, 'acme', 'worker')!;
      const spoolDir = join(paths.root, 'status-spool');
      mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
      const ts = new Date().toISOString();
      const id = presenceId(ts)!;
      writeFileSync(join(spoolDir, `${id}.json`), `${JSON.stringify({
        v: 1,
        id,
        ts,
        session: 'acme',
        seat: 'worker',
        binding: 'prs_000000000001',
        epoch: null,
        source: 'claude-hook',
        reason: 'missing_context',
      })}\n`);
      feed.step();
      expect(fsyncSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      fsyncSpy.mockRestore();
      feed.close();
    }
  });

  test('a slow durable/chores step past 2 s does not trip no-presence-step-finished, while a hung ingester.step() still does', async () => {
    const w = makeWorld({ createPresenceDir: true, binding: 'prs_000000000001' });
    let releaseSlowActivity!: () => void;
    let activityEntered = false;
    let hangNextIngest = false;
    const hung: { release?: () => void } = {};
    let ingestEnteredHung = false;

    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      presenceEveryMs: 0,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => {
        let closed = false;
        return {
          step: async () => {
            if (hangNextIngest) {
              ingestEnteredHung = true;
              await new Promise<void>((resolve) => { hung.release = resolve; });
            }
            return {
              ingested: [],
              rejected: [],
              stale: [],
              repaired: [],
              errors: [],
              closed,
              healthy: true,
              pending: false,
            };
          },
          close: async () => {
            closed = true;
            hung.release?.();
            return { quiesced: true };
          },
          isClosed: () => closed,
        };
      },
      presenceActivity: () => async () => {
        if (!activityEntered) {
          activityEntered = true;
          await new Promise<void>((resolve) => { releaseSlowActivity = resolve; });
        }
        return { failed: null, seats: [] };
      },
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    try {
      // Pass 1: ingester.step() finished healthy immediately, while durable activity step waits > 2 s.
      expect(await waitFor(() => activityEntered, 1_000)).toBe(true);
      await new Promise((r) => setTimeout(r, PRESENCE_HEALTH_GRACE_MS + 300));
      const duringSlowChores = started.daemon.health().roots?.[0]?.presence;
      expect(duringSlowChores?.healthy).toBe(true);
      expect(duringSlowChores?.state).toBe('serving');

      // Release pass 1's slow activity step so pass 1 finishes cleanly.
      releaseSlowActivity();
      await new Promise((r) => setTimeout(r, 100));

      // Pass 2: hang inside ingester.step() itself past 2 s -> MUST trip no-presence-step-finished!
      hangNextIngest = true;
      const staged = stagePresenceRecord(w.stateDir, {
        session: 'acme',
        seat: 'worker',
        binding: 'prs_000000000001',
        source: 'runtime-hook',
        event: 'turn-end',
        ts: new Date().toISOString(),
      });
      expect(staged.kind).toBe('staged');
      expect(await waitFor(() => ingestEnteredHung, 1_000)).toBe(true);
      await new Promise((r) => setTimeout(r, PRESENCE_HEALTH_GRACE_MS + 300));
      const duringHungIngest = started.daemon.health().roots?.[0]?.presence;
      expect(duringHungIngest?.healthy).toBe(false);
      expect(duringHungIngest?.why).toBe('no presence step finished inside the liveness window');
    } finally {
      releaseSlowActivity?.();
      hung.release?.();
    }
  }, 15_000);

  test('idle caught-up hook-only route runs no presence proofs or 100 ms spin past PRESENCE_REBIND_RETRY_MS (5 s)', async () => {
    const w = makeWorld({ createPresenceDir: true, binding: 'prs_000000000001' });
    let ingestCalls = 0;
    let activityCalls = 0;
    const started = await startMachineDaemon({
      home: w.home,
      roots: [w.root],
      startedBy: 'manual',
      version: '0.5.26-test',
      presenceHosting: true,
      restoreSweep: false,
      selfRestart: false,
      presenceIngest: () => makeIngester(() => {
        ingestCalls += 1;
        return { healthy: true, pending: false };
      }),
      presenceActivity: () => async () => {
        activityCalls += 1;
        return { failed: null, seats: [] };
      },
      presencePublish: () => async () => ({ failed: null, seats: [] }),
      presenceHeld: () => makeHeld(),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    expect(await waitFor(() => ingestCalls >= 1 && activityCalls >= 1, 1_000)).toBe(true);
    const afterStartIngest = ingestCalls;
    const afterStartActivity = activityCalls;

    // Wait past PRESENCE_REBIND_RETRY_MS (5_000 ms) + 800 ms so any stale non-Codex rebind slot
    // would fire and clamp into the 100 ms spin loop.
    await new Promise((r) => setTimeout(r, 5_800));
    expect(started.daemon.health().roots?.[0]?.presence?.healthy).toBe(true);
    expect(ingestCalls).toBe(afterStartIngest);
    expect(activityCalls).toBe(afterStartActivity);
  }, 15_000);
});

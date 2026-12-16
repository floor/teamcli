// Covers settled presence routes with no live seat bindings (stopped or unlaunched sessions):
// - fail-closed verdict stays `state: 'pending', healthy: false`
// - precise display reason: `'no seat has a live presence binding'`
// - no 2 s fault-retry loop while unbound (team-state and spool watchers wake on a new binding)
// - adding a live binding + first event (or restoring a binding with existing history) turns
//   the route healthy promptly
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMachineDaemon, type MachineDaemon } from '../src/daemon/host.ts';
import { createPresenceIngester } from '../src/daemon/presence/ingest.ts';
import { stagePresenceRecord } from '../src/daemon/presence/spool.ts';
import { emptySession, STATE_FILE, updateState } from '../src/state.ts';
import { messageKeyOf } from '../src/store/keys.ts';

const dirs: string[] = [];
const daemons: MachineDaemon[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) {
    try { await d.close(); } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorld(options?: { createPresenceDir?: boolean; withStateFile?: boolean }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'presence-nolive-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const stateDir = join(root, '.agents');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  messageKeyOf(home);
  if (options?.createPresenceDir === true) {
    mkdirSync(join(stateDir, 'presence', 'acme', 'worker', 'spool'), { recursive: true });
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  writeFileSync(join(stateDir, 'team.yaml'), `format: 1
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
  if (options?.withStateFile !== false) {
    updateState(stateDir, (s) => {
      const sess = (s.sessions.acme ??= emptySession());
      sess.seats.lead = { stage: 'named' };
      sess.seats.worker = { stage: 'named' };
    });
  }
  return { root, home, stateDir };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

describe('presence health for settled roots with no live seat bindings', () => {
  test('reports precise why with healthy=false, runs no 2 s fault-retry loop, and turns healthy promptly when a new binding arrives', async () => {
    const { root, home, stateDir } = makeWorld({ createPresenceDir: false, withStateFile: true });
    let stepCalls = 0;

    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.26-test',
      heartbeatMs: 500,
      restoreSweep: false,
      choresHosting: false,
      watchHosting: false,
      presenceHosting: true,
      presenceIngest: (route) => {
        const inner = createPresenceIngester({ stateDir: join(route.root, '.agents'), session: route.session });
        return {
          step: async () => {
            stepCalls += 1;
            return inner.step();
          },
          close: () => inner.close(),
          isClosed: () => inner.isClosed(),
        };
      },
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    // Wait for the initial startup pass to complete.
    await waitFor(() => stepCalls >= 1, 'initial presence pass');
    await new Promise((r) => setTimeout(r, 150));

    const initial = started.daemon.health().roots?.[0]?.presence;
    expect(initial?.state).toBe('pending');
    expect(initial?.healthy).toBe(false);
    expect(initial?.why).toBe('no seat has a live presence binding');

    // Wait > 2x PRESENCE_FAULT_RETRY_MS (2_000 ms): no 2 s fault-retry loop may fire while unbound.
    const callsAfterStart = stepCalls;
    await new Promise((r) => setTimeout(r, 4_500));
    expect(stepCalls).toBe(callsAfterStart);

    // Now a seat launches with a live binding and stages its first presence event:
    // the team-state / spool watchers must wake the route and turn it healthy promptly.
    const binding = 'prs_000011112222';
    updateState(stateDir, (s) => {
      const sess = (s.sessions.acme ??= emptySession());
      sess.seats.worker = {
        stage: 'ready',
        presence_binding: binding,
      };
    });
    const staged = stagePresenceRecord(stateDir, {
      session: 'acme',
      seat: 'worker',
      binding,
      source: 'runtime-hook',
      event: 'turn-start',
      ts: new Date().toISOString(),
    });
    expect(staged.kind).toBe('staged');

    await waitFor(
      () => started.daemon.health().roots?.[0]?.presence?.healthy === true,
      'route turns healthy promptly after new binding + event',
      2_000,
    );
    const live = started.daemon.health().roots?.[0]?.presence;
    expect(live?.state).toBe('serving');
    expect(live?.healthy).toBe(true);
    expect(live?.why).toBeNull();
  }, 15_000);

  test('a stopped session with an existing presence folder also reports no live binding without retrying, while a corrupt state file stays a fault', async () => {
    const { root, home, stateDir } = makeWorld({ createPresenceDir: true, withStateFile: true });
    let stepCalls = 0;

    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.26-test',
      heartbeatMs: 500,
      restoreSweep: false,
      choresHosting: false,
      watchHosting: false,
      presenceHosting: true,
      presenceIngest: (route) => {
        const inner = createPresenceIngester({ stateDir: join(route.root, '.agents'), session: route.session });
        return {
          step: async () => {
            stepCalls += 1;
            return inner.step();
          },
          close: () => inner.close(),
          isClosed: () => inner.isClosed(),
        };
      },
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    daemons.push(started.daemon);

    await waitFor(() => stepCalls >= 1, 'initial pass on stopped root');
    await new Promise((r) => setTimeout(r, 150));

    const stopped = started.daemon.health().roots?.[0]?.presence;
    expect(stopped?.state).toBe('pending');
    expect(stopped?.healthy).toBe(false);
    expect(stopped?.why).toBe('no seat has a live presence binding');

    // Corrupt team.state.json -> fail closed, MUST NOT claim 'no seat has a live presence binding'.
    writeFileSync(join(stateDir, STATE_FILE), '{corrupt-json');
    await waitFor(
      () => started.daemon.health().roots?.[0]?.presence?.why !== 'no seat has a live presence binding',
      'corrupt state file replaces no-live-binding reason with real fault',
      3_000,
    );
    const faulted = started.daemon.health().roots?.[0]?.presence;
    expect(faulted?.healthy).toBe(false);
    expect(faulted?.why).not.toBe('no seat has a live presence binding');
  }, 15_000);
});

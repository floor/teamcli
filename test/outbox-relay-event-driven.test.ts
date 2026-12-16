import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOutboxRelayLane } from '../src/daemon/outbox-relay.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { relayThroughOutbox, TAKEN_STALE_MS } from '../src/send/confined-outbox.ts';
import { emptySession, updateState } from '../src/state.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTeam(options?: { createSeatState?: boolean }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'outbox-relay-ev-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const dropDir = join(root, '.agents', 'send-drops', 'acme', 'worker');
  mkdirSync(dropDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  if (options?.createSeatState === true) {
    mkdirSync(join(root, '.agents', 'seat-state', 'acme'), { recursive: true });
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
    role: tester
    cli: grok
    vendor: synthetic
    model: Grok
    version: "4.7"
    cwd: .
    launch: grok
`);
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.worker = { stage: 'ready', pane: 'pane-1', workspace: 'ws-1' };
  });
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  return { base, root, home, team: loaded.team };
}

describe('event-driven confined-outbox relay lane', () => {
  test('relays an outbox request written into a session folder created AFTER lane start with poll disabled', async () => {
    // Neither .agents/seat-state nor .agents/seat-state/acme exists when the lane starts.
    const w = makeTeam({ createSeatState: false });
    const lane = startOutboxRelayLane({
      home: w.home,
      routes: () => [{ root: w.root, session: 'acme' }],
      teamFor: (r) => (r === w.root ? w.team : undefined),
      now: () => new Date(),
      log: () => {},
      // Effectively disable any fallback timer so only filesystem events can deliver the request.
      pollMs: 300_000,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
      let out = '';
      let err = '';
      const t0 = Date.now();
      const code = await relayThroughOutbox({
        command: 'ack',
        argv: ['11111111-2222-4333-8444-555555555555'],
        cwd: w.root,
        dir: join(w.root, '.agents'),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-1',
        stdout: (t) => { out += t; },
        stderr: (t) => { err += t; },
        waitMs: 1_500,
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(1_200);
      expect(code).toBe(1);
      expect(`${out}${err}`).toContain("no message of that id waits in the seat's own folder");
    } finally {
      lane.stop();
    }
  });

  test('relays an outbox request when seat-state exists at start but session and seat folders are created later', async () => {
    const w = makeTeam({ createSeatState: false });
    mkdirSync(join(w.root, '.agents', 'seat-state'), { recursive: true });
    const lane = startOutboxRelayLane({
      home: w.home,
      routes: () => [{ root: w.root, session: 'acme' }],
      teamFor: (r) => (r === w.root ? w.team : undefined),
      now: () => new Date(),
      log: () => {},
      pollMs: 300_000,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
      let out = '';
      let err = '';
      const t0 = Date.now();
      const code = await relayThroughOutbox({
        command: 'ack',
        argv: ['22222222-3333-4444-8555-666666666666'],
        cwd: w.root,
        dir: join(w.root, '.agents'),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-1',
        stdout: (t) => { out += t; },
        stderr: (t) => { err += t; },
        waitMs: 1_500,
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(1_200);
      expect(code).toBe(1);
      expect(`${out}${err}`).toContain("no message of that id waits in the seat's own folder");
    } finally {
      lane.stop();
    }
  });

  test('idle lane with default options runs no blanket periodic relay passes after startup', async () => {
    const w = makeTeam({ createSeatState: true });
    let relayCalls = 0;
    const lane = startOutboxRelayLane({
      home: w.home,
      routes: () => [{ root: w.root, session: 'acme' }],
      teamFor: (r) => (r === w.root ? w.team : undefined),
      now: () => new Date(),
      log: () => {},
      relay: async () => {
        relayCalls += 1;
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 2_300));
      // Only the single startup catch-up pass should run when no outbox events occur.
      expect(relayCalls).toBe(1);
    } finally {
      lane.stop();
    }
  });

  test('drains a burst of 5 requests (> RELAY_PER_PASS=3) completely with poll disabled', async () => {
    const w = makeTeam({ createSeatState: true });
    const lane = startOutboxRelayLane({
      home: w.home,
      routes: () => [{ root: w.root, session: 'acme' }],
      teamFor: (r) => (r === w.root ? w.team : undefined),
      now: () => new Date(),
      log: () => {},
      pollMs: 300_000,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const ids = [
        'aaaaaaaa-1111-4111-8111-111111111111',
        'bbbbbbbb-2222-4222-8222-222222222222',
        'cccccccc-3333-4333-8333-333333333333',
        'dddddddd-4444-4444-8444-444444444444',
        'eeeeeeee-5555-4555-8555-555555555555',
      ];
      const results = await Promise.all(
        ids.map((id) => {
          let out = '';
          let err = '';
          return relayThroughOutbox({
            command: 'ack',
            argv: [id],
            cwd: w.root,
            dir: join(w.root, '.agents'),
            seat: 'worker',
            session: 'acme',
            pane: 'pane-1',
            stdout: (t) => { out += t; },
            stderr: (t) => { err += t; },
            waitMs: 2_500,
          }).then((code) => ({ code, text: `${out}${err}` }));
        }),
      );
      for (const r of results) {
        expect(r.code).toBe(1);
        expect(r.text).toContain("no message of that id waits in the seat's own folder");
      }
    } finally {
      lane.stop();
    }
  });

  test('narrow degraded-only fallback polls only the unwatchable route and stops once watch attaches', async () => {
    const a = makeTeam({ createSeatState: true });
    const b = makeTeam({ createSeatState: true });
    const { watch } = await import('node:fs');
    let failRootA = true;
    const calls = { a: 0, b: 0 };
    const lane = startOutboxRelayLane({
      home: a.home,
      routes: () => [
        { root: a.root, session: 'acme' },
        { root: b.root, session: 'acme' },
      ],
      teamFor: (r) => (r === a.root ? a.team : r === b.root ? b.team : undefined),
      now: () => new Date(),
      log: () => {},
      pollMs: 80,
      watchFn: ((path: Parameters<typeof watch>[0], ...rest: unknown[]) => {
        if (failRootA && String(path).startsWith(a.root)) {
          throw new Error('synthetic watch unavailable');
        }
        return (watch as (...args: unknown[]) => ReturnType<typeof watch>)(path, ...rest);
      }) as typeof watch,
      relay: async (_dir, root) => {
        if (root === a.root) calls.a += 1;
        if (root === b.root) calls.b += 1;
        return 0;
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 350));
      // Unwatchable route A got degraded fallback ticks; healthy route B ran ONLY its startup pass.
      expect(calls.a).toBeGreaterThanOrEqual(3);
      expect(calls.b).toBe(1);

      // Once route A's watcher succeeds, the degraded timer stops completely.
      failRootA = false;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const aAfterRecover = calls.a;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(calls.a).toBe(aAfterRecover);
      expect(calls.b).toBe(1);
    } finally {
      lane.stop();
    }
  });

  test('pollMs: 0 disables fallback polling completely while post-start session folder events still relay', async () => {
    const w = makeTeam({ createSeatState: false });
    const lane = startOutboxRelayLane({
      home: w.home,
      routes: () => [{ root: w.root, session: 'acme' }],
      teamFor: (r) => (r === w.root ? w.team : undefined),
      now: () => new Date(),
      log: () => {},
      pollMs: 0,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      let out = '';
      let err = '';
      const t0 = Date.now();
      const code = await relayThroughOutbox({
        command: 'ack',
        argv: ['ffffffff-1111-4111-8111-111111111111'],
        cwd: w.root,
        dir: join(w.root, '.agents'),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-1',
        stdout: (t) => { out += t; },
        stderr: (t) => { err += t; },
        waitMs: 1_500,
      });
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(code).toBe(1);
      expect(`${out}${err}`).toContain("no message of that id waits in the seat's own folder");
    } finally {
      lane.stop();
    }
  });

  test('case 2 (mkdir race): seat and outbox-v2 created inside an existing session folder relay immediately with pollMs: 0', async () => {
    const w = makeTeam({ createSeatState: true });
    // Session folder exists at start, but neither worker/ nor worker/outbox-v2/ exists yet.
    const lane = startOutboxRelayLane({
      home: w.home,
      routes: () => [{ root: w.root, session: 'acme' }],
      teamFor: (r) => (r === w.root ? w.team : undefined),
      now: () => new Date(),
      log: () => {},
      pollMs: 0,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      let out = '';
      let err = '';
      const t0 = Date.now();
      const code = await relayThroughOutbox({
        command: 'ack',
        argv: ['33333333-4444-4555-8666-777777777777'],
        cwd: w.root,
        dir: join(w.root, '.agents'),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-1',
        stdout: (t) => { out += t; },
        stderr: (t) => { err += t; },
        waitMs: 1_500,
      });
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(code).toBe(1);
      expect(`${out}${err}`).toContain("no message of that id waits in the seat's own folder");
    } finally {
      lane.stop();
    }
  });

  test('case 3 (dynamic route attach/detach): newly attached route relays via events and detached route retires cleanly with pollMs: 0', async () => {
    const a = makeTeam({ createSeatState: false });
    const b = makeTeam({ createSeatState: false });
    const activeRoutes: { root: string; session: string }[] = [{ root: a.root, session: 'acme' }];
    const activeTeams = new Map([[a.root, a.team]]);
    let bRelayCount = 0;

    const lane = startOutboxRelayLane({
      home: a.home,
      routes: () => activeRoutes,
      teamFor: (r) => activeTeams.get(r),
      now: () => new Date(),
      log: () => {},
      pollMs: 0,
    });
    try {
      // Attach route B dynamically after start (matching host.ts attach).
      activeTeams.set(b.root, b.team);
      activeRoutes.push({ root: b.root, session: 'acme' });
      lane.trigger(b.root);
      await new Promise((resolve) => setTimeout(resolve, 100));

      let out = '';
      let err = '';
      const code = await relayThroughOutbox({
        command: 'ack',
        argv: ['44444444-5555-4666-8777-888888888888'],
        cwd: b.root,
        dir: join(b.root, '.agents'),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-1',
        stdout: (t) => { out += t; },
        stderr: (t) => { err += t; },
        waitMs: 1_500,
      });
      expect(code).toBe(1);
      expect(`${out}${err}`).toContain("no message of that id waits in the seat's own folder");
      bRelayCount += 1;
      expect(bRelayCount).toBe(1);

      // Detach route B dynamically (matching host.ts forget/detach): its watcher is retired and
      // subsequent writes into route B's outbox are not relayed.
      activeRoutes.splice(1, 1);
      activeTeams.delete(b.root);
      lane.sync();

      const outboxV2 = join(b.root, '.agents', 'seat-state', 'acme', 'worker', 'outbox-v2');
      const reqId = '55555555-6666-4777-8888-999999999999';
      writeFileSync(join(outboxV2, `${reqId}.request.json`), JSON.stringify({
        v: 2, id: reqId, command: 'ack', argv: [reqId], cwd: b.root, seat: 'worker', session: 'acme', pane: 'pane-1', at: new Date().toISOString(),
      }));
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(existsSync(join(outboxV2, `${reqId}.request.json`))).toBe(true);
      expect(existsSync(join(outboxV2, `${reqId}.result.json`))).toBe(false);
    } finally {
      lane.stop();
    }
  });

  test('case 6 (stale .taking recovery): one-shot timer fires at the exact stale deadline with pollMs: 0 and clears once recovered', async () => {
    const w = makeTeam({ createSeatState: true });
    const outboxV2 = join(w.root, '.agents', 'seat-state', 'acme', 'worker', 'outbox-v2');
    mkdirSync(outboxV2, { recursive: true });
    const reqId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const takingPath = join(outboxV2, `${reqId}.taking`);
    writeFileSync(takingPath, JSON.stringify({
      v: 2, id: reqId, command: 'ack', argv: [reqId], cwd: w.root, seat: 'worker', session: 'acme', pane: 'pane-1', at: new Date().toISOString(),
    }));
    // Backdate mtime to 180 ms before TAKEN_STALE_MS so the startup pass leaves it alone and arms
    // a single one-shot recovery timer at the exact stale deadline (~180 ms + 25 ms margin).
    const mtimeSec = (Date.now() - TAKEN_STALE_MS + 180) / 1000;
    utimesSync(takingPath, mtimeSec, mtimeSec);

    let passCount = 0;
    const { relayConfinedOutboxes } = await import('../src/commands/watch.ts');
    const lane = startOutboxRelayLane({
      home: w.home,
      routes: () => [{ root: w.root, session: 'acme' }],
      teamFor: (r) => (r === w.root ? w.team : undefined),
      now: () => new Date(),
      log: () => {},
      pollMs: 0,
      relay: async (dir, root, home, session, team, now) => {
        passCount += 1;
        return await relayConfinedOutboxes(dir, root, home, session, team, null, now);
      },
    });
    try {
      // Immediately after startup pass: not yet stale, so no .result.json yet and passCount === 1.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const resultPath = join(outboxV2, `${reqId}.result.json`);
      expect(existsSync(takingPath)).toBe(true);
      expect(existsSync(resultPath)).toBe(false);
      expect(passCount).toBe(1);

      // Past the stale deadline: one-shot timer fires and publishes the cut-off .result.json
      // (`.taking` remains until the requester writes `.consumed`, per `finishTake` step 6).
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(existsSync(resultPath)).toBe(true);
      const result = JSON.parse(readFileSync(resultPath, 'utf8')) as { code: number; err: string };
      expect(result.code).toBe(1);
      expect(result.err).toContain('the relay stopped while running this request');

      // Once `.result.json` stands, no further timer is armed (zero periodic pass).
      const passesAfterRecovery = passCount;
      expect(passesAfterRecovery).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(passCount).toBe(passesAfterRecovery);
    } finally {
      lane.stop();
    }
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runForget } from '../src/commands/forget.ts';
import { runDaemon, type DaemonCommandSources } from '../src/commands/daemon.ts';
import { daemonHealth, notifyDaemonRootRemoved, type DaemonHealth } from '../src/daemon/health.ts';
import { readDaemonState } from '../src/daemon/state.ts';
import { startMachineDaemon, type HostedWatchExtras } from '../src/daemon/host.ts';
import { eventLogSettingsFor } from '../src/bus/log-settings.ts';
import { busListening, startBus, type StartBusInput, type StartBusResult } from '../src/bus/server.ts';
import type { BrokerWorkSource } from '../src/idle_work.ts';
import { daemonLockPath, daemonLogPath, daemonSocketPath, daemonStatePath, machineConfigDir } from '../src/daemon/paths.ts';
import { mintPresenceBinding } from '../src/daemon/presence/contract.ts';
import { stagePresenceRecord } from '../src/daemon/presence/spool.ts';
import type { HostedRoute } from '../src/daemon/routes.ts';
import { STATE_FILE } from '../src/state.ts';
import { daemonSocketPath as sendSocketPath, startSendDaemon } from '../src/send/daemon.ts';
import { darwinServiceManager } from '../src/daemon/service-darwin.ts';
import type { ServiceManager, ServiceProgram, ServiceRunResult } from '../src/daemon/service.ts';
import { DAEMON_PROTOCOL_VERSION, type DaemonHealthSnapshot } from '../src/daemon/protocol.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { noteTeam, teamIdOf } from '../src/registry/teams.ts';
import { testIo, thisProcessJobRecord, thisProcessUnitRecord } from './helpers.ts';
import { intoRegistry, underRegistry } from './helpers/registry-team.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { readTeamConfig } from '../src/file/team-config.ts';

const TEAM = `format: 1
project: acme
coordinator: clerk
operator: op-1
session: acme
workspace:
  mode: shared
seats:
  - role: coordinator
    name: clerk
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "4.6"
    launch: claude
    leads: true
  - role: worker
    name: op-1
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    launch: claude
`;

const bases: string[] = [];

function scratch(): { base: string; root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-daemon-machine-')));
  bases.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), TEAM);
  return { base, root, home };
}

afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

/** A program on disk for the adapter scenes: an entry and one module beside it. The adapter
 *  keeps the entry's own folder as the whole program, so this folder is what a unit runs. */
function programAt(home: string, name = 'v1'): string {
  const folder = join(home, 'app', name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'module.js'), 'export const ok = true;\n');
  const entry = join(folder, 'cli.js');
  writeFileSync(entry, 'synthetic entry\n');
  return entry;
}

/** The runtime folders an install kept under this home. */
function runtimeFolders(home: string): string[] {
  try {
    return readdirSync(join(machineConfigDir(home), 'daemon-runtime')).sort();
  } catch {
    return [];
  }
}

/** The heartbeat runs on its own; poll the state record until it reflects the change. */
async function waitFor(check: () => Promise<boolean> | boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for the daemon state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The same poll, for a reading the scene needs to inspect rather than a yes/no. */
async function waitForValue<T>(check: () => Promise<T | null>, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the daemon reading');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function request(socketPath: string, line: string): Promise<Record<string, unknown>> {
  const { connect } = await import('node:net');
  return new Promise((resolve, reject) => {
    const socket = connect({ path: socketPath });
    let buffer = '';
    socket.on('connect', () => socket.write(`${line}\n`));
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
    });
    socket.on('error', reject);
  });
}

describe('one machine daemon hosts the existing send and bus endpoints in one process', () => {
  test('one start binds the machine socket and hosts send and bus for its root; health answers; mutations fail closed', async () => {
    const { root, home } = scratch();
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'service-manager',
      version: '0.5.3-daemon-test',
      heartbeatMs: 10_000,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      const machine = daemonSocketPath(home);
      expect(existsSync(machine)).toBe(true);
      expect(existsSync(join(root, '.agents', 'bus.sock'))).toBe(true);
      expect(existsSync(sendSocketPath('acme', root, home))).toBe(true);
      // The row also carries the bus's first-pass progress, whose exact instant depends on when
      // the background pass settled; the hosting facts are what this scene pins.
      expect(started.daemon.roots).toHaveLength(1);
      expect(started.daemon.roots[0]).toMatchObject({ root, team: 'acme', send: 'serving', bus: 'serving', why: null });
      expect(started.daemon.roots[0]?.firstPass).toBeDefined();

      const health = await daemonHealth(home);
      expect(health.state).toBe('running');
      expect(health.startedBy).toBe('service-manager');
      expect(health.features).toEqual({ broker: 'absent', watch: 'off' });
      expect(health.roots).toHaveLength(1);
      expect(health.roots[0]).toMatchObject({ root, team: 'acme', send: 'serving', bus: 'serving', why: null });
      expect(health.roots[0]?.firstPass).toBeDefined();

      const status = testIo(home, owner);
      expect(await runDaemon(['status'], status, sourcesOf(home))).toBe(0);
      expect(status.out).toContain('roots 1 (send 1, bus 1)');
      expect(status.out).not.toContain('not hosted here');

      const answer = await request(machine, JSON.stringify({ v: 1, id: 'a', op: 'send', scope: { root } }));
      expect(answer).toMatchObject({ ok: false, error: { code: 'daemon.auth-unsupported' } });

      const second = await startMachineDaemon({ home, roots: [root], startedBy: 'manual', version: 'test' });
      expect(second.kind).toBe('already-running');
    } finally {
      await started.daemon.close();
    }
    expect(existsSync(daemonSocketPath(home))).toBe(false);
    const after = await daemonHealth(home);
    expect(after.state).toBe('not-running');
  });

  test('a bad stored workspace landing still serves the mail endpoints without restoring seats', async () => {
    const { root, home } = scratch();
    const file = join(root, '.agents', 'team.yaml');
    intoRegistry(root, home);
    const lobby = resolveLobby(home);
    mkdirSync(lobby, { recursive: true });
    const bad = TEAM.replace('workspace:', `trust:\n  - ${lobby}\n  - ${root}\nworkspace:`)
      .replace('  mode: shared', '  mode: shared\n  path: .agents/worktrees/{task}');
    expect(writeTeamText(file, bad, { home, source: 'registry' }).ok).toBe(true);
    await underRegistry(async () => {
      expect(readTeamConfig(root, { home })).toMatchObject({ ok: false });
      const restore: string[] = [];
      const started = await startMachineDaemon({
        home, roots: [root], startedBy: 'service-manager', version: 'test', heartbeatMs: 25,
        restoreSweep: async (target) => { restore.push(target); throw new Error('an invalid team must not restore'); },
      });
      if (started.kind !== 'serving') throw new Error('the machine daemon did not start');
      try {
        expect(started.daemon.roots[0]).toMatchObject({ team: 'acme', send: 'serving', bus: 'serving', why: null });
        expect(existsSync(sendSocketPath('acme', root, home))).toBe(true);
        expect(await busListening(root)).toBe(true);
        expect(eventLogSettingsFor(root, home).unknown).toBeUndefined();
        unlinkSync(join(root, '.agents', 'bus.sock'));
        await waitFor(async () => readFileSync(daemonLogPath(home), 'utf8').includes('bus restarted')
          && await busListening(root));
        expect(restore).toEqual([]);
      } finally { await started.daemon.close(); }
    });
  });

  test('a crash’s leftover lock and socket are reclaimed by the next start', async () => {
    const { root, home } = scratch();
    // What a daemon killed without a clean stop leaves behind: its lock file, held by a pid that
    // is gone, and the socket file it never unlinked. The pid is above this machine's live range,
    // so `kill(pid, 0)` answers ESRCH; the socket is a real one whose server was closed.
    mkdirSync(machineConfigDir(home), { recursive: true, mode: 0o700 });
    const lockPath = daemonLockPath(home);
    writeFileSync(lockPath, '999999\n');
    const socketPath = daemonSocketPath(home);
    const stale = createServer();
    // Measured here: a bound unix socket renamed while listening keeps its socket file when the
    // server closes, while the name it was bound at is unlinked. Moving it onto the daemon's path
    // therefore leaves exactly the socket a killed daemon leaves — a socket entry nobody listens on.
    const staging = join(machineConfigDir(home), 'stale.sock');
    await new Promise<void>((done, fail) => {
      stale.once('error', fail);
      stale.listen(staging, () => done());
    });
    renameSync(staging, socketPath);
    await new Promise<void>((done, fail) => stale.close((error) => (error ? fail(error) : done())));
    expect(existsSync(socketPath)).toBe(true);
    expect(lstatSync(socketPath).isSocket()).toBe(true);

    const started = await startMachineDaemon({ home, roots: [root], startedBy: 'service-manager', version: 'test' });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      // The dead holder's lock is replaced by this process, and the stale socket was unlinked and
      // bound again: the next start needs no manual cleanup and starts no second daemon.
      expect(readFileSync(lockPath, 'utf8')).toBe(`${process.pid}\n`);
      expect(existsSync(socketPath)).toBe(true);
      const health = await daemonHealth(home);
      expect(health.state).toBe('running');
      expect(health.pid).toBe(process.pid);
    } finally {
      await started.daemon.close();
    }
  });

  test('the same checkout named twice is hosted once and recorded once as a duplicate', async () => {
    const { base, root, home } = scratch();
    const link = join(base, 'repo-link');
    symlinkSync(root, link);
    const started = await startMachineDaemon({
      home,
      roots: [root, link],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 10_000,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      expect(started.daemon.routes).toHaveLength(1);
      expect(started.daemon.routes[0]?.root).toBe(root);
      expect(started.daemon.roots.map((one) => one.send)).toEqual(['serving', 'failed']);
      expect(started.daemon.roots[1]?.root).toBe(root);
      expect(started.daemon.roots[1]?.why).toBe('this checkout is already hosted by this daemon');
    } finally {
      await started.daemon.close();
    }
  });

  test('status names a checkout whose endpoints failed to start', async () => {
    const { base, root, home } = scratch();
    const absent = join(base, 'absent');
    const started = await startMachineDaemon({
      home,
      roots: [root, absent],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 10_000,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      const status = testIo(home, owner);
      expect(await runDaemon(['status'], status, sourcesOf(home))).toBe(0);
      expect(status.out).toContain('roots 2 (send 1, bus 1)');
      // Both endpoints of the unreadable checkout failed to start, and the line names the
      // checkout and the reason rather than counting them as merely not hosted.
      expect(status.out).toContain(`2 endpoints failed (send for ${absent}: `);
      expect(status.out).toContain(`bus for ${absent}: `);
      // Alarm-stream health has its own line since 4f30f30269; endpoint failures stay
      // on the daemon summary rather than becoming an extra endpoint-only line.
      expect(status.out.trim().split('\n')).toEqual([
        expect.stringContaining(`2 endpoints failed (send for ${absent}: `),
        'alarm streams: not reported by this daemon',
      ]);

      const json = testIo(home, owner);
      expect(await runDaemon(['status', '--json'], json, sourcesOf(home))).toBe(0);
      const doc = JSON.parse(json.out) as { daemon: { roots: Array<Record<string, unknown>> } };
      expect(doc.daemon.roots).toHaveLength(2);
      expect(doc.daemon.roots[1]).toMatchObject({ root: absent, send: 'failed', bus: 'failed' });
    } finally {
      await started.daemon.close();
    }
  });

  test('the machine folder is 0700 and its socket, state, lock and log are 0600', async () => {
    const { root, home } = scratch();
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 10_000,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      const mode = (path: string): number => statSync(path).mode & 0o777;
      expect(mode(machineConfigDir(home))).toBe(0o700);
      expect(mode(daemonSocketPath(home))).toBe(0o600);
      expect(mode(daemonStatePath(home))).toBe(0o600);
      expect(mode(daemonLockPath(home))).toBe(0o600);
      expect(mode(daemonLogPath(home))).toBe(0o600);
    } finally {
      await started.daemon.close();
    }
  });

  test('malformed, non-object and oversized request lines keep their refusal bytes', async () => {
    const { root, home } = scratch();
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 10_000,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      const machine = daemonSocketPath(home);
      // A line that never parsed carries no version of its own, so the refusal names this
      // daemon's current protocol version.
      const refusal = (message: string): Record<string, unknown> => ({
        v: DAEMON_PROTOCOL_VERSION,
        id: '',
        ok: false,
        error: { code: 'daemon.bad-frame', message },
      });
      expect(await request(machine, 'this is not json')).toEqual(refusal('the request line is not JSON'));
      expect(await request(machine, '42')).toEqual(refusal('the request is not a JSON object'));
      // The frame limit counts the newline: 65,536 buffered characters pass the frame check and
      // are refused by the protocol parser as a non-JSON line.
      expect(await request(machine, 'x'.repeat(65_535))).toEqual(refusal('the request line is not JSON'));
      // One character more is over the limit and refused before the newline search.
      expect(await request(machine, 'x'.repeat(65_536))).toEqual(refusal('the request line exceeds the frame limit'));
    } finally {
      await started.daemon.close();
    }
  });

  test('the heartbeat closes and restarts a hosted send endpoint that stopped answering', async () => {
    const { root, home } = scratch();
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 25,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      const socket = sendSocketPath('acme', root, home);
      expect(existsSync(socket)).toBe(true);
      unlinkSync(socket);
      // Three probes in a row fail, the dead handle is closed and the endpoint is started again
      // in this process: the socket is bound again without the daemon exiting.
      await waitFor(() => existsSync(socket));

      const health = await daemonHealth(home);
      expect(health.roots[0]).toMatchObject({ send: 'serving', bus: 'serving' });

      const status = testIo(home, owner);
      expect(await runDaemon(['status'], status, sourcesOf(home))).toBe(0);
      expect(status.out).toContain('roots 1 (send 1, bus 1)');
      expect(status.out).not.toContain('did not start here');
    } finally {
      await started.daemon.close();
    }
  });

  test('a caller field stays untrusted, and close destroys an idle connection', async () => {
    const { root, home } = scratch();
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 10_000,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    const machine = daemonSocketPath(home);
    const { connect } = await import('node:net');
    const idle = connect({ path: machine });
    try {
      await new Promise<void>((resolve, reject) => {
        idle.on('error', reject);
        idle.on('connect', () => resolve());
      });
      const forged = await request(
        machine,
        JSON.stringify({ v: 1, id: 'h1', op: 'health', scope: { seat: 'forged' }, caller: { seat: 'forged' } }),
      );
      expect(forged).toMatchObject({ v: 1, id: 'h1', ok: true });
      expect(JSON.stringify(forged)).not.toContain('forged');
      const closed = new Promise<boolean>((resolve) => {
        idle.on('close', () => resolve(true));
        setTimeout(() => resolve(false), 500);
      });
      await started.daemon.close();
      expect(await closed).toBe(true);
    } finally {
      await started.daemon.close();
      idle.destroy();
    }
  });

  test('a close during an in-flight endpoint refresh waits for it and leaves nothing written after it', async () => {
    const { base, root, home } = scratch();
    // A socket that accepts the heartbeat's ping and never answers holds the refresh in flight
    // for the whole probe timeout, so a close started while it is pending is the case under
    // test: its late answer used to mark the closed daemon's bus failed and append one line
    // after the machine folder had been released.
    const silentPath = join(base, 'silent.sock');
    const held: Socket[] = [];
    let accepted = false;
    const silent = createServer((socket) => {
      held.push(socket);
      socket.on('error', () => undefined);
      accepted = true;
    });
    try {
      await new Promise<void>((resolve) => silent.listen(silentPath, resolve));
      const sendStart = async (): Promise<{ kind: 'already-running'; socketPath: string; pid: null }> => ({
        kind: 'already-running',
        socketPath: silentPath,
        pid: null,
      });
      const started = await startMachineDaemon({
        home,
        roots: [root],
        startedBy: 'manual',
        version: '0.5.3-daemon-test',
        heartbeatMs: 25,
        sendStart,
      });
      expect(started.kind).toBe('serving');
      if (started.kind !== 'serving') return;
      try {
        await waitFor(() => accepted, 3_000);
        const at = Date.now();
        await started.daemon.close();
        const closeMs = Date.now() - at;
        // Ownership is released: the close removed its socket and record, and the machine
        // folder is now free to go. A refresh that settled after the close would recreate it
        // to append its late line; the late answer's own timeout is the send probe's 2 s.
        rmSync(machineConfigDir(home), { recursive: true, force: true });
        const settleBy = at + 2_700;
        if (Date.now() < settleBy) await new Promise((resolve) => setTimeout(resolve, settleBy - Date.now()));
        expect(existsSync(machineConfigDir(home))).toBe(false);
        // The close admitted the refresh it found in flight and waited for it before releasing
        // ownership, so the probe had settled when the close answered, not after it.
        expect(closeMs).toBeGreaterThanOrEqual(1_000);
      } finally {
        await started.daemon.close();
      }
    } finally {
      for (const socket of held.splice(0)) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  test('a close that lands during a bus revive closes the revived listener instead of adopting it', async () => {
    const { root, home } = scratch();
    // The injected start holds the revive until the close has begun, so the bus it binds is a
    // listener that lands after admission had already spliced the handles it stops.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const reviving = new Promise<void>((resolve) => { reached = resolve; });
    let outcome: StartBusResult['kind'] | null = null;
    const busStart = async (input: StartBusInput): Promise<StartBusResult> => {
      reached();
      await held;
      const result = await startBus(input);
      outcome = result.kind;
      return result;
    };
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 25,
      busStart,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      unlinkSync(join(root, '.agents', 'bus.sock'));
      await reviving;
      const closeRun = started.daemon.close();
      release();
      await closeRun;
      // The revive did bind a listener, behind the close that had already spliced the handles
      // it stops; it may not outlive that close.
      expect(outcome as StartBusResult['kind'] | null).toBe('serving');
      expect(await busListening(root)).toBe(false);
    } finally {
      release();
      await started.daemon.close();
    }
  });

  test('a refresh whose root fails still drains its other root before the close releases ownership', async () => {
    const { base, root, home } = scratch();
    const second = join(base, 'second');
    mkdirSync(join(second, '.agents'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: second });
    writeFileSync(
      join(second, '.agents', 'team.yaml'),
      TEAM.replace('project: acme', 'project: acme-second').replace('session: acme', 'session: acme-second'),
    );
    const roots = [root, second];
    // One refresh holds a revive for each root. The first root's start throws, which used to
    // settle the whole refresh at once; the second root is held, so the close trusted that
    // settlement and released ownership while a real listener could still be bound.
    const entered = roots.map(() => {
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      return { reached, reach };
    });
    const releases = roots.map(() => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      return { held, release };
    });
    let lateSettled!: () => void;
    const lateStart = new Promise<void>((resolve) => { lateSettled = resolve; });
    let outcome: StartBusResult['kind'] | null = null;
    const busStart = async (input: StartBusInput): Promise<StartBusResult> => {
      const index = roots.indexOf(input.root);
      entered[index]?.reach();
      await releases[index]?.held;
      if (index === 0) throw new Error('the synthetic bus start failed');
      const result = await startBus(input);
      outcome = result.kind;
      lateSettled();
      return result;
    };
    const started = await startMachineDaemon({
      home,
      roots,
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 25,
      busStart,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    let closeRun: Promise<void> | null = null;
    try {
      // Both sockets are unlinked in one tick, so the next beat finds both stopped and its one
      // refresh holds both revives: the failing start and the held one belong to the same run.
      for (const one of roots) unlinkSync(join(one, '.agents', 'bus.sock'));
      await Promise.all(entered.map((one) => one.reached));
      closeRun = started.daemon.close();
      releases[0]?.release();
      // The failing root has rejected and the held root has not drained. The close may not
      // release the lock or unlink the record while that revive can still bind a listener.
      const deadline = Date.now() + 600;
      let releasedEarly = false;
      while (Date.now() < deadline) {
        if (!existsSync(daemonLockPath(home))) {
          releasedEarly = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(releasedEarly).toBe(false);
      // Releasing the held revive binds its listener; the close joins that task, closes the
      // late listener, and only then releases ownership.
      releases[1]?.release();
      await closeRun;
      expect(outcome as StartBusResult['kind'] | null).toBe('serving');
      expect(await busListening(second)).toBe(false);
      expect(existsSync(daemonLockPath(home))).toBe(false);
      expect(existsSync(daemonStatePath(home))).toBe(false);
    } finally {
      for (const one of releases) one.release();
      if (closeRun !== null) await closeRun.catch(() => undefined);
      await started.daemon.close();
      await lateStart;
      await waitFor(async () => (await busListening(second)) === false, 3_000);
    }
  });

  test('a close whose endpoint refresh never settles answers pending and keeps ownership', async () => {
    const { root, home } = scratch();
    // The injected start holds the revive forever, so the refresh the close joins never settles.
    // The close must answer within its bound and keep the lock, the record and the socket: a
    // timer that released live work would let a listener bind behind a released daemon.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const reviving = new Promise<void>((resolve) => { reached = resolve; });
    let outcome: StartBusResult['kind'] | null = null;
    const busStart = async (input: StartBusInput): Promise<StartBusResult> => {
      reached();
      await held;
      const result = await startBus(input);
      outcome = result.kind;
      return result;
    };
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 25,
      refreshCloseBoundMs: 250,
      busStart,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      unlinkSync(join(root, '.agents', 'bus.sock'));
      await reviving;
      const at = Date.now();
      const closeRun = started.daemon.close();
      const answered = await Promise.race([
        closeRun.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
      ]);
      expect(answered).toBe(true);
      expect(Date.now() - at).toBeLessThan(2_000);
      // The answer is pending, not a release: everything the daemon owns still stands, so no
      // later daemon can take these routes while the held revive might still bind a listener.
      expect(existsSync(daemonLockPath(home))).toBe(true);
      expect(existsSync(daemonStatePath(home))).toBe(true);
      expect(existsSync(daemonSocketPath(home))).toBe(true);
      // Only a later close that finds the refresh settled releases ownership.
      release();
      await waitFor(() => outcome === 'serving', 3_000);
      await waitFor(async () => (await busListening(root)) === false, 3_000);
      await started.daemon.close();
      expect(existsSync(daemonLockPath(home))).toBe(false);
      expect(existsSync(daemonStatePath(home))).toBe(false);
    } finally {
      release();
      await started.daemon.close();
    }
  });

  test('the heartbeat restarts a hosted bus whose socket stopped answering', async () => {
    const { root, home } = scratch();
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 25,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      const socket = join(root, '.agents', 'bus.sock');
      unlinkSync(socket);
      // Health reads the saved endpoint row before probing. Fence this restart and its actual
      // listener first, then its saved row, rather than pairing the old serving row with the
      // replacement socket while recovery is still in flight.
      await waitFor(async () => {
        if (!readFileSync(daemonLogPath(home), 'utf8').includes('bus restarted')) return false;
        if (!(await busListening(root))) return false;
        const saved = readDaemonState(home);
        if (saved.kind !== 'ok') return false;
        const rootState = saved.state.roots.find((row) => row.root === root);
        return rootState?.bus === 'serving' && rootState.why === null
          && rootState.busFailedAt === null && rootState.busWhy === null && existsSync(socket);
      }, 15_000);

      const health = await daemonHealth(home);
      expect(health.roots[0]).toMatchObject({
        send: 'serving',
        bus: 'serving',
        why: null,
      });
      expect(readFileSync(daemonLogPath(home), 'utf8')).toContain('bus restarted');

      const status = testIo(home, owner);
      expect(await runDaemon(['status'], status, sourcesOf(home))).toBe(0);
      expect(status.out).toContain('roots 1 (send 1, bus 1)');
      expect(status.out).not.toContain('not hosted here');
    } finally {
      await started.daemon.close();
    }
  });

  test('the roots loop asks for a background first pass and records the pass once it settles', async () => {
    const { root, home } = scratch();
    const inputs: StartBusInput[] = [];
    const initialBusStart = async (input: StartBusInput): Promise<StartBusResult> => {
      inputs.push(input);
      return startBus(input);
    };
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 25,
      initialBusStart,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      // The roots loop never waits for the pass: it asks for it in the background.
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.initialReconcile).toBe('background');
      // The empty store's pass settles at once; the record then carries its instant, and both
      // status surfaces print it, never claiming caught up without a time.
      const done = await waitForValue(async () => {
        const entry = (await daemonHealth(home)).roots[0];
        return entry?.firstPass !== undefined && !entry.firstPass.running ? entry.firstPass : null;
      }, 10_000);
      expect(typeof done.doneAt).toBe('string');
      const status = testIo(home, owner);
      expect(await runDaemon(['status'], status, sourcesOf(home))).toBe(0);
      expect(status.out).toContain(`first pass done at ${done.doneAt} for ${root}`);
    } finally {
      await started.daemon.close();
    }
  });

  test('a slow background pass on root 1 never holds root 2 back, never says done early, and a revive uses the awaited start or clears firstPass on busy', async () => {
    const { base, root, home } = scratch();
    const second = join(base, 'repo-two');
    mkdirSync(join(second, '.agents'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: second });
    writeFileSync(
      join(second, '.agents', 'team.yaml'),
      TEAM.replace('project: acme', 'project: beta').replace('session: acme', 'session: beta'),
    );

    let root1Running = true;
    let root1Scanned = 1_234;
    const initialInputs: StartBusInput[] = [];
    const reviveInputs: StartBusInput[] = [];
    let reviveMode: 'real' | 'busy' = 'real';

    const initialBusStart = async (input: StartBusInput): Promise<StartBusResult> => {
      initialInputs.push(input);
      const started = await startBus(input);
      if (started.kind !== 'serving' || input.root !== root) return started;
      return {
        ...started,
        handle: {
          ...started.handle,
          firstPass: () =>
            root1Running
              ? { running: true, scanned: root1Scanned, doneAt: null }
              : { running: false, scanned: root1Scanned, doneAt: '2026-11-03T19:45:00.000Z', errors: false },
        },
      };
    };

    const busStart = async (input: StartBusInput): Promise<StartBusResult> => {
      reviveInputs.push(input);
      if (reviveMode === 'busy') return { kind: 'busy' };
      return startBus(input);
    };

    const started = await startMachineDaemon({
      home,
      roots: [root, second],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 20,
      initialBusStart,
      busStart,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      expect(initialInputs.map((i) => ({ root: i.root, mode: i.initialReconcile }))).toEqual([
        { root, mode: 'background' },
        { root: second, mode: 'background' },
      ]);

      // Wait until root 2's empty store settles while root 1 is still running its first pass.
      const snapshot = await waitForValue(async () => {
        const h = await daemonHealth(home);
        const r1 = h.roots.find((entry) => entry.root === root);
        const r2 = h.roots.find((entry) => entry.root === second);
        return r1?.firstPass?.running === true && r2?.firstPass?.running === false ? { r1, r2 } : null;
      }, 5_000);
      expect(snapshot.r1.firstPass).toEqual({ running: true, scanned: 1_234, doneAt: null });
      expect(snapshot.r2.firstPass?.running).toBe(false);

      // `team daemon status` reports root 1 as running (with grouped count) and root 2 as done, never claiming done early for root 1.
      const statusRunning = testIo(home, owner);
      expect(await runDaemon(['status'], statusRunning, sourcesOf(home))).toBe(0);
      expect(statusRunning.out).toContain(`first pass running for ${root} (1,234 files scanned)`);
      if (snapshot.r2.firstPass && !snapshot.r2.firstPass.running) {
        expect(statusRunning.out).toContain(`first pass done at ${snapshot.r2.firstPass.doneAt} for ${second}`);
      }
      expect(statusRunning.out).not.toMatch(new RegExp(`first pass done at [^;\\n]+ for ${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:;|\\n|$)`));

      // Unlinking root 1's bus socket triggers a revive through `busStart`, which omits `initialReconcile` (keeping the awaited start).
      unlinkSync(join(root, '.agents', 'bus.sock'));
      const revivedRoot = await waitForValue(async () => {
        if (reviveInputs.length === 0) return null;
        const h = await daemonHealth(home);
        const r1 = h.roots.find((entry) => entry.root === root);
        return r1?.bus === 'serving' && r1.firstPass?.running === false ? r1 : null;
      }, 5_000);
      expect(reviveInputs[0]?.initialReconcile).toBeUndefined();
      expect(revivedRoot.firstPass?.running).toBe(false);
      if (revivedRoot.firstPass && !revivedRoot.firstPass.running) {
        expect(typeof revivedRoot.firstPass.doneAt).toBe('string');
      }

      // If a later revive finds another process serving the bus (`busy`), `firstPass` is cleared.
      reviveMode = 'busy';
      unlinkSync(join(root, '.agents', 'bus.sock'));
      await waitFor(async () => {
        const h = await daemonHealth(home);
        const r1 = h.roots.find((entry) => entry.root === root);
        return reviveInputs.length >= 2 && r1?.bus === 'serving' && r1.firstPass === undefined;
      }, 5_000);
    } finally {
      await started.daemon.close();
    }
  });

  test('a bus row that failed follows a live socket back to serving, and a send recovery never clears the bus row\'s reason', async () => {
    const { base, root, home } = scratch();
    const absent = join(base, 'absent-send.sock');
    const liveSend = join(base, 'live-send.sock');
    // Answer the probe's ping as a live send daemon does: a socket that only half-closes leaves
    // the probe waiting out its timeout, and a later server close waits on that connection.
    const sendListener = createServer((socket) => {
      socket.on('data', () => socket.write(`${JSON.stringify({ ok: true, pong: true })}\n`));
    });
    await new Promise<void>((done) => sendListener.listen(liveSend, () => done()));
    let sendStarts = 0;
    const sendStart = async (): Promise<{ kind: 'already-running'; socketPath: string; pid: number | null }> => {
      sendStarts += 1;
      // The start at daemon start names a socket nothing answers, so the send row stops
      // answering and is restarted; the restart names a socket that does.
      return sendStarts === 1
        ? { kind: 'already-running', socketPath: absent, pid: null }
        : { kind: 'already-running', socketPath: liveSend, pid: process.pid };
    };
    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.3-daemon-test',
      heartbeatMs: 20,
      sendStart,
      // The start loses to the lock a standalone bus holds while its listener already answers.
      initialBusStart: async (): Promise<StartBusResult> => ({ kind: 'locked' }),
      busStart: async (): Promise<StartBusResult> => ({ kind: 'locked' }),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    let busListener: ReturnType<typeof createServer> | null = null;
    try {
      // The bus row carries its own reason, and the send row's failure and recovery must not
      // touch it: only the bus's own answer clears it.
      const failed = await waitForValue(async () => {
        const entry = (await daemonHealth(home)).roots.find((one) => one.root === root);
        return entry?.bus === 'failed' ? entry : null;
      }, 5_000);
      expect(failed.busWhy).toBe('another bus server is starting');

      await waitForValue(async () => (sendStarts >= 2 ? true : null), 5_000);
      const afterSend = await waitForValue(async () => {
        const entry = (await daemonHealth(home)).roots.find((one) => one.root === root);
        return entry?.send === 'already-running' && entry.sendWhy === null ? entry : null;
      }, 5_000);
      expect(afterSend.bus).toBe('failed');
      expect(afterSend.busWhy).toBe('another bus server is starting');

      // A live socket is a serving bus whatever the row said: another process's start may have
      // been holding this very lock while it answered. The row follows the socket and its reason
      // clears with it, with no revive of this daemon's own.
      busListener = createServer((socket) => socket.end());
      await new Promise<void>((done) => busListener!.listen(join(root, '.agents', 'bus.sock'), () => done()));
      const served = await waitForValue(async () => {
        const entry = (await daemonHealth(home)).roots.find((one) => one.root === root);
        return entry?.bus === 'serving' && entry.busFailedAt === null ? entry : null;
      }, 5_000);
      expect(served.busWhy === undefined || served.busWhy === null).toBe(true);
    } finally {
      // The daemon closes first: while it beats, it keeps probing both sockets, and a listener
      // closed under a probing daemon waits for a connection the probe has not let go.
      await started.daemon.close();
      if (busListener !== null) await new Promise<void>((done) => busListener!.close(() => done()));
      await new Promise<void>((done) => sendListener.close(() => done()));
    }
  }, 20_000);
});

describe('the service adapter writes and registers one user unit, neutrally', () => {
  test('install writes the unit and registers it; uninstall removes it', () => {
    const { home } = scratch();
    const calls: string[][] = [];
    const runner = (command: string, args: string[]): ServiceRunResult => {
      calls.push([command, ...args]);
      return { status: 0, stdout: '', stderr: '' };
    };
    const manager = darwinServiceManager({ runner, uid: 501, accountHome: home });
    const entry = programAt(home);
    const installed = manager.install(home, { execPath: '/runtime/bin/node', entry, roots: ['/repo'] });
    expect(installed.ok).toBe(true);
    if (!installed.ok) return;
    const unit = readFileSync(installed.unitPath, 'utf8');
    expect(unit).toContain('/runtime/bin/node');
    // The unit runs the retained copy of the whole program, never the package folder.
    const retained = installed.program?.[1] ?? '';
    expect(retained.startsWith(join(machineConfigDir(home), 'daemon-runtime'))).toBe(true);
    expect(readFileSync(retained, 'utf8')).toBe('synthetic entry\n');
    expect(readFileSync(join(retained, '..', 'module.js'), 'utf8')).toBe('export const ok = true;\n');
    expect(unit).toContain(retained);
    expect(unit).not.toContain(entry);
    expect(unit).toContain('daemon');
    expect(unit).toContain('run');
    expect(unit).toContain('--started-by');
    expect(unit).toContain('service-manager');
    // The unit names no checkout. A service start reads the registry, so yesterday's root is not frozen in.
    expect(unit).not.toContain('--root');
    expect(unit).not.toContain('/repo');
    expect(unit).toContain('RunAtLoad');
    expect(unit).toContain('KeepAlive');
    // Delivery runs in the daemon: never the background class, which starves its event loop.
    expect(unit).toMatch(/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
    expect(unit).not.toContain('<string>Background</string>');
    expect(calls[0]?.[0]).toBe('launchctl');
    expect(calls[0]?.slice(1, 3)).toEqual(['bootstrap', 'gui/501']);
    expect(calls[0]?.[3]).toBe(installed.unitPath);

    const removed = manager.uninstall(home);
    expect(removed).toMatchObject({ ok: true, removed: true });
    expect(existsSync(installed.unitPath)).toBe(false);
  });

  test('the unit carries the presence opt-in exactly when the install program asks for it', () => {
    const { home } = scratch();
    const manager = darwinServiceManager({ runner: () => ({ status: 0, stdout: '', stderr: '' }), uid: 501, accountHome: home });
    const entry = programAt(home);
    const plain = manager.install(home, { execPath: '/runtime/bin/node', entry, roots: ['/repo'] });
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    expect(readFileSync(plain.unitPath, 'utf8')).not.toContain('--presence');

    const opted = manager.install(home, {
      execPath: '/runtime/bin/node', entry, roots: ['/repo'], presence: true,
    });
    expect(opted.ok).toBe(true);
    if (!opted.ok) return;
    const unit = readFileSync(opted.unitPath, 'utf8');
    expect(unit).toContain('--presence');
    // The same run command, one flag longer: the service manager still starts `daemon run` as the
    // owner with no terminal, and the opt-in survives login restarts with the unit.
    expect(unit).toContain('--started-by');
    expect(unit).toContain('service-manager');
  });

  test('the unit carries the watch opt-in exactly when the install program asks for it', () => {
    const { home } = scratch();
    const manager = darwinServiceManager({ runner: () => ({ status: 0, stdout: '', stderr: '' }), uid: 501, accountHome: home });
    const entry = programAt(home);
    const plain = manager.install(home, { execPath: '/runtime/bin/node', entry, roots: ['/repo'] });
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    expect(readFileSync(plain.unitPath, 'utf8')).not.toContain('--watch');

    // The watch opt-in is independent of presence: a presence-only unit carries no watch flag.
    const presenceOnly = manager.install(home, {
      execPath: '/runtime/bin/node', entry, roots: ['/repo'], presence: true,
    });
    expect(presenceOnly.ok).toBe(true);
    if (!presenceOnly.ok) return;
    expect(readFileSync(presenceOnly.unitPath, 'utf8')).not.toContain('--watch');

    const opted = manager.install(home, {
      execPath: '/runtime/bin/node', entry, roots: ['/repo'], watch: true,
    });
    expect(opted.ok).toBe(true);
    if (!opted.ok) return;
    const unit = readFileSync(opted.unitPath, 'utf8');
    expect(unit).toContain('--watch');
    expect(unit).not.toContain('--presence');
    // The same run command, one flag longer: the service manager still starts `daemon run` as the
    // owner with no terminal, and the opt-in survives login restarts with the unit.
    expect(unit).toContain('--started-by');
    expect(unit).toContain('service-manager');
  });

  test('a refused registration carries a neutral why, never the platform facility name', () => {
    const { home } = scratch();
    const manager = darwinServiceManager({
      runner: () => ({ status: 1, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }),
      uid: 501,
      accountHome: home,
      sleep: () => {},
    });
    const entry = programAt(home);
    const installed = manager.install(home, { execPath: '/runtime/bin/node', entry, roots: [] });
    expect(installed.ok).toBe(false);
    if (installed.ok) return;
    expect(installed.why).toBe('the system\'s service manager refused to start the daemon');
    expect(installed.why).not.toContain('launchctl');
    expect(installed.why).not.toContain('launchd');
  });

  test('a failed first install leaves no unit the next login could load, and no copy behind', () => {
    const { home } = scratch();
    const manager = darwinServiceManager({
      runner: () => ({ status: 1, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }),
      uid: 501,
      accountHome: home,
      sleep: () => {},
    });
    const entry = programAt(home);
    const installed = manager.install(home, { execPath: '/runtime/bin/node', entry, roots: ['/repo'] });
    expect(installed.ok).toBe(false);
    // The definition was written before the registration was refused; it is taken back out so
    // the service manager cannot load an unregistered unit at the next login, and the copy the
    // failed install added goes with it: nothing it could not finish stays behind.
    expect(existsSync(manager.unitPath(home))).toBe(false);
    expect(runtimeFolders(home)).toEqual([]);
  });

  test('a failed reinstall puts the earlier unit back for the next login', () => {
    const { home } = scratch();
    const good = darwinServiceManager({ runner: () => ({ status: 0, stdout: '', stderr: '' }), uid: 501, accountHome: home });
    const first = good.install(home, { execPath: '/runtime/bin/node', entry: programAt(home, 'v1'), roots: ['/repo'] });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const before = readFileSync(first.unitPath, 'utf8');
    const failing = darwinServiceManager({
      runner: () => ({ status: 1, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }),
      uid: 501,
      accountHome: home,
      sleep: () => {},
    });
    const again = failing.install(home, { execPath: '/runtime/bin/node', entry: programAt(home, 'v2'), roots: ['/repo'] });
    expect(again.ok).toBe(false);
    // The new definition is gone and the one the machine already carried is back, byte for byte.
    expect(readFileSync(first.unitPath, 'utf8')).toBe(before);
    // Only the earlier unit's copy is kept; the failed install removed the one it added.
    expect(runtimeFolders(home)).toHaveLength(1);
  });

  test('a stop the service manager refuses is reported as a refusal, and the unit stays', () => {
    const { home } = scratch();
    const good = darwinServiceManager({ runner: () => ({ status: 0, stdout: '', stderr: '' }), uid: 501, accountHome: home });
    const installed = good.install(home, { execPath: '/runtime/bin/node', entry: programAt(home), roots: ['/repo'] });
    expect(installed.ok).toBe(true);
    if (!installed.ok) return;
    const before = readFileSync(installed.unitPath, 'utf8');
    const refuses = darwinServiceManager({
      runner: () => ({ status: 3, stdout: '', stderr: 'Boot-out failed: 3: No such process' }),
      uid: 501,
      accountHome: home,
    });
    const removed = refuses.uninstall(home);
    expect(removed.ok).toBe(false);
    if (removed.ok) return;
    expect(removed.why).toBe('the system\'s service manager did not confirm the daemon stopped');
    expect(removed.why).not.toContain('launchctl');
    expect(removed.why).not.toContain('launchd');
    // The unit is the recovery state: it is untouched so the owner can retry the uninstall.
    expect(readFileSync(installed.unitPath, 'utf8')).toBe(before);
  });

  test('an absent unit is not a failed stop: the uninstall reports nothing to remove', () => {
    const { home } = scratch();
    const manager = darwinServiceManager({
      runner: () => ({ status: 3, stdout: '', stderr: '' }),
      uid: 501,
      accountHome: home,
    });
    expect(manager.uninstall(home)).toMatchObject({ ok: true, removed: false });
  });
});

type FakeService = ServiceManager & { calls: string[]; programs: ServiceProgram[] };

function fakeService(overrides: Partial<ServiceManager> = {}): FakeService {
  const calls: string[] = [];
  const programs: ServiceProgram[] = [];
  const base: FakeService = {
    kind: 'system-service-manager',
    calls,
    programs,
    unitPath: (home) => join(home, 'unit.plist'),
    plan: (home, program) => {
      programs.push(program);
      return { unitPath: join(home, 'unit.plist'), program: [program.execPath, program.entry, 'daemon', 'run'] };
    },
    // This fake's record describes the test process, so a scene that replays the unit's start
    // is admitted by the same three checks the live daemon passes.
    job: () => thisProcessJobRecord(),
    unit: (home) => thisProcessUnitRecord(join(home, 'unit.plist')),
    install: (home, program) => {
      calls.push('install');
      programs.push(program);
      return { ok: true, unitPath: join(home, 'unit.plist') };
    },
    uninstall: (home) => {
      calls.push('uninstall');
      return { ok: true, unitPath: join(home, 'unit.plist'), removed: true };
    },
    restart: (home) => {
      calls.push('restart');
      return { ok: false, reason: 'refused', why: 'a restart is not part of this scene', detail: null };
    },
  };
  return { ...base, ...overrides, calls, programs };
}

const snapshot: DaemonHealthSnapshot = {
  pid: 42,
  uid: 501,
  since: '2026-10-20T10:00:00.000Z',
  startedBy: 'service-manager',
  version: 'test',
  heartbeatAt: '2026-10-20T10:00:05.000Z',
  stuck: [],
  features: { broker: 'absent' },
};

/** The health reading an install scene injects: the daemon the command just installed answers its
 *  probe, so the scene never opens the machine socket and reaches the success line. */
const ANSWERING: DaemonHealth = {
  daemon: 'teamcli',
  socket: '/synthetic/daemon.sock',
  state: 'running',
  running: true,
  pid: 42,
  uid: 501,
  since: '2026-11-01T00:00:00.000Z',
  startedBy: 'system-service-manager',
  version: 'test',
  gitHead: null,
  heartbeatAt: null,
  heartbeatSeconds: null,
  features: null,
  stuck: [],
  roots: [],
  probe: { state: 'answered', at: '2026-11-01T00:00:01.000Z' },
  why: null,
};

const owner = { kind: 'owner' } as const;

function sourcesOf(home: string, overrides: Partial<DaemonCommandSources> = {}): DaemonCommandSources {
  return {
    home,
    accountHome: home,
    program: { execPath: '/runtime/bin/node', entry: '/app/dist/cli.js' },
    version: 'test',
    // An install reports success only after the daemon it started answers; this reading stands
    // for that answer unless a scene injects its own.
    health: async () => ANSWERING,
    ...overrides,
  };
}

/** The argv the installed unit itself would run, read back out of its ProgramArguments. */
function unitArguments(unitPath: string): string[] {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(readFileSync(unitPath, 'utf8'))?.[1];
  if (block === undefined) throw new Error('the unit has no ProgramArguments');
  return [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => match[1] ?? '');
}

describe('team daemon status, install, uninstall and run', () => {
  test('status prints one line and never fails', async () => {
    const { home } = scratch();
    const io = testIo(home, owner);
    expect(await runDaemon(['status'], io, sourcesOf(home))).toBe(0);
    expect(io.out).toMatch(/^team daemon: not running; socket /);
    expect(io.out.trim().split('\n').length).toBe(1);
  });

  test('install --dry-run writes nothing and names no platform facility', async () => {
    const { root, home } = scratch();
    const service = fakeService();
    const io = testIo(root, owner);
    const code = await runDaemon(['install', '--dry-run'], io, sourcesOf(home, { service }));
    expect(code).toBe(0);
    expect(service.calls).toEqual([]);
    expect(io.out).toContain('would install');
    expect(io.out).toContain("the system's service manager");
    expect(io.out).not.toContain('launchd');
  });

  test('install and uninstall go through the injected neutral manager', async () => {
    const { root, home } = scratch();
    const service = fakeService();
    const installed = testIo(root, owner);
    expect(await runDaemon(['install'], installed, sourcesOf(home, { service }))).toBe(0);
    expect(service.calls).toEqual(['install']);
    expect(installed.out).toContain('team daemon: installed');
    // A plain install starts the service-managed daemon exactly as before: no presence opt-in.
    expect(service.programs.at(-1)?.presence).toBeUndefined();

    const removed = testIo(root, owner);
    expect(await runDaemon(['uninstall'], removed, sourcesOf(home, { service }))).toBe(0);
    expect(service.calls).toEqual(['install', 'uninstall']);
    expect(removed.out).toContain('team daemon: uninstalled');
  });

  test('install --presence records the run opt-in in the unit program', async () => {
    const { root, home } = scratch();
    const service = fakeService();
    const io = testIo(root, owner);
    expect(await runDaemon(['install', '--presence'], io, sourcesOf(home, { service }))).toBe(0);
    expect(service.programs.at(-1)).toMatchObject({ roots: [root], presence: true });
    expect(io.out).toContain('team daemon: installed');
  });

  test('install --watch records the watch opt-in and leaves presence off', async () => {
    const { root, home } = scratch();
    const service = fakeService();
    const io = testIo(root, owner);
    expect(await runDaemon(['install', '--watch'], io, sourcesOf(home, { service }))).toBe(0);
    expect(service.programs.at(-1)).toMatchObject({ roots: [root], watch: true });
    expect(service.programs.at(-1)?.presence).toBeUndefined();
    expect(io.out).toContain('team daemon: installed');
  });

  test('a seat cannot install or start the machine daemon', async () => {
    const { root, home } = scratch();
    const seat = { kind: 'seat', name: 'worker-1', pane: 'w1:p2', session: 'acme' } as const;
    const install = testIo(root, seat);
    expect(await runDaemon(['install'], install, sourcesOf(home, { service: fakeService() }))).toBe(1);
    expect(install.err).toContain('only the owner, a general grant naming daemon, or a lead in development mode installs, restarts or removes the machine daemon');

    const started: string[] = [];
    const run = testIo(root, seat);
    expect(
      await runDaemon(['run'], run, sourcesOf(home, {
        start: async () => {
          started.push('start');
          return { kind: 'serving', daemon: { socketPath: '/tmp/x', roots: [], routes: [], health: () => snapshot, close: async () => {} } };
        },
      })),
    ).toBe(1);
    expect(started).toEqual([]);
    expect(run.err).toContain('only the owner or the system\'s service manager');
  });

  test('run only accepts the three startedBy sources', async () => {
    const { root, home } = scratch();
    const started: string[] = [];
    const io = testIo(root, owner);
    const code = await runDaemon(['run', '--started-by', 'elsewhere'], io, sourcesOf(home, {
      start: async () => {
        started.push('start');
        return { kind: 'already-running', pid: 42 };
      },
    }));
    expect(code).toBe(2);
    expect(io.err).toContain('--started-by takes service-manager, manual or team-up');
    expect(started).toEqual([]);
  });

  test('run hosts presence only when --presence is given; --presence belongs to run', async () => {
    const { root, home } = scratch();
    const seen: Array<Parameters<typeof startMachineDaemon>[0]> = [];
    const start = async (input: Parameters<typeof startMachineDaemon>[0]) => {
      seen.push(input);
      return { kind: 'already-running' as const, pid: 42 };
    };
    expect(await runDaemon(['run'], testIo(root, owner), sourcesOf(home, { start }))).toBe(0);
    expect(await runDaemon(['run', '--presence'], testIo(root, owner), sourcesOf(home, { start }))).toBe(0);
    expect(seen.map((input) => input.presenceHosting)).toEqual([undefined, true]);

    // A start without the flag carries no endpoint reader at all.
    expect(seen[0]?.presenceCodexEndpoint).toBeUndefined();
    const binding = mintPresenceBinding();
    const dir = join(root, '.agents');
    const url = `unix://${join(realpathSync(tmpdir()), 'launch')}/${binding}.sock`;
    const located = (current: string): string => `${JSON.stringify({
      format: 1,
      sessions: {
        acme: {
          seats: {
            clerk: {
              id: 'seat_0123456789ab',
              presence_binding: current,
              codex_endpoint: { url, binding, pid: 4242, started_at: '2026-10-20T05:00:00.000Z' },
            },
          },
          worktrees: {},
        },
      },
    })}\n`;
    const route: HostedRoute = { root, team: 'acme', session: 'acme', seats: ['clerk', 'op-1'] };
    writeFileSync(join(dir, STATE_FILE), located(binding));
    const endpoint = seen[1]?.presenceCodexEndpoint;
    expect(endpoint?.(route, dir, 'clerk')).toBe(url);
    // A seat with no state record has no recorded endpoint; nothing is guessed for it.
    expect(endpoint?.(route, dir, 'op-1')).toBeNull();
    // The same record under a different current binding belongs to an earlier incarnation.
    writeFileSync(join(dir, STATE_FILE), located(mintPresenceBinding()));
    expect(endpoint?.(route, dir, 'clerk')).toBeNull();

    const refused = testIo(root, owner);
    expect(await runDaemon(['status', '--presence'], refused, sourcesOf(home))).toBe(2);
    expect(refused.err).toContain('--presence belongs to run or install');
  });

  test('run records the packaged commit beside the version, so an install identity is tellable', async () => {
    const { root, home } = scratch();
    const seen: Array<Parameters<typeof startMachineDaemon>[0]> = [];
    const start = async (input: Parameters<typeof startMachineDaemon>[0]) => {
      seen.push(input);
      return { kind: 'already-running' as const, pid: 42 };
    };
    const sha = 'a'.repeat(40);
    expect(await runDaemon(['run'], testIo(root, owner), sourcesOf(home, {
      start,
      version: '0.5.5',
      gitHead: sha,
    }))).toBe(0);
    expect(seen[0]?.version).toBe('0.5.5');
    expect(seen[0]?.gitHead).toBe(sha);
    // A source checkout has no packaged commit; the record says so rather than inventing one.
    expect(await runDaemon(['run'], testIo(root, owner), sourcesOf(home, { start, gitHead: null }))).toBe(0);
    expect(seen[1]?.gitHead).toBeNull();
  });

  test('run hands the reaper it read at its start to the daemon, and none when it has none', async () => {
    const { root, home } = scratch();
    const seen: Array<Parameters<typeof startMachineDaemon>[0]> = [];
    const start = async (input: Parameters<typeof startMachineDaemon>[0]) => {
      seen.push(input);
      return { kind: 'already-running' as const, pid: 42 };
    };
    expect(await runDaemon(['run'], testIo(root, owner), sourcesOf(home, { start, reaper: { pid: 1116, start: 812 } }))).toBe(0);
    expect(await runDaemon(['run'], testIo(root, owner), sourcesOf(home, { start, reaper: null }))).toBe(0);
    // A manual start under no service manager reads none of its own.
    expect(await runDaemon(['run'], testIo(root, owner), sourcesOf(home, { start }))).toBe(0);
    expect(seen.map((input) => input.reaper)).toEqual([{ pid: 1116, start: 812 }, undefined, undefined]);
    // The folder this process answers for its temporary files rides with it, for `team doctor`.
    expect(seen.map((input) => input.tempDir)).toEqual([tmpdir(), tmpdir(), tmpdir()]);
  });

  test('run hosts a watch only when --watch is given; --watch belongs to run or install', async () => {
    const { root, home } = scratch();
    const seen: Array<Parameters<typeof startMachineDaemon>[0]> = [];
    const start = async (input: Parameters<typeof startMachineDaemon>[0]) => {
      seen.push(input);
      return { kind: 'already-running' as const, pid: 42 };
    };
    expect(await runDaemon(['run'], testIo(root, owner), sourcesOf(home, { start }))).toBe(0);
    expect(await runDaemon(['run', '--presence'], testIo(root, owner), sourcesOf(home, { start }))).toBe(0);
    expect(await runDaemon(['run', '--watch'], testIo(root, owner), sourcesOf(home, { start }))).toBe(0);
    // Presence and watch are independent opt-ins: neither flag implies the other.
    expect(seen.map((input) => input.watchHosting)).toEqual([undefined, undefined, true]);
    expect(seen.map((input) => input.presenceHosting)).toEqual([undefined, true, undefined]);

    const refused = testIo(root, owner);
    expect(await runDaemon(['status', '--watch'], refused, sourcesOf(home))).toBe(2);
    expect(refused.err).toContain('--watch belongs to run or install');
  });

  test('the service-manager start admits the watch opt-in; a manual no-terminal start does not', async () => {
    const { root, home } = scratch();
    const seen: Array<Parameters<typeof startMachineDaemon>[0]> = [];
    const start = async (input: Parameters<typeof startMachineDaemon>[0]) => {
      seen.push(input);
      return { kind: 'already-running' as const, pid: 42 };
    };
    // The unit is the one admitted no-terminal start, and it carries --watch only when it was
    // installed with it; the run side accepts the same pair.
    const unitCaller = testIo(root, { kind: 'owner-no-tty' });
    expect(await runDaemon(['run', '--watch', '--started-by', 'service-manager'], unitCaller, sourcesOf(home, { start, service: fakeService() }))).toBe(0);
    expect(seen[0]?.watchHosting).toBe(true);
    expect(seen[0]?.startedBy).toBe('service-manager');

    const manual = testIo(root, { kind: 'owner-no-tty' });
    expect(await runDaemon(['run', '--watch'], manual, sourcesOf(home, { start }))).toBe(1);
    expect(manual.err).toContain('only the owner or the system\'s service manager runs the machine daemon');
    expect(seen.length).toBe(1);
  });

  test('the service-manager start admits the presence opt-in; a manual no-terminal start does not', async () => {
    const { root, home } = scratch();
    const seen: Array<Parameters<typeof startMachineDaemon>[0]> = [];
    const start = async (input: Parameters<typeof startMachineDaemon>[0]) => {
      seen.push(input);
      return { kind: 'already-running' as const, pid: 42 };
    };
    // The unit is the one admitted no-terminal start, and it carries --presence only when it was
    // installed with it; the run side accepts the same pair.
    const unitCaller = testIo(root, { kind: 'owner-no-tty' });
    expect(await runDaemon(['run', '--presence', '--started-by', 'service-manager'], unitCaller, sourcesOf(home, { start, service: fakeService() }))).toBe(0);
    expect(seen[0]?.presenceHosting).toBe(true);
    expect(seen[0]?.startedBy).toBe('service-manager');

    const manual = testIo(root, { kind: 'owner-no-tty' });
    expect(await runDaemon(['run', '--presence'], manual, sourcesOf(home, { start }))).toBe(1);
    expect(manual.err).toContain('only the owner or the system\'s service manager runs the machine daemon');
    expect(seen.length).toBe(1);
  });

  test('run --presence hosts the real spool-to-health presence pipeline for its route', async () => {
    const { root, home } = scratch();
    const dir = join(root, '.agents');
    const binding = mintPresenceBinding();
    const seatId = 'seat_0123456789ab';
    writeFileSync(join(dir, STATE_FILE), `${JSON.stringify({
      format: 1,
      sessions: {
        acme: {
          seats: { clerk: { id: seatId, stage: 'ready', presence_binding: binding } },
          worktrees: {},
        },
      },
    })}\n`);
    const io = testIo(root, owner);
    let release: (() => void) | undefined;
    const run = runDaemon(['run', '--presence', '--root', root], io, {
      ...sourcesOf(home),
      stop: (end) => {
        release = end;
        return () => {};
      },
    });
    try {
      await waitFor(async () => (await daemonHealth(home)).state === 'running', 8_000);
      const staged = stagePresenceRecord(dir, {
        session: 'acme',
        seat: 'clerk',
        binding,
        source: 'runtime-hook',
        event: 'turn-end',
        ts: new Date().toISOString(),
      });
      expect(staged.kind).toBe('staged');
      // The default ingester, activity reconciler and publisher are what the flag switched on:
      // this record travels the real spool and the health socket names the serving hook seat.
      const seat = await waitForValue(async () => {
        const reading = await daemonHealth(home);
        const presence = reading.roots?.[0]?.presence;
        const seats = presence !== undefined && 'seats' in presence ? presence.seats : undefined;
        return presence?.state === 'serving'
          ? seats?.find((one) => one.seat === 'clerk') ?? null
          : null;
      }, 8_000);
      expect(seat).toMatchObject({
        seat: 'clerk', state: 'serving', healthy: true, source: 'hook', binding,
        appliedEventId: null, why: null,
      });
      release?.();
      expect(await run).toBe(0);
    } finally {
      release?.();
      await run.catch(() => {});
    }
    expect(io.out).toContain('team daemon: stopped');
  }, 20_000);

  test('the hosted send server gets the route presence folder and the fresh per-seat proof only with --presence', async () => {
    const { root, home } = scratch();
    const dir = join(root, '.agents');
    const binding = mintPresenceBinding();
    writeFileSync(join(dir, STATE_FILE), `${JSON.stringify({
      format: 1,
      sessions: {
        acme: {
          seats: { clerk: { id: 'seat_0123456789ab', stage: 'ready', presence_binding: binding } },
          worktrees: {},
        },
      },
    })}\n`);
    const sends: Array<Parameters<typeof startSendDaemon>[0]> = [];
    const sendStart = async (input: Parameters<typeof startSendDaemon>[0]) => {
      sends.push(input);
      return { kind: 'already-running' as const, socketPath: join(home, 'no-send.sock'), pid: null };
    };
    const off = await startMachineDaemon({ home, roots: [root], startedBy: 'manual', version: 'test', sendStart });
    expect(off.kind).toBe('serving');
    if (off.kind !== 'serving') return;
    await off.daemon.close();
    // Off by absence: a start without presence hosting passes neither field, so the send server
    // keeps its pre-opt-in input.
    expect(sends[0]?.presenceStateDir).toBeUndefined();
    expect(sends[0]?.presenceChannelHealthy).toBeUndefined();

    const on = await startMachineDaemon({
      home, roots: [root], startedBy: 'manual', version: 'test', sendStart,
      presenceHosting: true, presenceEveryMs: 10,
    });
    expect(on.kind).toBe('serving');
    if (on.kind !== 'serving') return;
    try {
      // The team file's own folder, never a home-derived guess; the answer is the same per-seat
      // verdict the hosted watch's dispatcher reads, taken at the caller's own instant.
      expect(sends[1]?.presenceStateDir).toBe(dir);
      const healthy = sends[1]?.presenceChannelHealthy;
      expect(healthy).toBeDefined();
      expect(healthy?.('clerk')).toBe(false);
      const staged = stagePresenceRecord(dir, {
        session: 'acme',
        seat: 'clerk',
        binding,
        source: 'runtime-hook',
        event: 'turn-end',
        ts: new Date().toISOString(),
      });
      expect(staged.kind).toBe('staged');
      await waitFor(() => healthy?.('clerk') === true, 8_000);
      expect(healthy?.('clerk')).toBe(true);
      // A seat outside the route never inherits the route's answer.
      expect(healthy?.('op-1')).toBe(false);
    } finally {
      await on.daemon.close();
    }
  }, 20_000);

  test('the hosted watch gets a broker reading only from a daemon that hosts the broker', async () => {
    const { root, home } = scratch();
    const asked: string[] = [];
    const source: BrokerWorkSource = async () => null;
    const extras: HostedWatchExtras[] = [];
    const hostedWatch = (_route: HostedRoute, _log: (text: string) => void, extra: HostedWatchExtras) => {
      extras.push(extra);
      return { run: async () => 0 };
    };
    const brokerWork = (route: HostedRoute): BrokerWorkSource => {
      asked.push(route.root);
      return source;
    };
    const start = (features?: { broker: 'on' | 'off' | 'absent' }) => startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: 'test',
      watchHosting: true,
      hostedWatch,
      brokerWork,
      ...(features === undefined ? {} : { features }),
    });

    // Default and explicitly off: the builder is never asked, and the watch is built without a
    // reading, so a tracker team keeps its explicit unknown and no socket is opened.
    for (const features of [undefined, { broker: 'off' as const }]) {
      const started = await start(features);
      expect(started.kind).toBe('serving');
      if (started.kind !== 'serving') return;
      await started.daemon.close();
    }
    expect(asked).toEqual([]);
    expect(extras).toEqual([{}, {}]);

    // Hosted: the builder is asked once for the route, and the watch receives exactly its reader.
    const on = await start({ broker: 'on' });
    expect(on.kind).toBe('serving');
    if (on.kind !== 'serving') return;
    try {
      expect(asked).toEqual([root]);
      expect(extras[2]?.brokerWork).toBe(source);
    } finally {
      await on.daemon.close();
    }
  }, 20_000);

  test('run starts one daemon, prints its line, and stops cleanly', async () => {
    const { root, home } = scratch();
    const io = testIo(root, owner);
    let closed = false;
    const code = await runDaemon(['run'], io, sourcesOf(home, {
      start: async () => ({
        kind: 'serving',
        daemon: {
          socketPath: join(home, 'daemon.sock'),
          roots: [{ root, team: 'acme', send: 'serving', bus: 'serving', why: null }],
          routes: [],
          health: () => snapshot,
          close: async () => {
            closed = true;
          },
        },
      }),
      stop: (end) => {
        setTimeout(end, 0);
        return () => {};
      },
    }));
    expect(code).toBe(0);
    expect(closed).toBe(true);
    expect(io.out).toContain('team daemon: running');
    expect(io.out).toContain('send 1, bus 1');
    expect(io.out).toContain('team daemon: stopped');
  });

  test('run names an endpoint that failed to start', async () => {
    const { root, home } = scratch();
    const io = testIo(root, owner);
    const code = await runDaemon(['run'], io, sourcesOf(home, {
      start: async () => ({
        kind: 'serving',
        daemon: {
          socketPath: join(home, 'daemon.sock'),
          roots: [
            {
              root,
              team: 'acme',
              send: 'serving',
              bus: 'failed',
              why: 'another bus server holds the project socket',
            },
          ],
          routes: [],
          health: () => snapshot,
          close: async () => {},
        },
      }),
      stop: (end) => {
        setTimeout(end, 0);
        return () => {};
      },
    }));
    expect(code).toBe(0);
    expect(io.out).toContain('roots 1 (send 1, bus 0)');
    expect(io.out).toContain(`1 endpoint failed (bus for ${root}: another bus server holds the project socket)`);
  });

  test('run names each failed endpoint with its own reason, never the other row\'s', async () => {
    const { root, home } = scratch();
    const io = testIo(root, owner);
    const code = await runDaemon(['run'], io, sourcesOf(home, {
      start: async () => ({
        kind: 'serving',
        daemon: {
          socketPath: join(home, 'daemon.sock'),
          roots: [
            {
              root,
              team: 'acme',
              send: 'failed',
              bus: 'failed',
              why: 'the checkout could not be read',
              sendWhy: 'the send socket could not be bound',
              busWhy: 'another bus server is starting',
            },
          ],
          routes: [],
          health: () => snapshot,
          close: async () => {},
        },
      }),
      stop: (end) => {
        setTimeout(end, 0);
        return () => {};
      },
    }));
    expect(code).toBe(0);
    expect(io.out).toContain(
      `2 endpoints failed (send for ${root}: the send socket could not be bound, bus for ${root}: another bus server is starting)`,
    );
    // The row-level reason is a fallback for records written before the split, never an
    // endpoint's reading while its own reason is recorded.
    expect(io.out).not.toContain('the checkout could not be read');
  });

  test('run reports an existing daemon and a held lock without starting a second one', async () => {
    const { root, home } = scratch();
    const existing = testIo(root, owner);
    expect(
      await runDaemon(['run'], existing, sourcesOf(home, {
        start: async () => ({ kind: 'already-running', pid: 42 }),
      })),
    ).toBe(0);
    expect(existing.out).toContain('already running (pid 42)');

    const locked = testIo(root, owner);
    expect(
      await runDaemon(['run'], locked, sourcesOf(home, {
        start: async () => ({ kind: 'locked', pid: 43 }),
      })),
    ).toBe(1);
    expect(locked.err).toContain('another start holds the machine lock (pid 43)');
  });

  test('the installed unit’s own argv starts the one daemon hosting send and bus', async () => {
    const { root, home } = scratch();
    const manager = darwinServiceManager({ runner: () => ({ status: 0, stdout: '', stderr: '' }), uid: 501, accountHome: home });
    const unit = manager.install(home, { execPath: '/runtime/bin/node', entry: programAt(home), roots: [root] });
    expect(unit.ok).toBe(true);
    if (!unit.ok) return;
    const argv = unitArguments(unit.unitPath);
    expect(argv).not.toContain('--root');
    expect(argv).not.toContain(root);
    expect(argv).toContain('--started-by');
    expect(noteTeam(home, root, { project: 'acme', entity: null, session: 'acme', lobby: null }, 'running', 'owner')).toBeNull();

    // The login start, end to end: the unit's own argv through the command surface and the real
    // machine daemon. A synthetic manager keeps this process's own record, so the replay of the
    // unit's words is admitted; one process binds the machine socket and hosts this root's
    // existing send and bus in it, with the broker not hosted.
    let release: (() => void) | undefined;
    const io = testIo(root, { kind: 'owner-no-tty' });
    const running = runDaemon(argv.slice(3), io, sourcesOf(home, {
      service: fakeService(),
      stop: (end) => {
        release = end;
        return () => {};
      },
    }));
    await waitFor(() => io.out.includes('team daemon: running'));
    expect(io.out).toContain('roots 1 (send 1, bus 1)');
    expect(io.out).toContain(`${root} from the registry`);
    expect(io.out).toContain('broker not hosted');
    expect(existsSync(daemonSocketPath(home))).toBe(true);
    expect(existsSync(sendSocketPath('acme', root, home))).toBe(true);
    expect(existsSync(join(root, '.agents', 'bus.sock'))).toBe(true);
    const health = await daemonHealth(home);
    expect(health.state).toBe('running');
    expect(health.startedBy).toBe('service-manager');
    expect(health.roots).toHaveLength(1);
    expect(health.roots[0]).toMatchObject({ root, team: 'acme', send: 'serving', bus: 'serving', why: null, source: 'registry' });
    expect(health.roots[0]?.firstPass).toBeDefined();
    // The row carries the chores report beside the hosting facts; its mode is the release default.
    expect(health.roots[0]?.chores?.mode).toBe('per-root');

    release?.();
    expect(await running).toBe(0);
    expect(io.out).toContain('team daemon: stopped');
    expect(existsSync(daemonSocketPath(home))).toBe(false);
  });
});

test('forget retires the daemon watch and endpoints without waiting for a heartbeat', async () => {
  const { home, root } = scratch();
  const other = scratch().root;
  writeFileSync(join(other, '.agents/team.yaml'), TEAM.replace('project: acme', 'project: other').replace('session: acme', 'session: other'));
  expect(noteTeam(home, other, { project: 'other', entity: null, session: 'other', lobby: null }, 'stopped', 'fixture')).toBeNull();
  const stopped: string[] = [];
  expect(noteTeam(home, root, { project: 'acme', entity: null, session: 'acme', lobby: null }, 'stopped', 'fixture')).toBeNull();
  const started = await startMachineDaemon({
    home, roots: [root, other], rootsFromRegistry: true, version: 'test', restoreSweep: false,
    heartbeatMs: 60_000, watchHosting: true,
    hostedWatch: (route) => ({ run: async (loop) => {
      await new Promise<void>((done) => loop.signal.addEventListener('abort', () => done(), { once: true }));
      stopped.push(route.root);
      return 0;
    } }),
  });
  expect(started.kind).toBe('serving');
  if (started.kind !== 'serving') return;
  try {
    expect(existsSync(sendSocketPath('acme', root, home))).toBe(true);
    expect(await busListening(root)).toBe(true);
    // A caller can request a rescan, but a notice alone never retires a registered route.
    expect((await notifyDaemonRootRemoved(home, root)).kind).toBe('refused');
    expect(started.daemon.roots).toHaveLength(2);
    const io = testIo(root, { kind: 'owner' });
    expect(await runForget([teamIdOf(root)], io, { home })).toBe(0);
    expect(started.daemon.roots.map((row) => row.root)).toEqual([other]);
    expect(started.daemon.routes.map((route) => route.root)).toEqual([other]);
    expect(stopped).toEqual([root]);
    expect(existsSync(sendSocketPath('acme', root, home))).toBe(false);
    expect(await busListening(root)).toBe(false);
    expect(existsSync(sendSocketPath('other', other, home))).toBe(true);
    expect(await busListening(other)).toBe(true);
  } finally { await started.daemon.close(); }
});

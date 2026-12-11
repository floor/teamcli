// Daemon takeover of a stale bus socket held by an older build (e.g. a detached `team bus`
// surviving a daemon refresh). Synthetic fixtures only: fake Unix socket listener, injected
// process-comm and signal hooks, no real process-argument reads or service-manager calls.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { busMarkerPath, busSocket, readBusMarker, startBus, type BusMarker } from '../src/bus/server.ts';
import type { TeamFile } from '../src/file/types.ts';

const NOW = new Date('2026-12-11T17:45:00.000Z');
const CURRENT_BUILD = 'build-0.5.26-current';
const cleanupDirs: string[] = [];
const cleanupServers: Server[] = [];

afterEach(async () => {
  while (cleanupServers.length > 0) {
    const srv = cleanupServers.pop()!;
    await new Promise<void>((done) => srv.close(() => done()));
  }
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(): { root: string; home: string; team: TeamFile } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stale-bus-')));
  cleanupDirs.push(dir);
  const home = join(dir, 'home');
  const root = join(dir, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, '.agents'), { recursive: true });
  const team = {
    project: 'acme-team',
    entity: 'acme',
    session: 'acme-team',
    lobby: null,
    inProject: null,
    seats: [{ name: 'lead', cli: 'claude-code', cwd: '.', role: 'lead', capabilities: ['leads'] }],
  } as unknown as TeamFile;
  return { root, home, team };
}

async function listenFakeBus(root: string, marker: BusMarker | null): Promise<{ server: Server; closeNow: () => void }> {
  const sock = busSocket(root);
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sock, () => resolve());
  });
  cleanupServers.push(server);
  if (marker !== null) {
    writeFileSync(busMarkerPath(root), `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  }
  const closeNow = () => {
    server.close();
    try { unlinkSync(sock); } catch { /* already gone */ }
  };
  return { server, closeNow };
}

describe('daemon stale bus socket takeover', () => {
  test('daemon takes over a bus socket held by an older build (no build field, like 0.5.24) and writes its own build marker', async () => {
    const { root, home, team } = makeRoot();
    const { closeNow } = await listenFakeBus(root, { pid: 99991, started: '2026-12-06T20:59:00.000Z' });
    const signalled: Array<{ pid: number; signal: string }> = [];

    const started = await startBus({
      root,
      team,
      stateDir: join(root, '.agents'),
      home,
      now: () => NOW,
      stderr: () => {},
      owner: 'daemon',
      build: CURRENT_BUILD,
      takeOverStaleHolder: true,
      holderComm: (pid) => (pid === 99991 ? 'bun' : null),
      signalHolder: (pid, signal) => {
        signalled.push({ pid, signal });
        if (pid === 99991 && signal === 'SIGTERM') closeNow();
      },
    });

    expect(started.kind).toBe('serving');
    expect(signalled).toEqual([{ pid: 99991, signal: 'SIGTERM' }]);
    const marker = readBusMarker(root);
    expect(marker?.pid).toBe(process.pid);
    expect(marker?.build).toBe(CURRENT_BUILD);
    expect(marker?.owner).toBe('daemon');
    if (started.kind === 'serving') await started.handle.close();
  });

  test('daemon NEVER kills a live holder of the current build', async () => {
    const { root, home, team } = makeRoot();
    await listenFakeBus(root, { pid: 99992, started: NOW.toISOString(), build: CURRENT_BUILD, owner: 'daemon' });
    const signalled: number[] = [];

    const started = await startBus({
      root,
      team,
      stateDir: join(root, '.agents'),
      home,
      now: () => NOW,
      stderr: () => {},
      owner: 'daemon',
      build: CURRENT_BUILD,
      takeOverStaleHolder: true,
      holderComm: () => 'bun',
      signalHolder: (pid) => { signalled.push(pid); },
    });

    expect(started.kind).toBe('busy');
    expect(signalled).toEqual([]);
  });

  test('daemon NEVER kills an unrelated process comm or a socket with no bus.pid', async () => {
    const { root: rootA, home: homeA, team: teamA } = makeRoot();
    await listenFakeBus(rootA, { pid: 99993, started: '2026-12-06T20:59:00.000Z' });
    const signalledA: number[] = [];
    const resA = await startBus({
      root: rootA,
      team: teamA,
      stateDir: join(rootA, '.agents'),
      home: homeA,
      now: () => NOW,
      stderr: () => {},
      owner: 'daemon',
      build: CURRENT_BUILD,
      takeOverStaleHolder: true,
      holderComm: () => 'vim',
      signalHolder: (pid) => { signalledA.push(pid); },
    });
    expect(resA.kind).toBe('busy');
    expect(signalledA).toEqual([]);

    const { root: rootB, home: homeB, team: teamB } = makeRoot();
    await listenFakeBus(rootB, null);
    const signalledB: number[] = [];
    const resB = await startBus({
      root: rootB,
      team: teamB,
      stateDir: join(rootB, '.agents'),
      home: homeB,
      now: () => NOW,
      stderr: () => {},
      owner: 'daemon',
      build: CURRENT_BUILD,
      takeOverStaleHolder: true,
      holderComm: () => 'bun',
      signalHolder: (pid) => { signalledB.push(pid); },
    });
    expect(resB.kind).toBe('busy');
    expect(signalledB).toEqual([]);
  });

  test('standalone team bus NEVER takes over an existing holder, even an older build', async () => {
    const { root, home, team } = makeRoot();
    await listenFakeBus(root, { pid: 99994, started: '2026-12-06T20:59:00.000Z' });
    const signalled: number[] = [];

    const started = await startBus({
      root,
      team,
      stateDir: join(root, '.agents'),
      home,
      now: () => NOW,
      stderr: () => {},
      owner: 'standalone',
      build: CURRENT_BUILD,
      holderComm: () => 'bun',
      signalHolder: (pid) => { signalled.push(pid); },
    });

    expect(started.kind).toBe('busy');
    expect(signalled).toEqual([]);
  });
});

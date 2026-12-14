import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnWakeChild } from '../src/daemon/wake/spawn.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { requestDaemon, startSendDaemon, type SendDaemonHandle } from '../src/send/daemon.ts';
import { wakeMarkAt, wakePath } from '../src/send/wake-marker.ts';
import { quietNative, world, type World } from './send-native-fixtures.ts';

let scene: World | undefined;
let daemon: SendDaemonHandle | undefined;
const childPids: number[] = [];
// Builder-1's synthetic reproduction uses two 3 s reads and a 9.2 s prompt. Observe it for
// 20 s (the legal calls plus the walk's settles and process startup), with 50 ms file polling.
// The runner gets 25 s so the observation can fail and still clean up its synthetic child.
const OBSERVE_MS = 20_000;
const OBSERVE_POLL_MS = 50;
const TEST_MS = 25_000;
afterEach(async () => {
  for (const pid of childPids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already left */ }
  }
  await daemon?.close();
  scene?.cleanup();
  childPids.length = 0;
  daemon = undefined;
  scene = undefined;
});

test('a handed agy wake survives legal host calls and reaches the synthetic seat within 20 s', async () => {
  scene = world(['typed'], [
    { name: 'receiver', role: 'builder', cli: 'antigravity', launch: 'agy' },
    { name: 'peer', role: 'builder', cli: 'antigravity', launch: 'agy' },
  ]);
  const loaded = loadTeamFile(scene.root, { home: scene.home });
  if (!loaded.ok) throw new Error('synthetic team did not load');
  const started = await startSendDaemon({
    root: scene.root, dir: scene.dir, team: loaded.team,
    socketPath: join(scene.sockets, 'send.sock'),
    host: {
      home: scene.home, now: () => new Date(),
      agents: () => [{ name: 'receiver', pane: 'fixture-receiver' }, { name: 'peer', pane: 'fixture-peer' }],
      processInfo: () => ({ shell: 111, foreground: [222] }),
      socketsDir: scene.sockets, deliver: async () => ({ ok: false, reason: 'synthetic unused route' }),
      native: quietNative(),
    },
    wake: (request) => {
      const pid = spawnWakeChild({ request: { version: 1, ...request }, entry: join(import.meta.dir, 'fixtures', 'agy-wake-delay-child.ts') });
      if (pid !== null) childPids.push(pid);
    },
  });
  if (started.kind !== 'serving') throw new Error(started.kind);
  daemon = started.handle;
  const began = Date.now();
  const result = await requestDaemon(daemon.socketPath, {
    v: 1, op: 'send', id: 'synthetic-agy-wake', from: 'lead', to: 'receiver',
    body: 'Work-Kind: merge\nSynthetic merge line', typedWake: { trigger: 'Synthetic merge line' },
  });
  if (result === null || !('outcome' in result) || result.outcome !== 'handed') throw new Error('wake was not handed');
  expect(result.outcome).toBe('handed');
  expect(childPids).toHaveLength(1);
  // Wait until the first child is inside its long prompt, then prove another seat's wake
  // completes while that prompt is still running. Neither the daemon nor other seats wait.
  while (!existsSync(`${result.drop_path}.synthetic-stage`) && Date.now() - began < OBSERVE_MS) {
    await new Promise((resolve) => setTimeout(resolve, OBSERVE_POLL_MS));
  }
  expect(existsSync(`${result.drop_path}.synthetic-stage`)).toBe(true);
  expect(existsSync(`${result.drop_path}.synthetic-received`)).toBe(false);
  const peer = await requestDaemon(daemon.socketPath, {
    v: 1, op: 'send', id: 'synthetic-peer-wake', from: 'lead', to: 'peer',
    body: 'Synthetic peer wake', typedWake: { trigger: 'Synthetic peer wake' },
  });
  if (peer === null || !('outcome' in peer) || peer.outcome !== 'handed') throw new Error('peer wake was not handed');
  const peerOutcome = `${peer.drop_path}.synthetic-outcome`;
  while (!existsSync(peerOutcome) && Date.now() - began < OBSERVE_MS) {
    await new Promise((resolve) => setTimeout(resolve, OBSERVE_POLL_MS));
  }
  expect(JSON.parse(readFileSync(peerOutcome, 'utf8')).outcome).toBe('delivered');
  expect(existsSync(`${result.drop_path}.synthetic-received`)).toBe(false);
  expect(childPids).toHaveLength(2);
  const outcome = `${result.drop_path}.synthetic-outcome`;
  while (!existsSync(outcome) && Date.now() - began < OBSERVE_MS) {
    await new Promise((resolve) => setTimeout(resolve, OBSERVE_POLL_MS));
  }
  expect(readFileSync(`${result.drop_path}.synthetic-stage`, 'utf8')).toBe('prompt-started');
  expect(existsSync(`${result.drop_path}.synthetic-received`)).toBe(true);
  expect(existsSync(outcome)).toBe(true);
  expect(JSON.parse(readFileSync(outcome, 'utf8')).outcome).toBe('delivered');
  expect(wakeMarkAt(wakePath(dirname(result.drop_path), result.id))?.state).toBe('sent');
  expect(Date.now() - began).toBeLessThan(OBSERVE_MS);
}, TEST_MS);

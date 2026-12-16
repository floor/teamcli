import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { serveChoresChild, type ServeChoresChildInput } from '../src/daemon/chores/child.ts';
import { readChildMessage, type ChoresChildMessage, type ChoresHostMessage } from '../src/daemon/chores/protocol.ts';
import type { ChoresChild, ChoresChildEvent } from '../src/daemon/chores/spawn.ts';
import { createChoresFleet, type ChoresPresenceAnswer } from '../src/daemon/chores/supervisor.ts';
import { routeOf } from '../src/daemon/routes.ts';
import type { TeamFile } from '../src/file/types.ts';

const AT = '2026-12-16T00:00:00.000Z';
const NOW = Date.parse(AT);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const gate = () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
};
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(read: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !read(); i++) await pause(5);
  expect(read()).toBe(true);
}
async function promptAnswer(answer: Promise<ChoresPresenceAnswer> | null) {
  expect(answer).not.toBeNull();
  return Promise.race([answer!, pause(200).then(() => ({ kind: 'still-waiting' }))]);
}

function childScene(count: number, over: Partial<ServeChoresChildInput> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'chores-presence-reply-'));
  dirs.push(home);
  const routes = Array.from({ length: count }, (_, i) => ({ root: join(home, `root-${i}`), team: `acme-${i}`, session: `fixture-${i}` }));
  const stdin = new PassThrough();
  const lines: Record<string, unknown>[] = [];
  const listeners = new Set<(event: ChoresChildEvent) => void>();
  const sends: ChoresHostMessage[] = [];
  let finished!: () => void;
  const exited = new Promise<void>(resolve => { finished = resolve; });
  let alive = true;
  const served = serveChoresChild({
    config: { version: 1, home, routes, beatMs: 5000, sliceMs: 20, since: AT },
    stdin,
    stdout: { write(line: string) {
      const raw = JSON.parse(line) as Record<string, unknown>;
      lines.push(raw);
      const message = readChildMessage(raw);
      if (message) for (const listen of listeners) listen({ kind: 'message', message });
      return true;
    } } as NodeJS.WritableStream,
    pass: async () => [],
    presence: { async run() { return { proofs: [], notes: [] }; } },
    now: () => new Date(NOW),
    ...over,
  }).finally(() => { alive = false; finished(); });
  const child: ChoresChild = {
    pid: 4321,
    get alive() { return alive; },
    send(message) { sends.push(message); stdin.write(JSON.stringify(message) + '\n'); return true; },
    subscribe(listen) { listeners.add(listen); return () => { listeners.delete(listen); }; },
    kill() { stdin.end(); },
    exited,
  };
  const fleet = createChoresFleet({
    home, beatMs: 5000, since: AT, now: over.now ?? (() => new Date(NOW)), log: () => {},
    cpuTimeOf: () => 0,
    routes: routes.map(route => ({
      route: routeOf(route.root, route.team, route.session, []), team: {} as TeamFile,
      policy: { mode: 'shared', sliceMs: 20, missedBeats: 2, backoffCapMs: 30_000 },
    })),
    factory: () => child,
  });
  const emit = (raw: Record<string, unknown>) => {
    const message = readChildMessage(raw);
    if (message) for (const listen of listeners) listen({ kind: 'message', message });
  };
  const ready = async () => {
    fleet.tick(new Date(NOW));
    await until(() => lines.some(line => line.type === 'ready'));
    emit({ type: 'ready', pid: 4321, at: AT });
  };
  const ask = (index: number) => fleet.presence({ root: routes[index]!.root, at: new Date(NOW), readings: [] });
  const nudge = (id: string, index = 0) => child.send({ type: 'presence', id, root: routes[index]!.root, at: AT, readings: [] });
  const close = async () => { stdin.end(); await served; await fleet.stop('the fixture is done'); };
  return { routes, child, fleet, lines, sends, emit, ready, ask, nudge, close };
}

test('a capped presence nudge answers busy instead of waiting for the ten-second deadline', async () => {
  const held = gate();
  const scene = childScene(2, {
    maxConcurrent: 1,
    // The explicit proof cap is a fixture seam; production gives each hosted root its own slot.
    ...{ maxPresenceConcurrent: 1 },
    presence: { async run() { await held.wait; return { proofs: [], notes: [] }; } },
  });
  try {
    await scene.ready();
    const first = scene.ask(0);
    const second = scene.ask(1);
    expect(await promptAnswer(second)).toMatchObject({ kind: 'unavailable', why: expect.stringContaining('busy') });
    expect(scene.lines.find(line => line.type === 'presence-deferred')).toMatchObject({ reason: 'busy', root: scene.routes[1]!.root });
    held.release();
    await expect(first!).resolves.toMatchObject({ kind: 'answered' });
  } finally { held.release(); await scene.close(); }
});

test('all eleven hosted roots can obtain sliced proofs while heavy work retains its own cap', async () => {
  const held = gate();
  const started = new Set<string>();
  const scene = childScene(11, { presence: { async run(route) { started.add(route.root); await held.wait; return { proofs: [], notes: [] }; } } });
  try {
    await scene.ready();
    const answers = scene.routes.map((_, i) => scene.ask(i));
    await until(() => started.size === 11);
    held.release();
    expect((await Promise.all(answers)).every(answer => answer?.kind === 'answered')).toBe(true);
  } finally { held.release(); await scene.close(); }
});

test('a second nudge for the same in-flight root replies busy without running twice', async () => {
  const held = gate();
  let runs = 0;
  const scene = childScene(1, { presence: { async run() { runs++; await held.wait; return { proofs: [], notes: [] }; } } });
  try {
    scene.nudge('one'); scene.nudge('two');
    await until(() => scene.lines.some(line => line.type === 'presence-deferred'));
    expect(runs).toBe(1);
    expect(scene.lines.find(line => line.type === 'presence-deferred')).toMatchObject({ id: 'two', reason: 'busy' });
  } finally { held.release(); await scene.close(); }
});

test('a slow root reports its backoff deadline and resumes after it', async () => {
  let clock = NOW;
  let runs = 0;
  const scene = childScene(1, { now: () => new Date(clock), presence: { async run() { runs++; if (runs === 1) clock += 3000; return { proofs: [], notes: [] }; } } });
  try {
    scene.nudge('one');
    await until(() => scene.lines.some(line => line.type === 'presence-result'));
    await pause(5);
    scene.nudge('two');
    await until(() => scene.lines.some(line => line.type === 'presence-deferred'));
    expect(scene.lines.find(line => line.type === 'presence-deferred')).toMatchObject({ id: 'two', reason: 'backoff', retryAt: new Date(clock + 10_000).toISOString() });
    expect(runs).toBe(1);
    clock += 10_000;
    scene.nudge('three');
    await until(() => scene.lines.some(line => line.type === 'presence-result' && line.id === 'three'));
    expect(runs).toBe(2);
  } finally { await scene.close(); }
});

test('the supervisor honors a deferred answer, suppresses early retries, and retries when due', async () => {
  const held = gate();
  let clock = NOW;
  const scene = childScene(1, { now: () => new Date(clock), presence: { async run() { await held.wait; return { proofs: [], notes: [] }; } } });
  try {
    await scene.ready();
    const answer = scene.ask(0);
    const frame = scene.sends.find(message => message.type === 'presence')!;
    const deferred = { type: 'presence-deferred', id: 'id' in frame ? frame.id : '', root: scene.routes[0]!.root, reason: 'backoff', retryAt: new Date(NOW + 10_000).toISOString() };
    expect(readChildMessage({ ...deferred, retryAt: 'not-an-instant' })).toBeNull();
    expect(readChildMessage({ ...deferred, reason: 'anything' })).toBeNull();
    // An answer for another root cannot settle this root's pending question or poison its wait.
    scene.emit({ ...deferred, root: '/fixture-unserved-root' });
    scene.emit(deferred);
    expect(await promptAnswer(answer)).toMatchObject({ kind: 'unavailable', why: expect.stringContaining('backoff') });
    const sent = scene.sends.length;
    expect(await promptAnswer(scene.ask(0))).toMatchObject({ kind: 'unavailable', why: expect.stringContaining('backoff') });
    expect(scene.sends).toHaveLength(sent);
    held.release();
    await until(() => scene.lines.some(line => line.type === 'presence-result'));
    expect(scene.fleet.stateFor(scene.routes[0]!.root)?.presence).toBeNull();
    clock += 10_000;
    expect(await promptAnswer(scene.ask(0))).toMatchObject({ kind: 'answered' });
  } finally { held.release(); await scene.close(); }
});

test('only two bus publications run concurrently and every root is eventually published', async () => {
  const held = gate();
  let running = 0;
  let peak = 0;
  const published = new Set<string>();
  const scene = childScene(5, { presence: {
    async run() { return { proofs: [], notes: [] }; },
    async publish(route) { running++; peak = Math.max(peak, running); await held.wait; published.add(route.root); running--; return []; },
  } });
  try {
    await scene.ready();
    for (let i = 0; i < 5; i++) expect(await promptAnswer(scene.ask(i))).toMatchObject({ kind: 'answered' });
    await until(() => running === 2);
    expect(peak).toBe(2);
    held.release();
    await until(() => published.size === 5);
    expect(peak).toBe(2);
  } finally { held.release(); await scene.close(); }
});

test('a canonical tail arriving after the active publish captured its cursor gets one follow-up, even if a sibling finishes first', async () => {
  const first = gate();
  const sibling = gate();
  const calls = new Map<string, number>();
  const captured = new Set<string>();
  const finished = new Set<string>();
  const scene = childScene(2, { presence: {
    async run() { return { proofs: [], notes: [] }; },
    async publish(route) {
      const call = (calls.get(route.root) ?? 0) + 1;
      calls.set(route.root, call);
      // The publisher stand-in reads real synthetic canonical bytes at its current cursor
      // boundary. Anything appended after this capture needs another scheduled publication.
      const snapshot = readFileSync(join(route.root, 'canonical.jsonl'), 'utf8');
      captured.add(route.root);
      if (call === 1) await (route.root === scene.routes[0]!.root ? first.wait : sibling.wait);
      writeFileSync(join(route.root, 'published.jsonl'), snapshot);
      finished.add(route.root);
      return [];
    },
  } });
  const root = scene.routes[0]!.root;
  const other = scene.routes[1]!.root;
  for (const route of scene.routes) {
    mkdirSync(route.root, { recursive: true });
    writeFileSync(join(route.root, 'canonical.jsonl'), 'initial\n');
  }
  try {
    await scene.ready();
    expect(await promptAnswer(scene.ask(0))).toMatchObject({ kind: 'answered' });
    expect(await promptAnswer(scene.ask(1))).toMatchObject({ kind: 'answered' });
    await until(() => captured.size === 2);
    appendFileSync(join(root, 'canonical.jsonl'), 'canonical-tail\n');
    // Both proofs finish while the same root's old publication is in flight: coalesce them.
    expect(await promptAnswer(scene.ask(0))).toMatchObject({ kind: 'answered' });
    expect(await promptAnswer(scene.ask(0))).toMatchObject({ kind: 'answered' });
    sibling.release();
    await until(() => finished.has(other));
    // Let the sibling's drain run while this root is busy. It must leave the dirty root queued.
    await pause(10);
    expect(calls.get(root)).toBe(1);
    first.release();
    await until(() => existsSync(join(root, 'published.jsonl')) &&
      readFileSync(join(root, 'published.jsonl'), 'utf8') === readFileSync(join(root, 'canonical.jsonl'), 'utf8'));
    expect(calls.get(root)).toBe(2);
    expect(calls.get(other)).toBe(1);
  } finally { first.release(); sibling.release(); await scene.close(); }
});

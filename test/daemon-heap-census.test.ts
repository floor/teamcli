// Opt-in, read-only JSC heap census: output shape, top-40 type cap, active chores phase
// reporting, strict no-content / no-path privacy enforcement, and daemon status integration.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runDaemon } from '../src/commands/daemon.ts';
import { serveChoresChild } from '../src/daemon/chores/child.ts';
import {
  parseChoresFrame,
  readChildMessage,
  readHostMessage,
  type ChoresChildMessage,
  type ChoresHostMessage,
} from '../src/daemon/chores/protocol.ts';
import type { ChoresChild, ChoresChildEvent, SpawnChoresInput } from '../src/daemon/chores/spawn.ts';
import { daemonHealth } from '../src/daemon/health.ts';
import {
  HEAP_CENSUS_TOP_PHASES,
  HEAP_CENSUS_TOP_TYPES,
  collectHeapCensus,
  formatHeapCensusLines,
  readChoresActivePhases,
  readChoresPhaseGrowth,
  readDaemonHeapCensus,
  readProcessHeapCensus,
  sanitizeHeapTeamLabel,
  topChoresPhaseGrowth,
  type ChoresPhaseGrowth,
  type DaemonHeapCensus,
} from '../src/daemon/heap-census.ts';
import { startMachineDaemon } from '../src/daemon/host.ts';
import { parseDaemonRequest } from '../src/daemon/protocol.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { testIo } from './helpers.ts';

const TEAM_YAML = `format: 1
entity: acme-entity
project: team-alpha
session: alpha-dev
coordinator: seat-lead
operator: seat-lead
workspace:
  mode: shared
seats:
  - name: seat-lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

/** Wires an in-process `serveChoresChild` behind the `ChoresChild` supervisor interface. */
function inProcessChoresChild(
  input: SpawnChoresInput,
  options: { pass: Parameters<typeof serveChoresChild>[0]['pass'] },
): ChoresChild {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const listeners = new Set<(event: ChoresChildEvent) => void>();
  const queued: ChoresChildEvent[] = [];
  let alive = true;
  let buf = '';
  const emit = (event: ChoresChildEvent): void => {
    if (listeners.size === 0) {
      queued.push(event);
      return;
    }
    for (const fn of listeners) fn(event);
  };
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      if (line.trim() === '') continue;
      const raw = parseChoresFrame(line);
      const message = raw === null ? null : readChildMessage(raw);
      if (message !== null) emit({ kind: 'message', message });
    }
  });
  const exited = new Promise<void>((resolve) => {
    queueMicrotask(() => {
      void serveChoresChild({
        config: input.config,
        stdin,
        stdout,
        pass: options.pass,
        sidebar: async () => [],
        markerCacheStats: () => ({ read: 0, reused: 0, cached: 0 }),
      }).then((code) => {
        alive = false;
        emit({ kind: 'exit', code, signal: null });
        resolve();
      });
    });
  });
  return {
    pid: process.pid,
    get alive() {
      return alive;
    },
    exited,
    send(message: ChoresHostMessage): boolean {
      if (!alive) return false;
      stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    },
    subscribe(listener: (event: ChoresChildEvent) => void): () => void {
      listeners.add(listener);
      if (queued.length > 0) {
        const pending = queued.splice(0, queued.length);
        for (const event of pending) listener(event);
      }
      return () => {
        listeners.delete(listener);
      };
    },
    kill(why: string): void {
      if (!alive) return;
      stdin.write(`${JSON.stringify({ type: 'stop', why })}\n`);
      stdin.end();
    },
  };
}

describe('daemon heap census', () => {
  test('collectHeapCensus returns live counts, caps topTypes at 40, and never leaks object contents', () => {
    const secretText = 'SECRET_PAYLOAD_NEVER_EXPOSED_9f8e7d6c';
    const secretPath = '/fixture/root/never-leak/message.txt';
    const liveRetainer: Array<{ body: string; file: string }> = [];
    for (let i = 0; i < 500; i += 1) {
      liveRetainer.push({ body: `${secretText}-${String(i)}`, file: `${secretPath}-${String(i)}` });
    }

    const live = collectHeapCensus(() => new Date('2026-12-16T07:00:00.000Z'));
    expect(live).not.toBeNull();
    expect(live!.pid).toBe(process.pid);
    expect(live!.at).toBe('2026-12-16T07:00:00.000Z');
    expect(live!.rssBytes).toBeGreaterThan(0);
    expect(live!.heapSizeBytes).toBeGreaterThan(0);
    expect(live!.heapCapacityBytes).toBeGreaterThan(0);
    expect(live!.extraMemoryBytes).toBeGreaterThanOrEqual(0);
    expect(live!.objectCount).toBeGreaterThan(0);
    expect(live!.topTypes.length).toBeGreaterThan(0);
    expect(live!.topTypes.length).toBeLessThanOrEqual(HEAP_CENSUS_TOP_TYPES);
    for (let i = 1; i < live!.topTypes.length; i += 1) {
      expect(live!.topTypes[i - 1]!.count).toBeGreaterThanOrEqual(live!.topTypes[i]!.count);
    }

    // Synthetic 60-type map is truncated strictly to top 40 descending and drops path-like keys.
    const manyTypes: Record<string, number> = {};
    for (let i = 1; i <= 60; i += 1) {
      manyTypes[`Type${String(i).padStart(2, '0')}`] = i * 10;
    }
    manyTypes['/etc/passwd'] = 999_999;
    manyTypes['bad\\path'] = 999_999;
    manyTypes['zeroType'] = 0;

    const synthetic = collectHeapCensus(
      () => new Date('2026-12-16T07:00:00.000Z'),
      () => ({
        heapSize: 120 * 1024 * 1024,
        heapCapacity: 150 * 1024 * 1024,
        extraMemorySize: 12 * 1024 * 1024,
        objectCount: 250_000,
        objectTypeCounts: manyTypes,
      }),
    );
    expect(synthetic).not.toBeNull();
    expect(synthetic!.topTypes).toHaveLength(40);
    expect(synthetic!.topTypes[0]).toEqual({ type: 'Type60', count: 600 });
    expect(synthetic!.topTypes[39]).toEqual({ type: 'Type21', count: 210 });

    const formatted = formatHeapCensusLines({
      at: '2026-12-16T07:00:00.000Z',
      daemon: live,
      chores: [],
    }).join('\n');
    const serialized = JSON.stringify(live);
    expect(serialized).not.toContain(secretText);
    expect(serialized).not.toContain(secretPath);
    expect(formatted).not.toContain(secretText);
    expect(formatted).not.toContain(secretPath);
    expect(liveRetainer.length).toBe(500);
  });

  test('validators enforce strict no-content and no-path rules across protocol boundaries', () => {
    expect(sanitizeHeapTeamLabel('team-alpha')).toBe('team-alpha');
    expect(sanitizeHeapTeamLabel('/fixture/root/team-alpha')).toBeNull();
    expect(sanitizeHeapTeamLabel('team/alpha')).toBeNull();
    expect(sanitizeHeapTeamLabel('team with spaces')).toBeNull();

    // Reject path in active phase root
    expect(readChoresActivePhases([
      { phase: 'fallback', root: '/tmp/secret/path', startedAt: '2026-12-16T07:00:00.000Z' },
    ])).toBeNull();

    // Reject arbitrary phase string / message text
    expect(readChoresActivePhases([
      { phase: 'secret message text', root: 'team-alpha', startedAt: '2026-12-16T07:00:00.000Z' },
    ])).toBeNull();

    // Accept valid active phase
    expect(readChoresActivePhases([
      { phase: 'fallback', root: 'team-alpha', startedAt: '2026-12-16T07:00:00.000Z' },
      { phase: 'reminders', root: null, startedAt: '2026-12-16T07:00:01.000Z' },
    ])).toEqual([
      { phase: 'fallback', root: 'team-alpha', startedAt: '2026-12-16T07:00:00.000Z' },
      { phase: 'reminders', root: null, startedAt: '2026-12-16T07:00:01.000Z' },
    ]);

    const validHeap = {
      pid: 1234,
      at: '2026-12-16T07:00:00.000Z',
      rssBytes: 100,
      heapSizeBytes: 50,
      heapCapacityBytes: 80,
      extraMemoryBytes: 10,
      objectCount: 42,
      topTypes: [{ type: 'string', count: 30 }],
    };

    // Reject path in chores group, teams, or why
    expect(readDaemonHeapCensus({
      at: '2026-12-16T07:00:00.000Z',
      daemon: validHeap,
      chores: [{
        group: '/tmp/repo',
        mode: 'per-root',
        teams: ['team-alpha'],
        pid: 4567,
        state: 'answered',
        heap: validHeap,
        activePhases: [],
      }],
    })).toBeNull();

    expect(readDaemonHeapCensus({
      at: '2026-12-16T07:00:00.000Z',
      daemon: validHeap,
      chores: [{
        group: 'shared',
        mode: 'shared',
        teams: ['/tmp/repo'],
        pid: 4567,
        state: 'answered',
        heap: validHeap,
        activePhases: [],
      }],
    })).toBeNull();

    expect(readDaemonHeapCensus({
      at: '2026-12-16T07:00:00.000Z',
      daemon: validHeap,
      chores: [{
        group: 'shared',
        mode: 'shared',
        teams: ['team-alpha'],
        pid: 4567,
        state: 'unavailable',
        why: 'failed at /fixture/root/path',
        heap: null,
        activePhases: [],
      }],
    })).toBeNull();

    // Reject > 40 topTypes
    expect(readDaemonHeapCensus({
      at: '2026-12-16T07:00:00.000Z',
      daemon: {
        ...validHeap,
        topTypes: Array.from({ length: 41 }, (_, i) => ({ type: `T${String(i)}`, count: 1 })),
      },
      chores: [],
    })).toBeNull();

    // Protocol parsing for daemon health request + chores heap-census frames
    const okReq = parseDaemonRequest(JSON.stringify({ v: 2, id: 'h1', op: 'health', heap: true }));
    expect(okReq.ok).toBe(true);
    if (okReq.ok) expect(okReq.request.heap).toBe(true);

    const badReq = parseDaemonRequest(JSON.stringify({ v: 2, id: 'h2', op: 'health', heap: 'yes' }));
    expect(badReq.ok).toBe(false);

    expect(readHostMessage({ type: 'heap-census', id: 'c1', at: '2026-12-16T07:00:00.000Z' }))
      .toEqual({ type: 'heap-census', id: 'c1', at: '2026-12-16T07:00:00.000Z' });
    expect(readChildMessage({
      type: 'heap-census-result',
      id: 'c1',
      at: '2026-12-16T07:00:00.000Z',
      heap: validHeap,
      activePhases: [{ phase: 'fallback', root: '/secret/path', startedAt: '2026-12-16T07:00:00.000Z' }],
    })).toBeNull();

    // phaseGrowth: top-10 ranking and strict no-path/no-content validation
    const manyGrowth: ChoresPhaseGrowth[] = Array.from({ length: 15 }, (_, idx) => ({
      phase: 'fallback',
      root: `team-${String(idx).padStart(2, '0')}`,
      runs: idx + 1,
      heapUsedDeltaBytes: (idx + 1) * 1_000_000,
      rssDeltaBytes: (idx + 1) * 1_200_000,
      maxHeapDeltaBytes: (idx + 1) * 1_000_000,
      lastAt: '2026-12-16T07:00:00.000Z',
    }));
    const ranked = topChoresPhaseGrowth(manyGrowth);
    expect(ranked).toHaveLength(HEAP_CENSUS_TOP_PHASES);
    expect(ranked[0]!.root).toBe('team-14');
    expect(ranked[9]!.root).toBe('team-05');
    expect(readChoresPhaseGrowth(ranked)).toEqual(ranked);
    expect(readChoresPhaseGrowth([...ranked, ranked[0]!])).toBeNull();
    expect(readChoresPhaseGrowth([{ ...ranked[0]!, root: '/fixture/root/path' }])).toBeNull();
    expect(readChoresPhaseGrowth([{ ...ranked[0]!, phase: 'not-a-phase' as unknown as 'fallback' }])).toBeNull();
    expect(readChoresPhaseGrowth([{ ...ranked[0]!, runs: 0 }])).toBeNull();
    expect(readChildMessage({
      type: 'heap-census-result',
      id: 'c2',
      at: '2026-12-16T07:00:00.000Z',
      heap: validHeap,
      activePhases: [],
      phaseGrowth: [{ ...ranked[0]!, root: '/tmp/secret' }],
    })).toBeNull();
  });

  test('serveChoresChild reports live heap census and active phase + start time without leaking paths', async () => {
    const secretCheckoutRoot = '/tmp/secret-checkout-path-778899/team-alpha';
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const messages: ChoresChildMessage[] = [];
    let buf = '';
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (line.trim() === '') continue;
        const parsed = parseChoresFrame(line);
        const msg = parsed === null ? null : readChildMessage(parsed);
        if (msg !== null) messages.push(msg);
      }
    });

    let passStarted!: () => void;
    const onPassStarted = new Promise<void>((resolve) => { passStarted = resolve; });
    let releasePass!: () => void;
    const passGate = new Promise<void>((resolve) => { releasePass = resolve; });
    let tickCount = 0;

    const retainedByPass: string[] = [];
    const childDone = serveChoresChild({
      config: {
        version: 1,
        home: '/tmp/unused-home',
        beatMs: 60_000,
        sliceMs: 50,
        since: '2026-12-16T07:00:00.000Z',
        routes: [{ root: secretCheckoutRoot, team: 'team-alpha', session: 'alpha-dev' }],
      },
      stdin,
      stdout,
      now: () => new Date(Date.parse('2026-12-16T07:01:00.000Z') + tickCount * 1000),
      pass: async () => {
        for (let i = 0; i < 20_000; i += 1) retainedByPass.push(`row-${String(i)}-${'x'.repeat(64)}`);
        passStarted();
        await passGate;
        return [];
      },
      sidebar: async () => [],
      markerCacheStats: () => ({ read: 0, reused: 0, cached: 0 }),
    });

    // Trigger fallback pass
    stdin.write(`${JSON.stringify({ type: 'tick', id: 't1', at: '2026-12-16T07:01:00.000Z' })}\n`);
    await onPassStarted;

    // Ask for heap census while fallback pass is mid-flight
    tickCount = 5;
    stdin.write(`${JSON.stringify({ type: 'heap-census', id: 'hc-1', at: '2026-12-16T07:01:05.000Z' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const first = messages.find((m) => m.type === 'heap-census-result' && m.id === 'hc-1');
    expect(first).toBeDefined();
    if (first && first.type === 'heap-census-result') {
      expect(first.heap).not.toBeNull();
      expect(first.heap!.objectCount).toBeGreaterThan(0);
      expect(first.heap!.topTypes.length).toBeLessThanOrEqual(40);
      expect(first.activePhases).toHaveLength(1);
      expect(first.activePhases[0]!.phase).toBe('fallback');
      expect(first.activePhases[0]!.root).toBe('team-alpha');
      expect(Number.isFinite(Date.parse(first.activePhases[0]!.startedAt))).toBe(true);
      expect(JSON.stringify(first)).not.toContain(secretCheckoutRoot);
    }

    // Release pass and verify idle census reports empty activePhases
    releasePass();
    await new Promise((resolve) => setTimeout(resolve, 40));
    stdin.write(`${JSON.stringify({ type: 'heap-census', id: 'hc-2', at: '2026-12-16T07:01:10.000Z' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const second = messages.find((m) => m.type === 'heap-census-result' && m.id === 'hc-2');
    expect(second).toBeDefined();
    if (second && second.type === 'heap-census-result') {
      expect(second.activePhases).toEqual([]);
      expect(second.phaseGrowth).toBeDefined();
      const fb = second.phaseGrowth!.find((g) => g.phase === 'fallback' && g.root === 'team-alpha');
      expect(fb).toBeDefined();
      expect(fb!.runs).toBe(1);
      expect(fb!.maxHeapDeltaBytes).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(second)).not.toContain(secretCheckoutRoot);
    }
    expect(retainedByPass.length).toBe(20_000);

    stdin.write(`${JSON.stringify({ type: 'stop', why: 'test done' })}\n`);
    stdin.end();
    expect(await childDone).toBe(0);
  });

  test('daemon status --heap and --heap --json are opt-in, report daemon + chores census, and write no files', async () => {
    const home = makeTempDir('teamcli-heap-home-');
    const root = makeTempDir('teamcli-heap-root-');
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    mkdirSync(join(root, '.agents'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.agents', 'team.yaml'), TEAM_YAML);
    upsertTeam(home, teamIdOf(root), {
      project: 'team-alpha',
      entity: 'acme-entity',
      session: 'alpha-dev',
      root,
      roster: [{ agent: 'agt_seatlead0000', seat: 'seat-lead', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });

    let passStarted!: () => void;
    const onPassStarted = new Promise<void>((resolve) => { passStarted = resolve; });
    let releasePass!: () => void;
    const passGate = new Promise<void>((resolve) => { releasePass = resolve; });
    let passCount = 0;

    const started = await startMachineDaemon({
      home,
      roots: [root],
      startedBy: 'manual',
      version: '0.5.26-test',
      heartbeatMs: 50,
      choresHosting: true,
      restoreSweep: false,
      choresFactory: (input) => inProcessChoresChild(input, {
        pass: async () => {
          passCount += 1;
          if (passCount === 1) {
            passStarted();
            await passGate;
          }
          return [];
        },
      }),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    cleanups.push(async () => {
      releasePass();
      await started.daemon.close();
    });

    // Wait for chores child to start and enter its first fallback pass
    await onPassStarted;

    // 1. Opt-in: ordinary daemonHealth & status --json omit heap completely
    const plainHealth = await daemonHealth(home);
    expect(plainHealth.state).toBe('running');
    expect(plainHealth.heap).toBeUndefined();

    const plainIo = testIo(root);
    expect(await runDaemon(['status', '--json'], plainIo, { home })).toBe(0);
    const plainJson = JSON.parse(plainIo.out) as Record<string, unknown>;
    expect(plainJson.heap).toBeUndefined();
    expect((plainJson.daemon as Record<string, unknown>).heap).toBeUndefined();

    // Snapshot home files before heap census to prove no snapshot files are written
    const configDir = join(home, '.config', 'team');
    // The roots/state/stats writers rename these exact atomic temporaries while the
    // daemon is running. Keep all other entries, including unexpected snapshot .tmp files.
    const daemonAtomicTemporary = /^(?:daemon\.(?:roots|stats)\.json\.[0-9a-f]{16}|daemon\.roots\.json\.[1-9][0-9]*\.[0-9a-f]{8}|daemon\.state\.json\.[1-9][0-9]*)\.tmp$/;
    const snapshotFiles = () => readdirSync(configDir).filter(name => !daemonAtomicTemporary.test(name)).sort();
    const filesBefore = snapshotFiles();

    // 2. Opt-in JSON: team daemon status --heap --json
    const jsonIo = testIo(root);
    expect(await runDaemon(['status', '--heap', '--json'], jsonIo, { home })).toBe(0);
    const parsed = JSON.parse(jsonIo.out) as {
      daemon: { heap?: DaemonHeapCensus };
      heap: DaemonHeapCensus | null;
    };
    expect(parsed.heap).not.toBeNull();
    expect(parsed.daemon.heap).toEqual(parsed.heap!);
    const census = parsed.heap!;
    expect(census.daemon).not.toBeNull();
    expect(census.daemon!.objectCount).toBeGreaterThan(0);
    expect(census.daemon!.heapSizeBytes).toBeGreaterThan(0);
    expect(census.daemon!.topTypes.length).toBeGreaterThan(0);
    expect(census.daemon!.topTypes.length).toBeLessThanOrEqual(40);
    expect(census.chores.length).toBeGreaterThanOrEqual(1);
    const alphaChild = census.chores.find((c) => c.teams.includes('team-alpha'));
    expect(alphaChild).toBeDefined();
    expect(alphaChild!.state).toBe('answered');
    expect(alphaChild!.heap).not.toBeNull();
    expect(alphaChild!.heap!.objectCount).toBeGreaterThan(0);
    expect(census.daemon).toHaveProperty('allocatorRaw.malloc_normal.current');
    expect(census.daemon).toHaveProperty('allocatorRaw.malloc_huge.total');
    expect(alphaChild!.heap).toHaveProperty('allocatorRaw.malloc_normal.peak');
    expect(alphaChild!.heap).toHaveProperty('allocatorRaw.reserved.current');
    expect(alphaChild!.heap).toHaveProperty('allocatorRaw.committed.current');
    expect(alphaChild!.activePhases).toHaveLength(1);
    expect(alphaChild!.activePhases[0]!.phase).toBe('fallback');
    expect(alphaChild!.activePhases[0]!.root).toBe('team-alpha');
    // No filesystem paths anywhere inside the heap census JSON
    const censusJson = JSON.stringify(census);
    expect(censusJson).not.toContain(root);
    expect(censusJson).not.toContain(home);

    // 3. Opt-in text: team daemon status --heap
    const textIo = testIo(root);
    expect(await runDaemon(['status', '--heap'], textIo, { home })).toBe(0);
    const out = textIo.out;
    expect(out).toContain('heap daemon (pid ');
    expect(out).toContain('objects=');
    expect(out).toContain('top ');
    expect(out).toContain('heap chores ');
    expect(out).toContain('fallback@team-alpha since ');

    // 4. Release the pass and verify post-climb phaseGrowth attribution appears in --heap text & JSON
    releasePass();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const postTextIo = testIo(root);
    expect(await runDaemon(['status', '--heap'], postTextIo, { home })).toBe(0);
    expect(postTextIo.out).toContain('top ');
    expect(postTextIo.out).toContain('phase growth:');
    expect(postTextIo.out).toContain('fallback@team-alpha (runs=');

    const postJsonIo = testIo(root);
    expect(await runDaemon(['status', '--heap', '--json'], postJsonIo, { home })).toBe(0);
    const postParsed = JSON.parse(postJsonIo.out) as { heap: DaemonHeapCensus | null };
    const postAlpha = postParsed.heap?.chores.find((c) => c.teams.includes('team-alpha'));
    expect(
      postAlpha?.phaseGrowth?.some(
        (g) => g.phase === 'fallback' && g.root === 'team-alpha' && (g.runs >= 1 || (g.overlappingRuns ?? 0) >= 1),
      ),
    ).toBe(true);
    expect(JSON.stringify(postParsed.heap)).not.toContain(root);
    expect(JSON.stringify(postParsed.heap)).not.toContain(home);

    // 5. Verify zero heap-snapshot files written on disk
    const filesAfter = snapshotFiles();
    expect(filesAfter).toEqual(filesBefore);

    // 6. --heap on non-status verb is refused
    const badIo = testIo(root);
    expect(await runDaemon(['restart', '--heap'], badIo, { home })).toBe(2);
    expect(badIo.err).toContain('--heap belongs to status');
  }, 15_000);

  test('overlapping phases are excluded from delta attribution and counted separately in overlappingRuns', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames: ChoresChildMessage[] = [];
    let buf = '';
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (line.trim() === '') continue;
        const parsed = parseChoresFrame(line);
        const msg = parsed === null ? null : readChildMessage(parsed);
        if (msg !== null) frames.push(msg);
      }
    });

    let releaseFallback!: () => void;
    let releaseHealth!: () => void;
    let fallbackStarted!: () => void;
    let healthStarted!: () => void;
    const onFallbackStarted = new Promise<void>((r) => { fallbackStarted = r; });
    const onHealthStarted = new Promise<void>((r) => { healthStarted = r; });
    let fallbackCalls = 0;
    let healthCalls = 0;
    const retain: string[] = [];

    const childDone = serveChoresChild({
      config: {
        version: 1,
        home: '/fixture/home',
        beatMs: 60_000,
        sliceMs: 50,
        since: '2026-12-16T08:00:00.000Z',
        routes: [{ root: '/fixture/root/alpha', team: 'team-alpha', session: 'alpha-dev' }],
        seatHealth: true,
      },
      stdin,
      stdout,
      pass: async () => {
        fallbackCalls += 1;
        if (fallbackCalls === 1) {
          fallbackStarted();
          await new Promise<void>((r) => { releaseFallback = r; });
          // Allocate 4 MB of strings while seat-health is overlapping
          for (let i = 0; i < 256; i += 1) retain.push(`A${String(i)}_`.padEnd(16_384, 'x'));
        }
        return [];
      },
      sidebar: async () => [],
      presence: { run: async () => ({ proofs: [], notes: [] }) },
      watchdog: {
        seats: async () => {
          healthCalls += 1;
          if (healthCalls === 1) {
            healthStarted();
            await new Promise<void>((r) => { releaseHealth = r; });
          }
          return [];
        },
        restart: async () => ({ kind: 'failed' }),
        lead: () => {},
      },
      markerCacheStats: () => ({ read: 0, reused: 0, cached: 0 }),
    });

    const waitForFrame = async <T extends ChoresChildMessage['type']>(
      type: T,
      count: number,
    ): Promise<Extract<ChoresChildMessage, { type: T }>> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const matches = frames.filter((f): f is Extract<ChoresChildMessage, { type: T }> => f.type === type);
        if (matches.length >= count) return matches[count - 1]!;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`timed out waiting for ${type} #${String(count)}`);
    };

    await waitForFrame('ready', 1);
    // Trigger tick 1: starts both fallback and seat-health concurrently (overlapping!)
    stdin.write(`${JSON.stringify({ type: 'tick', id: 't1', at: '2026-12-16T08:00:05.000Z' })}\n`);
    await Promise.all([onFallbackStarted, onHealthStarted]);
    releaseFallback();
    await new Promise((r) => setTimeout(r, 30));
    releaseHealth();
    await new Promise((r) => setTimeout(r, 40));

    // Query census: both fallback and seat-health overlapped, so NEITHER attributed the 4 MB delta.
    stdin.write(`${JSON.stringify({ type: 'heap-census', id: 'c1', at: '2026-12-16T08:00:10.000Z' })}\n`);
    const c1 = await waitForFrame('heap-census-result', 1);
    const fb1 = c1.phaseGrowth?.find((g) => g.phase === 'fallback' && g.root === 'team-alpha');
    const sh1 = c1.phaseGrowth?.find((g) => g.phase === 'seat-health' && g.root === 'team-alpha');
    expect(fb1).toBeDefined();
    expect(sh1).toBeDefined();
    expect(fb1!.runs).toBe(0);
    expect(fb1!.overlappingRuns).toBe(1);
    expect(fb1!.heapUsedDeltaBytes).toBe(0);
    expect(sh1!.runs).toBe(0);
    expect(sh1!.overlappingRuns).toBe(1);
    expect(sh1!.heapUsedDeltaBytes).toBe(0);
    expect(sh1!.maxHeapDeltaBytes).toBe(0);

    // Format lines show overlap=1
    const formatted = formatHeapCensusLines({
      at: c1.at,
      daemon: null,
      chores: [{
        group: 'team-alpha',
        mode: 'per-root',
        teams: ['team-alpha'],
        pid: process.pid,
        state: 'answered',
        heap: c1.heap,
        activePhases: c1.activePhases,
        phaseGrowth: c1.phaseGrowth,
      }],
    });
    expect(formatted.join('\n')).toContain('overlap=1');
    expect(formatted.join('\n')).toContain('nonAB=');
    expect(formatted.join('\n')).toContain('ab=');

    void retain.length;
    stdin.write(`${JSON.stringify({ type: 'stop', why: 'done' })}\n`);
    stdin.end();
    await childDone;
  }, 15_000);

  test('hosted watch loop passes appear in activePhases and record into phaseGrowth', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames: ChoresChildMessage[] = [];
    let buf = '';
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (line.trim() === '') continue;
        const parsed = parseChoresFrame(line);
        const msg = parsed === null ? null : readChildMessage(parsed);
        if (msg !== null) frames.push(msg);
      }
    });

    let emitPassStart!: (root: string, at: Date) => void;
    let emitPassEnd!: (root: string, at: Date) => void;

    const childDone = serveChoresChild({
      config: {
        version: 1,
        home: '/fixture/home',
        beatMs: 60_000,
        sliceMs: 50,
        since: '2026-12-16T08:00:00.000Z',
        routes: [{
          root: '/fixture/root/alpha',
          team: 'team-alpha',
          session: 'alpha-dev',
          watch: { teamFile: '/fixture/root/alpha/.agents/team.yaml', presence: false },
        }],
      },
      stdin,
      stdout,
      pass: async () => [],
      sidebar: async () => [],
      presence: { run: async () => ({ proofs: [], notes: [] }) },
      watchFactory: (input) => {
        emitPassStart = (r, at) => input.passStart?.(r, at);
        emitPassEnd = (r, at) => input.passEnd?.(r, at);
        return {
          beat: () => {},
          fault: () => {},
          stop: async () => {},
        };
      },
      markerCacheStats: () => ({ read: 0, reused: 0, cached: 0 }),
    });

    const waitForFrame = async <T extends ChoresChildMessage['type']>(
      type: T,
      count: number,
    ): Promise<Extract<ChoresChildMessage, { type: T }>> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const matches = frames.filter((f): f is Extract<ChoresChildMessage, { type: T }> => f.type === type);
        if (matches.length >= count) return matches[count - 1]!;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`timed out waiting for ${type} #${String(count)}`);
    };

    await waitForFrame('ready', 1);
    await new Promise((r) => setTimeout(r, 30));

    // Start a hosted watch pass and verify it shows up in activePhases
    emitPassStart('/fixture/root/alpha', new Date('2026-12-16T08:00:01.000Z'));
    stdin.write(`${JSON.stringify({ type: 'heap-census', id: 'w1', at: '2026-12-16T08:00:02.000Z' })}\n`);
    const during = await waitForFrame('heap-census-result', 1);
    expect(during.activePhases.some((p) => p.phase === 'watch' && p.root === 'team-alpha')).toBe(true);

    // End the hosted watch pass and verify it records an exclusive watch run in phaseGrowth
    emitPassEnd('/fixture/root/alpha', new Date('2026-12-16T08:00:03.000Z'));
    stdin.write(`${JSON.stringify({ type: 'heap-census', id: 'w2', at: '2026-12-16T08:00:04.000Z' })}\n`);
    const after = await waitForFrame('heap-census-result', 2);
    expect(after.activePhases).toEqual([]);
    const watchGrowth = after.phaseGrowth?.find((g) => g.phase === 'watch' && g.root === 'team-alpha');
    expect(watchGrowth).toBeDefined();
    expect(watchGrowth!.runs).toBe(1);
    expect(watchGrowth!.overlappingRuns).toBe(0);

    stdin.write(`${JSON.stringify({ type: 'stop', why: 'done' })}\n`);
    stdin.end();
    await childDone;
  }, 15_000);

  test('collectHeapCensus exposes external-memory breakdown and validates it cleanly', () => {
    const synthetic = collectHeapCensus(
      () => new Date('2026-12-16T08:00:00.000Z'),
      () => ({
        heapSize: 100 * 1024 * 1024,
        heapCapacity: 120 * 1024 * 1024,
        extraMemorySize: 80 * 1024 * 1024,
        objectCount: 200_000,
        objectTypeCounts: { string: 150_000 },
        mimalloc: {
          malloc_normal: { current: 24 * 1024 * 1024, total: 128 * 1024 * 1024 },
          malloc_huge: { current: 8 * 1024 * 1024, total: 384 * 1024 * 1024 },
        },
      }),
    );
    expect(synthetic).not.toBeNull();
    expect(synthetic!.arrayBuffersBytes).toBeGreaterThanOrEqual(0);
    expect(synthetic!.extraNonArrayBufferBytes).toBe(
      Math.max(0, 80 * 1024 * 1024 - (synthetic!.arrayBuffersBytes ?? 0)),
    );
    expect(synthetic).toMatchObject({
      mallocCurrentBytes: 32 * 1024 * 1024,
      mallocTotalAllocatedBytes: 512 * 1024 * 1024,
    });

    const parsed = readDaemonHeapCensus({
      at: '2026-12-16T08:00:00.000Z',
      daemon: synthetic,
      chores: [],
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.daemon).toMatchObject({
      mallocCurrentBytes: 32 * 1024 * 1024,
      mallocTotalAllocatedBytes: 512 * 1024 * 1024,
    });
    expect(parsed!.daemon?.extraNonArrayBufferBytes).toBe(synthetic!.extraNonArrayBufferBytes);

    const formatted = formatHeapCensusLines(parsed!).join('\n');
    expect(formatted).toContain('mallocCurrent=32.0 MB');
    expect(formatted).toContain('mallocTotalAllocated=512.0 MB');

    // Reject negative breakdown fields
    expect(readDaemonHeapCensus({
      at: '2026-12-16T08:00:00.000Z',
      daemon: { ...synthetic!, mallocCurrentBytes: -1 },
      chores: [],
    })).toBeNull();
  });

  test('allocator current and cumulative fields survive daemon and child readers independently', () => {
    const heap = {
      pid: 1234,
      at: '2026-12-16T08:00:00.000Z',
      rssBytes: 64 * 1024 * 1024,
      heapSizeBytes: 16 * 1024 * 1024,
      heapCapacityBytes: 24 * 1024 * 1024,
      extraMemoryBytes: 8 * 1024 * 1024,
      objectCount: 100,
      topTypes: [],
      mallocCurrentBytes: 32 * 1024 * 1024,
      mallocTotalAllocatedBytes: 512 * 1024 * 1024,
    };
    const parsed = readDaemonHeapCensus({ at: heap.at, daemon: heap, chores: [] });
    expect(parsed?.daemon).toEqual(heap);
    const child = readChildMessage({ type: 'heap-census-result', id: 'fixture-census',
      at: heap.at, heap, activePhases: [] });
    expect(child).toMatchObject({ type: 'heap-census-result', heap });
    for (const field of ['mallocCurrentBytes', 'mallocTotalAllocatedBytes']) {
      for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, '32 MB']) {
        const bad = { ...heap, [field]: invalid };
        expect(readDaemonHeapCensus({ at: heap.at, daemon: bad, chores: [] })).toBeNull();
        expect(readChildMessage({ type: 'heap-census-result', id: 'fixture-census',
          at: heap.at, heap: bad, activePhases: [] })).toBeNull();
      }
    }
  });

  test('allocator sums preserve zero and omit incomplete or invalid raw counters', () => {
    const stats = { heapSize: 1, heapCapacity: 1, extraMemorySize: 0, objectCount: 0 };
    const collect = (mimalloc: Record<string, unknown> | undefined) => collectHeapCensus(
      () => new Date('2026-12-16T08:00:00.000Z'), () => ({ ...stats, mimalloc }),
    );
    expect(collect({ malloc_normal: { current: 0, total: 0 }, malloc_huge: { current: 0, total: 0 } }))
      .toMatchObject({ mallocCurrentBytes: 0, mallocTotalAllocatedBytes: 0 });
    const currentOnly = collect({ malloc_normal: { current: 2 }, malloc_huge: { current: 3 } });
    expect(currentOnly).toMatchObject({ mallocCurrentBytes: 5 });
    expect(currentOnly).not.toHaveProperty('mallocTotalAllocatedBytes');
    const totalOnly = collect({ malloc_normal: { total: 7 }, malloc_huge: { total: 11 } });
    expect(totalOnly).toMatchObject({ mallocTotalAllocatedBytes: 18 });
    expect(totalOnly).not.toHaveProperty('mallocCurrentBytes');
    for (const raw of [undefined, {}, { malloc_normal: { current: 2, total: 7 } },
      { malloc_normal: { current: 2, total: 7 }, malloc_huge: { current: -1, total: Number.NaN } }]) {
      const missing = collect(raw);
      expect(missing).not.toBeNull();
      expect(missing).not.toHaveProperty('mallocCurrentBytes');
      expect(missing).not.toHaveProperty('mallocTotalAllocatedBytes');
    }
  });

  test('raw allocator counters come from one capture and survive daemon and child boundaries', () => {
    let calls = 0;
    const allocatorRaw = { malloc_normal: { current: -7, total: 101, peak: 89 },
      malloc_huge: { current: 23, total: 303, peak: 67 }, reserved: { current: 900 }, committed: { current: 600 } };
    const collected = collectHeapCensus(() => new Date('2026-01-01T00:00:00.000Z'), () => {
      calls++;
      return { heapSize: 1, heapCapacity: 2, extraMemorySize: 0, objectCount: 0,
        mimalloc: { ...allocatorRaw, privateText: 'never-forward-this', reserved: { current: 900, privateText: 'never-forward-this' } } };
    });
    expect(calls).toBe(1);
    expect(collected).toMatchObject({ pid: process.pid, at: '2026-01-01T00:00:00.000Z',
      allocatorRaw, mallocTotalAllocatedBytes: 404 });
    expect(collected).not.toHaveProperty('mallocCurrentBytes'); // Existing sum still rejects a negative bucket.
    expect(JSON.stringify(collected)).not.toContain('never-forward-this');
    expect(readProcessHeapCensus(JSON.parse(JSON.stringify(collected)))).toMatchObject({ allocatorRaw });
    const childHeap = { ...collected!, pid: 4202, allocatorRaw: { ...allocatorRaw,
      malloc_normal: { current: -11, total: 202, peak: 91 } } };
    const child = readChildMessage({ type: 'heap-census-result', id: 'raw-fixture', at: collected!.at,
      heap: childHeap, activePhases: [] });
    expect(child).toMatchObject({ heap: { pid: 4202, allocatorRaw: childHeap.allocatorRaw } });
    const census = readDaemonHeapCensus(JSON.parse(JSON.stringify({ at: collected!.at,
      daemon: { ...collected!, pid: 4201 }, chores: [{ group: 'shared', mode: 'shared', teams: ['fixture'],
        pid: 4202, state: 'answered', heap: childHeap, activePhases: [] }] })));
    expect(census?.daemon).toMatchObject({ pid: 4201, allocatorRaw });
    expect(census?.chores[0]?.heap).toMatchObject({ pid: 4202, allocatorRaw: childHeap.allocatorRaw });
  });

  test('raw allocator diagnostics omit invalid or absent counters without inventing zero', () => {
    const base = { pid: 4201, at: '2026-01-01T00:00:00.000Z', rssBytes: 100,
      heapSizeBytes: 50, heapCapacityBytes: 80, extraMemoryBytes: 10, objectCount: 1, topTypes: [] };
    const partial = { malloc_normal: { current: -1.25, total: Number.POSITIVE_INFINITY, peak: 'private' },
      malloc_huge: { current: 0, total: 0, peak: 0 }, reserved: { current: -2 }, committed: { current: Number.NaN },
      privateText: 'never-forward-this' };
    const expected = { malloc_normal: { current: -1.25 }, malloc_huge: { current: 0, total: 0, peak: 0 }, reserved: { current: -2 } };
    expect(readProcessHeapCensus({ ...base, allocatorRaw: partial })).toMatchObject({ allocatorRaw: expected });
    const collect = (mimalloc: Record<string, unknown> | undefined) => collectHeapCensus(
      () => new Date(base.at), () => ({ heapSize: 50, heapCapacity: 80, extraMemorySize: 10, objectCount: 1, mimalloc }));
    expect(collect(partial)).toMatchObject({ allocatorRaw: expected });
    for (const raw of [undefined, null, [], 'invalid', {}, { malloc_normal: { current: 'invalid' }, committed: { current: null } }]) {
      const read = readProcessHeapCensus({ ...base, allocatorRaw: raw });
      expect(read).not.toBeNull();
      expect(read).not.toHaveProperty('allocatorRaw');
    }
    expect(collect(undefined)).not.toHaveProperty('allocatorRaw');
    expect(collect({ malloc_normal: { peak: Number.NaN } })).not.toHaveProperty('allocatorRaw');
  });

  test('allocator field rename keeps census rows readable across an install', () => {
    const mb = 1024 * 1024;
    const base = { pid: 1234, at: '2026-12-16T08:00:00.000Z', rssBytes: 64,
      heapSizeBytes: 16, heapCapacityBytes: 24, extraMemoryBytes: 8, objectCount: 1, topTypes: [] };
    const read = (heap: unknown) => readDaemonHeapCensus({ at: base.at, daemon: heap, chores: [] });
    // On the red base, the older reader already accepts a newer daemon's optional fields.
    expect(read({ ...base, mallocCurrentBytes: 32 * mb, mallocTotalAllocatedBytes: 512 * mb })).not.toBeNull();
    const legacy = { ...base, mallocBytes: 32 * mb };
    const parsed = read(legacy);
    expect(parsed?.daemon).toMatchObject({ mallocCurrentBytes: 32 * mb });
    expect(parsed?.daemon).not.toHaveProperty('mallocTotalAllocatedBytes');
    expect(formatHeapCensusLines(parsed!).join('\n')).toContain('mallocCurrent=32.0 MB');
    expect(readChildMessage({ type: 'heap-census-result', id: 'fixture-legacy',
      at: base.at, heap: legacy, activePhases: [] })).toMatchObject({ heap: { mallocCurrentBytes: 32 * mb } });
    expect(read({ ...legacy, mallocCurrentBytes: 16 * mb })?.daemon).toMatchObject({ mallocCurrentBytes: 16 * mb });
    expect(read({ ...legacy, mallocCurrentBytes: -1 })).toBeNull();
    expect(read({ ...base, mallocBytes: -1 })).toBeNull();
  });
});

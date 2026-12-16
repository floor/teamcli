import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { historyPath } from '../src/send/history.ts';
import { PassThrough } from 'node:stream';
import { serveChoresChild } from '../src/daemon/chores/child.ts';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFallbackStats, fallbackAsync, fallbackSync, fallbackSteps, fallbackEntries,
  fallbackRead, fallbackCheck, fallbackParse, readFallbackStats, FALLBACK_PHASES, FALLBACK_CHECKS } from '../src/diagnostics/fallback-stats.ts';
import { readNoFollow } from '../src/send/history.ts';
import { readStateFile } from '../src/file-write.ts';
import { directoryEntriesSteps } from '../src/file/directory-snapshot.ts';
import { compactFallbackArchiveSteps } from '../src/send/fallback-archive.ts';
import { createFallbackPass, FALLBACK_HOUSEKEEPING_TURN_MS } from '../src/daemon/chores/fallback.ts';
import { readChildMessage, CHORES_FRAME_LIMIT, type ChoresChildConfig, type ChoresChildMessage } from '../src/daemon/chores/protocol.ts';
import { createChoresFleet } from '../src/daemon/chores/supervisor.ts';
import type { ChoresChild, ChoresChildEvent } from '../src/daemon/chores/spawn.ts';
import { writeDaemonState, readDaemonState } from '../src/daemon/state.ts';
import { daemonSocketPath } from '../src/daemon/paths.ts';
import { validateTeamFile } from '../src/file/validate.ts';
const AT = '2026-12-16T00:00:00.000Z';
const dirs: string[] = [];
afterEach(() => { for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true }); });
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'fallback-stats-'))); dirs.push(base);
  const root = join(base, 'root'), home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true }); mkdirSync(home);
  const text = `format: 1
project: synthetic
session: synthetic
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;
  writeFileSync(join(root, '.agents/team.yaml'), text);
  const parsed = validateTeamFile(text); if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return { root, home, team: parsed.team };
}
function drain<T>(steps: Generator<void, T>): T { for (;;) { const n = steps.next(); if (n.done) return n.value; } }

test('real bounded file reads and directory visits count bytes without retaining paths or contents', async () => {
  const w = fixture(), payload = 'synthetic-private-text';
  const path = join(w.root, 'private-filename'); writeFileSync(path, payload, { mode: 0o600 });
  const stats = createFallbackStats(AT, 2000);
  await stats.run(async () => {
    fallbackSync('marker-scan', () => {
      expect(readNoFollow(path)).toBe(payload);
      expect(readStateFile(path)).toBe(payload);
      drain(directoryEntriesSteps(w.root));
    });
  });
  const row = stats.reading().phases.find(p => p.phase === 'marker-scan')!;
  expect(row.filesRead).toBe(2); expect(row.bytesRead).toBe(2 * Buffer.byteLength(payload));
  expect(row.entriesVisited).toBeGreaterThanOrEqual(2);
  expect(row.memorySamples).toBe(1);
  expect(row.statCalls).toBeGreaterThan(0); expect(row.directoryOpens).toBeGreaterThan(0);
  expect(row.wallMs).toBeGreaterThanOrEqual(0); expect(row.activeMs).toBeGreaterThanOrEqual(0);
  const text = JSON.stringify(stats.reading());
  expect(text).not.toContain(payload); expect(text).not.toContain(w.root); expect(text).not.toContain('private-filename');
  expect(readFallbackStats(JSON.parse(text))).toEqual(stats.reading());
});
test('marker and attempt reads/entries/parses stay separate without retaining names', async () => {
  const w = fixture(), marker = join(w.root, 'episode.fallback.json'), attempts = join(w.root, 'fallback-attempts-0123456789abcdef.jsonl');
  writeFileSync(marker, '{"marker":1}'); writeFileSync(attempts, '{"attempt":1}\n');
  const stats = createFallbackStats(AT, 2000);
  await stats.run(async () => { fallbackSync('marker-scan', () => {
    readNoFollow(marker); readNoFollow(attempts); fallbackEntries(3, 0, 'markers'); fallbackEntries(5, 0, 'attempts');
    fallbackParse('{}', 'markers'); fallbackParse('{}', 'attempts');
  }); });
  const row = stats.reading().phases[0]!;
  expect(row.markerFilesRead).toBe(1); expect(row.attemptFilesRead).toBe(1);
  expect(row.markerBytesRead).toBe(Buffer.byteLength('{"marker":1}'));
  expect(row.attemptBytesRead).toBe(Buffer.byteLength('{"attempt":1}\n'));
  expect(row.markerEntries).toBe(3); expect(row.attemptEntries).toBe(5);
  expect(row.parseCalls).toBe(2); expect(row.markerParses).toBe(1); expect(row.attemptParses).toBe(1);
});
test('many visits keep one fixed row and explicitly report an unreached deadline', async () => {
  const stats = createFallbackStats(AT, 2000);
  await stats.run(async () => { fallbackSync('marker-scan', () => {
    for (let i = 0; i < 10_000; i++) fallbackEntries();
  }); });
  const value = stats.reading();
  expect(value.phases).toHaveLength(1); expect(value.phases[0]!.entriesVisited).toBe(10_000);
  expect(value.checks).toHaveLength(FALLBACK_CHECKS.length);
  expect(value.checks.find(c => c.check === 'compaction-deadline')).toMatchObject({ checks: 0, hits: 0, firstAtMs: null });
  expect(JSON.stringify(value).length).toBeLessThan(CHORES_FRAME_LIMIT);
});
test('overlapping roots retain independent counters and label process-wide memory scope', async () => {
  const a = createFallbackStats(AT, 2000), b = createFallbackStats(AT, 2000);
  await Promise.all([a.run(() => fallbackAsync('marker-scan', async () => {
    fallbackRead(11, 1); await Bun.sleep(5); fallbackRead(13, 1);
  })), b.run(() => fallbackAsync('compaction', async () => { fallbackRead(29, 1); await Bun.sleep(1); }))]);
  expect(a.reading().phases[0]!.bytesRead).toBe(24); expect(b.reading().phases[0]!.bytesRead).toBe(29);
  expect(a.reading().overlappingPasses).toBe(2); expect(b.reading().overlappingPasses).toBe(2);
  expect(a.reading().memoryScope).toBe('process');
});
test('an expired real compaction deadline reports its first check and hit', async () => {
  const w = fixture();
  const archive = join(w.root, 'fallback-archive');
  for (const name of ['markers','attempts','packs']) mkdirSync(join(archive, name), { recursive: true, mode: 0o700 });
  const stats = createFallbackStats(AT, FALLBACK_HOUSEKEEPING_TURN_MS);
  await stats.run(async () => { drain(fallbackSteps('compaction', compactFallbackArchiveSteps(w.root, { deadline: performance.now() - 1 }))); });
  const check = stats.reading().checks.find(c => c.check === 'compaction-deadline')!;
  expect(check.checks).toBeGreaterThan(0); expect(check.hits).toBeGreaterThan(0);
  expect(check.firstAtMs).not.toBeNull(); expect(check.limit).toBe(2000);
});
test('an actual first fallback pass reports marker enumeration with no compaction deadline yet', async () => {
  const w = fixture(), folder = join(w.root, '.agents/send-drops/synthetic/lead'); mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'fixture.fallback.json'), '{"synthetic":true}');
  const config: ChoresChildConfig = { version: 1, home: w.home, beatMs: 1000, sliceMs: 50, since: AT,
    routes: [{ root: w.root, team: 'synthetic', session: 'synthetic', teamFile: w.team }] };
  const pass = createFallbackPass(config), stats = createFallbackStats(AT, 2000);
  await stats.run(() => pass({ route: config.routes[0]!, at: new Date(AT),
    slices: { sliceMs: 50, stopping: () => false, yield: async () => true } }));
  expect(stats.reading().phases.some(p => p.phase === 'marker-scan' && p.entriesVisited > 0 && p.bytesRead > 0)).toBe(true);
  expect(stats.reading().checks.find(c => c.check === 'compaction-deadline')!.checks).toBe(0);
});
test('throws and generator cancellation preserve failures and cleanup', async () => {
  const stats = createFallbackStats(AT, 2000); let closed = false;
  function* steps() { try { yield; return 3; } finally { closed = true; } }
  await expect(stats.run(async () => {
    const measured = fallbackSteps('compaction', steps()); measured.next(); measured.return(0);
    fallbackSync('proof-listing', () => { throw new Error('synthetic-failure'); });
  })).rejects.toThrow('synthetic-failure');
  expect(closed).toBe(true); expect(stats.reading().outcome).toBe('failed');
  expect(stats.reading().phases.length).toBeLessThanOrEqual(FALLBACK_PHASES.length);
});
test('child frames and persisted status preserve last/slowest per root and reject nonnumeric or arbitrary phase labels', async () => {
  const w = fixture(), stats = createFallbackStats(AT, 2000);
  await stats.run(async () => { fallbackSync('marker-scan', () => { fallbackRead(17, 1); fallbackCheck('slice', true, 50); }); });
  const sample = stats.reading(), frame = { type: 'pass' as const, passes: [{ root: w.root, at: AT, notes: [], chore: 'fallback', ms: 1, fallback: sample }] };
  expect(readChildMessage(frame)).toEqual(frame);
  expect(readChildMessage({ ...frame, passes: [{ ...frame.passes[0], fallback: { ...sample, phases: [{ ...sample.phases[0], phase: '../private-name' }] } }] })).toBeNull();
  expect(readFallbackStats({ ...sample, wallMs: Infinity })).toBeNull();
  let listener: ((e: ChoresChildEvent) => void) | undefined, release!: () => void;
  const exited = new Promise<void>(resolve => { release = resolve; }); let alive = true;
  const child: ChoresChild = { pid: 12345, get alive() { return alive; }, exited, send: () => true,
    subscribe: fn => { listener = fn; return () => { listener = undefined; }; },
    kill: () => { alive = false; listener?.({ kind: 'exit', code: 0, signal: null }); release(); } };
  const fleet = createChoresFleet({ home: w.home, beatMs: 1000, since: AT, now: () => new Date(AT), log: () => {},
    cpuTimeOf: () => 0, factory: () => child, routes: [{ route: { root: w.root, team: 'synthetic', session: 'synthetic', seats: ['lead'] }, team: w.team,
      policy: { mode: 'per-root', sliceMs: 50, missedBeats: 2, backoffCapMs: 30_000 } }] });
  const emit = (value: ChoresChildMessage) => listener?.({ kind: 'message', message: value });
  try {
    fleet.tick(new Date(AT));
    const report = (wallMs: number) => emit({ type: 'fallback-stats', root: w.root, stats: { ...sample, wallMs } });
    report(40); report(10); report(80); report(20);
    const chores = fleet.stateFor(w.root)!;
    expect(chores.fallback?.last.wallMs).toBe(20); expect(chores.fallback?.slowest.wallMs).toBe(80);
    writeDaemonState(w.home, { format: 1, pid: process.pid, uid: process.getuid?.() ?? -1, since: AT, startedBy: 'manual', version: 'fixture',
      heartbeatAt: AT, socket: daemonSocketPath(w.home), features: { broker: 'absent' }, stuck: [],
      roots: [{ root: w.root, team: 'synthetic', send: 'serving', bus: 'serving', why: null, chores }] });
    const read = readDaemonState(w.home); expect(read.kind).toBe('ok');
    if (read.kind === 'ok') expect(read.state.roots[0]!.chores?.fallback).toEqual(chores.fallback);
    expect(fleet.restartRoot(w.root, 'synthetic replacement')).toBe(true);
    expect(fleet.stateFor(w.root)?.fallback?.slowest.wallMs).toBe(80);
  } finally { await fleet.stop('synthetic completion'); }
});

test('oversized notes do not hide the separate bounded diagnostics frame', async () => {
  const w = fixture(), stdin = new PassThrough(), stdout = new PassThrough();
  const frames: Record<string, unknown>[] = [];
  stdout.on('data', (chunk: Buffer) => {
    const frame = JSON.parse(chunk.toString('utf8')) as Record<string, unknown>; frames.push(frame);
    if (frame.type === 'fallback-stats') setImmediate(() => stdin.end());
  });
  const deadline = setTimeout(() => stdin.end(), 1000);
  try {
    expect(await serveChoresChild({ config: { version: 1, home: w.home, beatMs: 10, sliceMs: 5, since: AT,
      routes: [{ root: w.root, team: 'synthetic', session: 'synthetic', teamFile: w.team }] }, stdin, stdout,
      pass: async () => { fallbackSync('marker-scan', () => fallbackRead(123, 1)); return ['x'.repeat(CHORES_FRAME_LIMIT)]; },
    })).toBe(0);
    const stats = frames.find(frame => frame.type === 'fallback-stats')!;
    expect(stats).toBeDefined(); expect(readChildMessage(stats)?.type).toBe('fallback-stats');
    expect(Buffer.byteLength(JSON.stringify(stats))).toBeLessThan(CHORES_FRAME_LIMIT);
    expect(frames.some(frame => frame.type === 'note' && String(frame.text).includes('oversized child pass'))).toBe(true);
  } finally { clearTimeout(deadline); stdin.end(); }
});

test('validated bare-route housekeeping measures the new first drain and separates both loose folders', async () => {
  const w = fixture();
  execFileSync('git', ['init', '-q'], { cwd: w.root, env: { PATH: process.env.PATH, HOME: w.home, LANG: 'C' } });
  const store = dirname(historyPath('synthetic', w.root, w.home));
  for (const name of ['markers','attempts','packs']) mkdirSync(join(store, 'fallback-archive', name), { recursive: true, mode: 0o700 });
  writeFileSync(join(store, 'fallback-archive/markers/0123456789abcdef.json'), 'synthetic marker proof', { mode: 0o600 });
  writeFileSync(join(store, 'fallback-archive/attempts/fallback-attempts-0123456789abcdef.jsonl'), 'synthetic attempt proof', { mode: 0o600 });
  const config: ChoresChildConfig = { version: 1, home: w.home, beatMs: 1000, sliceMs: 50, since: AT,
    routes: [{ root: w.root, team: 'synthetic', session: 'synthetic' }] };
  const pass = createFallbackPass(config), slices = { sliceMs: 50, stopping: () => false, yield: async () => true };
  await pass({ route: config.routes[0]!, at: new Date(AT), slices });
  const stats = createFallbackStats(AT, FALLBACK_HOUSEKEEPING_TURN_MS);
  await stats.run(() => pass({ route: config.routes[0]!, at: new Date(Date.parse(AT) + 31_000), slices }));
  expect(stats.reading().phases.find(p => p.phase === 'preflight')?.calls).toBe(1);
  const compact = stats.reading().phases.find(p => p.phase === 'compaction')!;
  expect(compact).toBeDefined(); expect(compact.markerEntries).toBe(1); expect(compact.attemptEntries).toBe(1);
  expect(compact.markerFilesRead).toBe(1); expect(compact.attemptFilesRead).toBe(1);
  expect(stats.reading().checks.find(c => c.check === 'compaction-deadline')!.checks).toBeGreaterThan(0);
});

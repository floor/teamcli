import { expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFallbackStats } from '../src/diagnostics/fallback-stats.ts';
import { createFallbackStatsWriter, daemonStatsPath, withFallbackStats } from '../src/daemon/fallback-stats-store.ts';
import type { DaemonHealth } from '../src/daemon/health.ts';
import { machineConfigDir } from '../src/daemon/paths.ts';
import type { DaemonState } from '../src/daemon/state.ts';

const AT = '2026-01-01T00:00:00.000Z';
const realWrite = fsp.writeFile, realRename = fsp.rename, realUnlink = fsp.unlink;
const realStringify = JSON.stringify;
type Writer = ReturnType<typeof createFallbackStatsWriter> & { flush?: () => Promise<void> };

function record(home: string, wallMs = 1): DaemonState {
  const stats = { ...createFallbackStats(AT, 2000).reading(), wallMs };
  return { format: 1, pid: process.pid, uid: process.getuid?.() ?? -1, since: AT,
    startedBy: 'manual', version: 'fixture', heartbeatAt: AT, socket: join(home, 'daemon.sock'),
    features: { broker: 'absent' }, stuck: [], roots: [{ root: join(home, 'repo'), team: 'fixture',
      send: 'serving', bus: 'serving', why: null, chores: { mode: 'shared', state: 'ok', pid: null,
        startedAt: AT, heartbeatAt: AT, rssBytes: 0, busy: null, restarts: 0, missed: 0,
        lastPassAt: AT, lastPass: [], lastChore: null, presence: null, markerCache: null,
        nextStartAt: null, why: null, fallback: { last: stats, slowest: stats } } }] };
}

function latch() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

async function world(run: (w: {
  home: string; path: string; warnings: string[]; writer: Writer; quiet: () => Promise<void>;
  counts: { serialized: number; writes: number; renames: number };
  control: { write?: typeof fsp.writeFile; rename?: typeof fsp.rename };
  hold: () => ReturnType<typeof latch>;
}) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'stats-guard-'));
  mkdirSync(machineConfigDir(home), { recursive: true });
  const path = daemonStatsPath(home), warnings: string[] = [], active = new Set<Promise<unknown>>();
  const gates: Array<ReturnType<typeof latch>> = [];
  const counts = { serialized: 0, writes: 0, renames: 0 };
  const control: { write?: typeof fsp.writeFile; rename?: typeof fsp.rename } = {};
  function track<T>(operation: () => Promise<T>): Promise<T> {
    const pending = operation(); active.add(pending);
    void pending.then(() => active.delete(pending), () => active.delete(pending));
    return pending;
  }
  const write = spyOn(fsp, 'writeFile').mockImplementation((...args) => {
    if (!String(args[0]).startsWith(`${path}.`)) return realWrite(...args);
    counts.writes++;
    return track(() => (control.write ?? realWrite)(...args));
  });
  const rename = spyOn(fsp, 'rename').mockImplementation((...args) => {
    if (String(args[1]) !== path) return realRename(...args);
    counts.renames++;
    return track(() => (control.rename ?? realRename)(...args));
  });
  const unlink = spyOn(fsp, 'unlink').mockImplementation((...args) =>
    String(args[0]).startsWith(`${path}.`) ? track(() => realUnlink(...args)) : realUnlink(...args));
  const stringify = spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...args: unknown[]) => {
    const raw = value as { format?: unknown; roots?: Array<{ fallback?: unknown }> } | null;
    if (raw?.format === 1 && Array.isArray(raw.roots) && raw.roots.every(row => Object.hasOwn(row, 'fallback'))) counts.serialized++;
    return (realStringify as (...args: unknown[]) => string | undefined)(value, ...args);
  }) as typeof JSON.stringify);
  const quiet = async () => {
    for (;;) {
      await Promise.allSettled([...active]);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (active.size === 0) return;
    }
  };
  const writer: Writer = createFallbackStatsWriter(home, line => warnings.push(line));
  try {
    await run({ home, path, warnings, writer, quiet, counts, control,
      hold: () => { const gate = latch(); gates.push(gate); return gate; } });
  } finally {
    for (const gate of gates) gate.release();
    await quiet();
    stringify.mockRestore(); write.mockRestore(); rename.mockRestore(); unlink.mockRestore();
    execFileSync(process.platform === 'darwin' ? 'trash' : 'gio',
      process.platform === 'darwin' ? [home] : ['trash', '--', home]);
  }
}

function installed(path: string): number {
  return JSON.parse(readFileSync(path, 'utf8')).roots[0].fallback.last.wallMs;
}

test('unchanged snapshots serialize once before, during and after their write', async () => world(async w => {
  const state = record(w.home), gate = w.hold();
  w.control.write = async (...args) => { await gate.held; return realWrite(...args); };
  for (let n = 0; n < 32; n++) w.writer({ ...state, roots: state.roots.map(row => ({ ...row, chores: { ...row.chores! } })) });
  gate.release(); await w.quiet();
  for (let n = 0; n < 32; n++) w.writer(state);
  await w.quiet();
  expect(w.counts.serialized).toBe(1);
  expect(w.counts.writes).toBe(1);
  expect(installed(w.path)).toBe(1);
}));

test('stats references, epoch, ordered membership and null transitions each invalidate the guard', async () => world(async w => {
  let state = record(w.home);
  const submit = async () => { w.writer(state); await w.quiet(); };
  await submit();
  state = record(w.home, 2); await submit();
  state = record(w.home, 2); await submit(); // A new accepted pair is a new generation even with equal values.
  state = { ...state, pid: state.pid + 1 }; await submit();
  state = { ...state, since: '2026-01-02T00:00:00.000Z' }; await submit();
  state = { ...state, roots: [...state.roots, { ...state.roots[0]!, root: join(w.home, 'other') }] }; await submit();
  state = { ...state, roots: [...state.roots].reverse() }; await submit();
  state = { ...state, roots: [state.roots[0]!] }; await submit();
  state = { ...state, roots: state.roots.map(row => ({ ...row, chores: { ...row.chores!, fallback: null } })) }; await submit();
  expect(w.counts.serialized).toBe(9);
  expect(JSON.parse(readFileSync(w.path, 'utf8')).roots).toEqual([{ root: join(w.home, 'other'), fallback: null }]);
}));

test('committed A, held B, then desired A finishes with A installed', async () => world(async w => {
  const a = record(w.home, 1), b = record(w.home, 2);
  w.writer(a); await w.quiet();
  const gate = w.hold();
  w.control.rename = async (...args) => { await gate.held; return realRename(...args); };
  w.writer(b);
  w.writer(a);
  gate.release(); await w.quiet();
  expect(installed(w.path)).toBe(1);
}));

test('a change during an in-flight write is drained as the newest complete snapshot', async () => world(async w => {
  const gate = w.hold();
  w.control.write = async (...args) => { await gate.held; return realWrite(...args); };
  w.writer(record(w.home, 1));
  w.writer(record(w.home, 2));
  w.writer(record(w.home, 3));
  gate.release(); await w.quiet();
  expect(installed(w.path)).toBe(3);
  expect(w.counts.writes).toBe(2); // Only the superseded queued diagnostic may be coalesced.
}));

test('a failed install keeps the previous file and retries the same desired generation', async () => world(async w => {
  w.writer(record(w.home, 1)); await w.quiet();
  const changed = record(w.home, 2);
  w.control.rename = async () => { throw new Error('synthetic install refusal'); };
  w.writer(changed); await w.quiet();
  expect(installed(w.path)).toBe(1);
  expect(w.warnings).toHaveLength(1);
  w.control.rename = undefined;
  w.writer(changed); await w.quiet();
  expect(installed(w.path)).toBe(2);
  expect(readdirSync(machineConfigDir(w.home))).toEqual(['daemon.stats.json']);
}));

test('a partially written temporary file never replaces the complete installed file', async () => world(async w => {
  w.writer(record(w.home, 1)); await w.quiet();
  const partial = latch(), gate = w.hold();
  w.control.write = async (path, data, options) => {
    const text = String(data), split = Math.floor(text.length / 2);
    await realWrite(path, text.slice(0, split), options);
    partial.release(); await gate.held;
    await fsp.appendFile(path, text.slice(split));
  };
  w.writer(record(w.home, 2)); await partial.held;
  for (let n = 0; n < 32; n++) expect(installed(w.path)).toBe(1);
  gate.release(); await w.quiet();
  for (let n = 0; n < 32; n++) expect(installed(w.path)).toBe(2);
  expect(statSync(w.path).mode & 0o777).toBe(0o600);
  expect(readdirSync(machineConfigDir(w.home))).toEqual(['daemon.stats.json']);
}));

test('before the first complete install, explicit status reports stats unavailable', async () => world(async w => {
  const state = record(w.home), gate = w.hold();
  const health: DaemonHealth = { ...state, daemon: 'teamcli', state: 'running', running: true,
    gitHead: null, heartbeatSeconds: 5, probe: { state: 'answered', at: AT }, why: null };
  w.control.write = async (...args) => { await gate.held; return realWrite(...args); };
  w.writer(state);
  expect(existsSync(w.path)).toBe(false);
  expect(withFallbackStats(w.home, health).roots[0]?.chores?.fallbackError).toBe('stats unavailable');
  gate.release(); await w.quiet();
  expect(withFallbackStats(w.home, health).roots[0]?.chores?.fallback?.last.wallMs).toBe(1);
  expect(withFallbackStats(w.home, { ...health, since: '2026-01-02T00:00:00.000Z' }).roots[0]?.chores?.fallbackError).toBe('stats unavailable');
}));

test('flush waits for the in-flight and newest queued install', async () => world(async w => {
  const gate = w.hold();
  w.control.write = async (...args) => { await gate.held; return realWrite(...args); };
  w.writer(record(w.home, 1)); w.writer(record(w.home, 2));
  expect(typeof w.writer.flush).toBe('function');
  let finished = false;
  const flushed = w.writer.flush!().then(() => { finished = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(finished).toBe(false);
  gate.release(); await flushed;
  expect(installed(w.path)).toBe(2);
  expect(readdirSync(machineConfigDir(w.home))).toEqual(['daemon.stats.json']);
}));

import { afterEach, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadReadings } from '../src/budgets/readings.ts';
import { rememberCurrent } from '../src/file/current.ts';
import { readStateCallCount, readStateShared, resetReadStateCallCount, STATE_FILE, updateState } from '../src/state.ts';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    // Fixture cleanup uses the system trash adapter on each supported test host.
    execFileSync(process.platform === 'darwin' ? 'trash' : 'gio',
      process.platform === 'darwin' ? [folder] : ['trash', '--', folder]);
  }
});

function stateText(left: number, config?: string): string {
  return JSON.stringify({ format: 1, sessions: {}, budgets: {
    fixture: { account: 'fixture-provider', window: 'weekly', left, used: 100 - left,
      changedAt: '2026-01-01T00:00:00.000Z', resetsAt: null, seat: 'fixture-worker', confirmed: true },
  }, ...(config === undefined ? {} : { last_valid: { read_at: '2026-01-01T00:00:00.000Z', file: config } }) });
}

function fixture(config?: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'readonly-state-'));
  folders.push(dir);
  const path = join(dir, STATE_FILE);
  writeFileSync(path, stateText(64, config));
  return { dir, path };
}

test('telemetry observations parse one unchanged generation once', () => {
  const { dir } = fixture();
  resetReadStateCallCount();
  for (let n = 0; n < 32; n++) expect(loadReadings(dir)[0]?.left).toBe(64);
  expect(readStateCallCount()).toBe(1);
});

test('remembered configuration equality prechecks share the unchanged parse', () => {
  const config = 'format: 1\n';
  const { dir, path } = fixture(config);
  const configPath = join(dir, 'fixture.yaml');
  writeFileSync(configPath, config);
  const before = readFileSync(path, 'utf8');
  resetReadStateCallCount();
  for (let n = 0; n < 16; n++) rememberCurrent(dir, configPath, new Date('2026-01-02T00:00:00.000Z'));
  expect(readStateCallCount()).toBe(1);
  expect(readFileSync(path, 'utf8')).toBe(before);
});

test('a same-size change with the old mtime cannot return the cached reading', () => {
  const { dir, path } = fixture();
  const first = readStateShared(dir);
  const stamp = statSync(path);
  const next = stateText(65);
  expect(Buffer.byteLength(next)).toBe(stamp.size);
  writeFileSync(path, next);
  utimesSync(path, stamp.atime, stamp.mtime);
  expect(loadReadings(dir)[0]?.left).toBe(65);
  expect(readStateShared(dir)).not.toBe(first);
  expect(first.budgets?.fixture?.left).toBe(64);
});

test('device identity invalidates a cached parse even when the remaining identity matches', () => {
  const { dir, path } = fixture();
  const realStat = fs.statSync;
  const realFstat = fs.fstatSync;
  const inode = realStat(path, { bigint: true }).ino;
  let deviceDelta = 0n;
  const stat = spyOn(fs, 'statSync').mockImplementation(((file: unknown, options?: { bigint?: boolean }) => {
    const result = (realStat as (...args: unknown[]) => unknown)(file, options);
    if (file !== path || options?.bigint !== true) return result;
    const held = result as fs.BigIntStats;
    return { ...held, dev: held.dev + deviceDelta };
  }) as typeof fs.statSync);
  const fstat = spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
    const result = (realFstat as (...args: unknown[]) => unknown)(fd, options);
    const held = result as fs.BigIntStats;
    return options?.bigint === true && held.ino === inode ? { ...held, dev: held.dev + deviceDelta } : result;
  }) as typeof fs.fstatSync);
  try {
    resetReadStateCallCount();
    const first = readStateShared(dir);
    expect(readStateShared(dir)).toBe(first);
    deviceDelta = 1n;
    const second = readStateShared(dir);
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
    expect(readStateCallCount()).toBe(2);
  } finally {
    stat.mockRestore();
    fstat.mockRestore();
  }
});

test('a malformed replacement refuses rather than serving the last good reading', () => {
  const { dir, path } = fixture();
  expect(loadReadings(dir)[0]?.left).toBe(64);
  const before = statSync(path);
  writeFileSync(path, '!'.repeat(before.size));
  utimesSync(path, before.atime, before.mtime);
  expect(() => loadReadings(dir)).toThrow('not valid JSON');
});

test('a writer receives its own current mutable copy and leaves prior snapshots frozen', () => {
  const { dir } = fixture();
  const first = readStateShared(dir);
  expect(Object.isFrozen(first.budgets?.fixture)).toBe(true);
  updateState(dir, state => {
    expect(state).not.toBe(first);
    expect(Object.isFrozen(state)).toBe(false);
    state.budgets!.fixture!.left = 65;
  });
  expect(first.budgets?.fixture?.left).toBe(64);
  expect(loadReadings(dir)[0]?.left).toBe(65);
});

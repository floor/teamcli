// Virtual hosted passes: no pane, machine probe, sleep loop or real home is used.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWatch, type WatchSources } from '../src/commands/watch.ts';
import { unreadMachine } from '../src/watch/machine.ts';
import { hostedLoop } from './helpers/hosted-watch.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });

for (const [load, expected, cut] of [[null, 120, false], [2, 120, false], [3, 120, false], [6, 240, false], [12.5, 600, false], [6, 240, true]] as const) {
  test(`hosted ${cut ? 'cut' : 'complete'} pass load ${load ?? 'unread'}/core waits ${expected}s with matching health interval`, async () => {
    const base = mkdtempSync(join(tmpdir(), 'chores-load-pace-'));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));
    const root = join(base, 'repo');
    const home = join(base, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(home);
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: fixture
session: fixture
coordinator: lead
operator: lead
workspace:
  mode: shared
watch:
  interval: 120s
machine:
  load_start: 3
seats:
  - name: lead
    role: coordinator
    cli: antigravity
    vendor: test
    model: Test
    version: "1"
    launch: agy
`);
    const waits: number[] = [];
    const intervals: number[] = [];
    const sources: WatchSources = {
      live: () => ({ running: true, agents: [], workspaces: [], screens: {} }),
      ...(cut ? { liveAsync: async () => ({ live: { running: true, agents: [], workspaces: [], screens: {} }, cut: true, next: 0 }),
        loadPerCore: () => load } : {}),
      machine: () => ({ ...unreadMachine(), loadPerCore: cut ? null : load }),
      standing: () => ({ kind: 'none' }), readChecks: () => [],
      screen: () => { throw new Error('there is no pane to read'); }, status: () => null,
      foreground: () => null, processes: () => null,
      typeText: () => { throw new Error('a pacing scene must type nothing'); },
      pressEnter: () => false, sleep: async () => {}, notify: () => {},
      now: () => new Date('2026-12-15T00:00:00Z'), wait: async seconds => { waits.push(seconds); return false; },
      alive: () => true, pid: process.pid, home,
      hosted: hostedLoop({ paced: seconds => { intervals.push(seconds); } }),
    };
    const said: string[] = [];
    const code = await runWatch([], { cwd: root, env: {}, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false,
      stdout: text => { said.push(text); }, stderr: text => { said.push(text); } }, sources);
    expect(code, said.join('')).toBe(0);
    expect(waits).toEqual([expected]);
    expect(intervals.at(-1)).toBe(expected);
    if (load !== null && load > 3) expect(said.join('')).toContain('load');
    if (cut) expect(said.join('')).toContain('read pass ran out of');
  });
}

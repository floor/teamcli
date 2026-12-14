// Synthetic task footer from the reported layout. All host reads and keys are closures.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { serveWakeChild } from '../src/daemon/wake/child.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { listUnread } from '../src/mcp/inbox.ts';
import { readHistory } from '../src/send/history.ts';
import { dropMessage } from '../src/send/native.ts';
import { signRecord } from '../src/send/record.ts';
import { reserveWake, wakePath } from '../src/send/wake-marker.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { emptySession } from '../src/state.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { unreadMachine } from '../src/watch/machine.ts';
import { newMemory, pass } from '../src/watch/pass.ts';
import { readScreen } from '../src/watch/screen.ts';
import { wakeTryPath, wakeUnreadDrops } from '../src/watch/unread.ts';
import { fake, owner, quietNative, world } from './send-native-fixtures.ts';

const frame = (path: string) => readFileSync(new URL(`./fixtures/antigravity/${path}`, import.meta.url), 'utf8');
// The task count does not prove a running turn. The 1.5.30 cancel footer does.
const BACKGROUND = frame('background-task-neon-synthetic.txt').replace('? for shortcuts', 'esc to cancel');
const IDLE = frame('1.4.12/idle.txt');
const WORKING = frame('1.4.12/working-synthetic.txt');
const NOW = new Date('2026-12-14T03:47:00Z');
const LINE = 'Read the waiting build brief.';
const FAST = { settleMs: 1, pollMs: 1, verifyMs: 2, workingBoundMs: 2 };
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function pane(read: (prompted: boolean, waits: number) => string) {
  const keys: string[] = [];
  let prompted = false;
  let waits = 0;
  let clock = 0;
  const host: TypedWakeHost = {
    read: () => read(prompted, waits),
    prompt: (_pane, line) => { keys.push(line); prompted = true; return true; },
    type: (_pane, line) => { keys.push(line); return true; },
    enter: () => { keys.push('Enter'); return true; },
    key: (_pane, key) => { keys.push(key); return true; },
    wait: async ms => { waits++; clock += ms; },
  };
  return { host, keys, now: () => clock, waits: () => waits };
}

test('an agy cancel footer with a task reads working for status and the wake', () => {
  expect(readScreen('antigravity', BACKGROUND)).toMatchObject({ kind: 'working', background: true });
  expect(readSeatState({ cli: 'antigravity', name: 'agy', status: 'idle', screenText: BACKGROUND,
    unsentSince: undefined, now: NOW }).state).toBe('working: background');
  const noTasks = BACKGROUND.replace('1 task(s)', '0 task(s)').replace(/^  ● .*\n/m, '').replace(/─+\n\?/, '?');
  expect(readScreen('antigravity', IDLE).kind).toBe('idle');
  expect(readScreen('antigravity', `${BACKGROUND}\n${IDLE}`).kind).toBe('idle');
  expect(readScreen('antigravity', noTasks).kind).toBe('working');
});

test('a busy background task defers without keys or a claimed delivery, then a later idle turn can take the wake', async () => {
  const busy = pane(() => BACKGROUND);
  const result = await deliverTypedWake(busy.host, 'synthetic-pane', LINE, 'antigravity', { ...FAST, now: busy.now });
  expect(result).toMatchObject({ delivered: false, typed: false, tries: 0, deferred: true });
  expect(busy.keys).toEqual([]);
  expect(busy.waits()).toBeGreaterThan(0);
  const later = pane(prompted => prompted ? WORKING : IDLE);
  expect((await deliverTypedWake(later.host, 'synthetic-pane', LINE, 'antigravity', FAST)).delivered).toBe(true);
  expect(later.keys).toEqual([LINE]);
});

test('a task that ends during the bounded wait still needs two idle reads before one wake', async () => {
  const p = pane((prompted, waits) => prompted ? WORKING : waits > 0 ? IDLE : BACKGROUND);
  const result = await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'antigravity', { ...FAST, now: p.now });
  expect(result).toMatchObject({ delivered: true, typed: true, tries: 1 });
  expect(p.keys).toEqual([LINE]);
});

test('a task appearing between idle reads defers before any key', async () => {
  let reads = 0;
  const p = pane(() => reads++ === 0 ? IDLE : BACKGROUND);
  expect(await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'antigravity', FAST))
    .toMatchObject({ delivered: false, typed: false, tries: 0, deferred: true });
  expect(p.keys).toEqual([]);
});

test.each(['permission', 'question', 'trust'])('a real %s still refuses when its status footer includes running tasks', async kind => {
  const captured = frame(`1.4.2/${kind}.txt`);
  const raw = captured.includes('Gemini 4 Argon · medium')
    ? captured.replace(/(Gemini 4 Argon · medium)/, '$1 · 1 task(s) · /tasks')
    : `${captured}\nesc to cancel   Gemini 4 Neon · medium · 1 task(s) · /tasks\n`;
  expect(readScreen('antigravity', raw).kind).toBe(kind);
  const p = pane(() => raw);
  const result = await deliverTypedWake(p.host, 'synthetic-pane', LINE, 'antigravity', FAST);
  expect(result.delivered).toBe(false);
  expect(result).not.toHaveProperty('deferred');
  expect(p.keys).toEqual([]);
});

test('a send to a busy agy seat is queued durably rather than reported wake not taken', async () => {
  const w = world(null, [{ name: 'agy', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const p = pane(() => BACKGROUND);
  const host = fake(w, { agents: () => [{ name: 'agy', pane: 'synthetic-pane' }],
    native: { ...quietNative(), paneText: () => BACKGROUND }, typedWake: () => p.host,
    wakeVerifyMs: 2, wakePollMs: 1 });
  const io = owner(w.root);
  expect(await runSend(['agy', 'Work-Kind: build\nThe next build brief.'], io, host), io.err + io.out).toBe(0);
  expect(io.out).toContain('queued, not woken');
  expect(io.out).toContain('background task');
  expect(io.out + io.err).not.toContain('wake not taken');
  expect(p.keys).toEqual([]);
  expect(listUnread(join(w.dir, 'send-drops', 'acme', 'agy'), { root: w.root, session: 'acme', to: 'agy' }, w.home)).toHaveLength(1);
  const history = readHistory('acme', w.root, w.home);
  expect(history.ok && history.entries.at(-1)?.outcome).toBe('queued, not woken');
});

test('the watch creates no cant-work episode for unread mail while the background check runs', () => {
  const w = world(null, [{ name: 'agy', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const parsed = validateTeamFile(readFileSync(join(w.dir, 'team.yaml'), 'utf8'));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  const memory = newMemory();
  const state = emptySession();
  state.seats.agy = { stage: 'ready', pane: 'synthetic-pane', launched: { shell: 111, cli: [222] } };
  const result = pass({ team: parsed.team, watch: parsed.team.watch, state, memory,
    machine: unreadMachine(), now: NOW.getTime(), approval: [],
    live: { running: true, agents: [{ name: 'agy', agent: 'antigravity', pane: 'synthetic-pane', workspace: 'synthetic-space', status: 'idle', cwd: w.root }],
      workspaces: [], screens: { 'synthetic-pane': BACKGROUND } },
    processes: { 'synthetic-pane': { shell: 111, foreground: [222] } },
    mailbox: [{ id: 'synthetic-unread', to: 'agy', at: NOW.getTime() - 600_000, pane: 'synthetic-pane',
      status: 'idle', cli: 'antigravity', screen: BACKGROUND, served: true, wake: 'submitted' }],
  });
  expect(result.cantWork).toBeUndefined();
  expect(result.reports.some(report => report.key === 'cant-work:agy')).toBe(false);
  expect(memory.slots['seat-cant-work']).toEqual({});
});

function waitingDrop() {
  const w = world(null, [{ name: 'agy', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const id = '97bf7586-8291-422f-8d79-a7c2d851d320';
  const dropDir = join(w.dir, 'send-drops', 'acme', 'agy');
  const record = signRecord({ kind: 'message', id, to: 'agy', to_id: null, root: w.root, session: 'acme',
    at: new Date(NOW.getTime() - 11 * 60_000).toISOString(), body: 'Work-Kind: build\nThe next check.',
    from: 'owner', from_id: null, rule: 'the owner', thread: id }, w.home);
  dropMessage(dropDir, id, `${JSON.stringify(record)}\n`);
  const parsed = validateTeamFile(readFileSync(join(w.dir, 'team.yaml'), 'utf8'));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return { ...w, id, dropDir, team: parsed.team };
}

test('a busy task discovered during a watch retry spends no retry and is offered on the next idle turn', async () => {
  const w = waitingDrop();
  const p = pane(() => BACKGROUND);
  let busy = true;
  let calls = 0;
  const scene = () => ({ dir: w.dir, root: w.root, home: w.home, session: 'acme', team: w.team, ownPane: null, now: NOW,
    live: { running: true, agents: [{ name: 'agy', agent: 'agy', pane: 'synthetic-pane', workspace: 'synthetic-space', status: 'idle', cwd: null }], workspaces: [], screens: {} },
    say: () => {}, sources: { screen: () => IDLE, status: () => 'idle', typeText: () => false, pressEnter: () => false, sleep: async () => {},
      typedWake: async (_pane: string, line: string, cli: string) => {
        calls++;
        const next = busy ? p : pane(prompted => prompted ? WORKING : IDLE);
        return deliverTypedWake(next.host, 'synthetic-pane', line, cli, { ...FAST, now: next.now });
      } } });
  await wakeUnreadDrops(scene(), { unreadAfter: 600 });
  expect(calls).toBe(1);
  expect(existsSync(wakePath(w.dropDir, w.id))).toBe(false);
  expect(existsSync(wakeTryPath(w.dropDir, w.id))).toBe(false);
  expect(p.keys).toEqual([]);
  busy = false;
  await wakeUnreadDrops(scene(), { unreadAfter: 600 });
  expect(calls).toBe(2);
  expect(existsSync(wakePath(w.dropDir, w.id))).toBe(true);
});

test('the daemon wake child leaves a busy background task queued and returns its reservation', async () => {
  const w = waitingDrop();
  expect(reserveWake(wakePath(w.dropDir, w.id), { id: w.id, at: NOW.toISOString(), state: 'reserved' })).toBe(true);
  const p = pane(() => BACKGROUND);
  const result = await serveWakeChild({ version: 1, id: w.id, seat: 'agy', session: 'acme', cli: 'antigravity', line: LINE,
    dropPath: join(w.dropDir, w.id), dir: w.dir, root: w.root, project: 'acme', home: w.home, from: 'owner', body: 'The next check.', stagedAt: NOW.getTime() },
    { agents: () => [{ name: 'agy', pane: 'synthetic-pane' }], processes: () => null, wakeHost: () => p.host, now: () => NOW,
      walk: (host, pane, line, cli) => deliverTypedWake(host, pane, line, cli, { ...FAST, now: p.now }) });
  expect(result.outcome).toBe('queued');
  expect(existsSync(wakePath(w.dropDir, w.id))).toBe(false);
  expect(existsSync(join(w.dropDir, w.id))).toBe(true);
  expect(p.keys).toEqual([]);
  const history = readHistory('acme', w.root, w.home);
  expect(history.ok && history.entries.at(-1)?.outcome).toBe('queued, not woken');
});

// Neutralized coordinator-supplied 1.5.30 captures; no live CLI or pane is used.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readScreen, hasBackgroundWork } from '../src/watch/screen.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { runSend } from '../src/commands/send.ts';
import { emptySession } from '../src/state.ts';
import { newMemory, pass } from '../src/watch/pass.ts';
import { unreadMachine } from '../src/watch/machine.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { fake, owner, quietNative, world } from './send-native-fixtures.ts';

const frame = (name: string) => readFileSync(new URL(`./fixtures/antigravity/1.5.30/${name}.txt`, import.meta.url), 'utf8');
const samples = [
  ['idle-high', 'idle'], ['idle-medium', 'idle'], ['working-spinner', 'working'],
  ['working-plan', 'working'], ['idle-cron', 'idle'], ['idle-timer', 'idle'], ['working-task', 'working'],
] as const;
const PANE = 'fixture-pane';
const NOW = new Date('2026-12-14T09:00:00Z');
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function hostFor(before: string) {
  let submitted = false;
  let clock = 0;
  const prompts: string[] = [];
  const host: TypedWakeHost = {
    read: () => submitted ? frame('working-spinner') : before,
    prompt: (_pane, line) => { prompts.push(line); submitted = true; return true; },
    type: () => { throw new Error('an agent prompt must not paste'); },
    enter: () => { throw new Error('an agent prompt must not press Enter'); },
    key: () => { throw new Error('a footer read must not press a key'); },
    wait: async ms => { clock += ms; },
  };
  return { host, prompts, options: { now: () => clock, settleMs: 1, pollMs: 1, verifyMs: 2, workingBoundMs: 2 } };
}

for (const [name, kind] of samples) {
  test(`1.5.30 ${name} reads ${kind} for the screen and status`, () => {
    const text = frame(name);
    expect(readScreen('antigravity', text).kind).toBe(kind);
    const state = readSeatState({ cli: 'antigravity', name: 'worker', status: 'idle', screenText: text,
      unsentSince: undefined, now: NOW }).state;
    expect(state).toBe(kind === 'idle' ? 'ready' : name === 'working-task' ? 'working: background' : 'working');
    expect(hasBackgroundWork('antigravity', text)).toBe(name === 'working-task');
  });

  test(`1.5.30 ${name} ${kind === 'idle' ? 'takes one' : 'takes no'} guarded prompt`, async () => {
    const p = hostFor(frame(name));
    const result = await deliverTypedWake(p.host, PANE, 'Read the waiting message.', 'antigravity', p.options);
    expect(p.prompts).toHaveLength(kind === 'idle' ? 1 : 0);
    expect(result.delivered).toBe(kind === 'idle');
    if (name === 'working-task') expect(result.deferred).toBe(true);
  });
}

for (const name of ['idle-cron', 'idle-timer']) {
  test(`${name} with a draft or an extra composer row gets no prompt`, async () => {
    for (const suffix of [' a draft', '\n  other text']) {
      const p = hostFor(frame(name).replace(/^>$/m, `>${suffix}`));
      expect((await deliverTypedWake(p.host, PANE, 'Read the waiting message.', 'antigravity', p.options)).delivered).toBe(false);
      expect(p.prompts).toEqual([]);
    }
  });
}

test('a working task capture still raises no wake-not-taken episode', () => {
  const w = world(null, [{ name: 'worker', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error('synthetic team did not load');
  const state = emptySession();
  state.seats.worker = { stage: 'ready', pane: PANE, launched: { shell: 11, cli: [22] } };
  const result = pass({ team: loaded.team, watch: loaded.team.watch, state, memory: newMemory(),
    machine: unreadMachine(), now: NOW.getTime(), approval: [],
    live: { running: true, agents: [{ name: 'worker', agent: 'agy', pane: PANE, workspace: 'fixture-room', status: 'idle', cwd: w.root }],
      workspaces: [], screens: { [PANE]: frame('working-task') } },
    processes: { [PANE]: { shell: 11, foreground: [22] } },
    mailbox: [{ id: 'fixture-unread', to: 'worker', at: NOW.getTime(), pane: PANE, status: 'idle',
      cli: 'antigravity', screen: frame('working-task'), served: true, wake: 'submitted' }],
  });
  expect(result.cantWork).toBeUndefined();
  expect(result.reports.some(one => one.key === 'cant-work:worker')).toBe(false);
});

test('send preview and live send agree on the idle recurring-task route', async () => {
  const w = world(null, [{ name: 'worker', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const p = hostFor(frame('idle-cron'));
  const host = fake(w, { agents: () => [{ name: 'worker', pane: PANE, cli: 'agy' }],
    native: { ...quietNative(), paneText: () => frame('idle-cron') },
    processInfo: () => ({ shell: 11, foreground: [22] }), typedWake: () => p.host });
  const preview = owner(w.root);
  expect(await runSend(['worker', 'Synthetic work', '--dry-run'], preview, host), preview.err + preview.out).toBe(0);
  expect(preview.out).toContain('one trigger line');
  expect(p.prompts).toEqual([]);
  const live = owner(w.root);
  expect(await runSend(['worker', 'Synthetic work'], live, host), live.err + live.out).toBe(0);
  expect(p.prompts).toHaveLength(1);
});

for (const version of ['1.2.16', '1.3.5', '1.4.0', '1.4.1', '1.4.2']) {
  for (const kind of ['idle', 'working'] as const) {
    test(`the ${version} ${kind} capture keeps its reading`, () => {
      const text = readFileSync(new URL(`./fixtures/antigravity/${version}/${kind}.txt`, import.meta.url), 'utf8');
      expect(readScreen('antigravity', text).kind).toBe(kind);
    });
  }
}

// Neutralized coordinator-supplied 1.5.30 captures; no live CLI or pane is used.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readScreen, hasBackgroundWork, screenData } from '../src/watch/screen.ts';
import { loadScreen } from '../src/watch/screen-file.ts';
import { conditionOfRow, readSeatState } from '../src/status/state-reading.ts';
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
  ['idle-one-shot', 'idle'], ['idle-mixed-tasks', 'idle'], ['idle-tasks-footer-only', 'idle'],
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
    expect(state).toBe(name === 'idle-one-shot' || name === 'idle-mixed-tasks' ? 'waiting (1 task)'
      : kind === 'idle' ? 'ready' : name === 'working-task' ? 'working: background' : 'working');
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

test('waiting is a distinct status and machine condition, without changing the wake screen', () => {
  const text = frame('idle-one-shot').replace('1 task(s)', '2 task(s)')
    .replace('  ● [00:00:00] synthetic-check running', '  ● [00:00:00] synthetic-check running\n  ● [00:00:01] another-check running');
  const row = readSeatState({ cli: 'antigravity', name: 'worker', status: 'idle', screenText: text,
    unsentSince: undefined, now: NOW });
  expect(row.state).toBe('waiting (2 tasks)');
  expect(conditionOfRow(row).state).toBe('waiting');
  expect(row.screen.kind).toBe('idle');
  const zero = readSeatState({ cli: 'antigravity', name: 'worker', status: 'idle',
    screenText: frame('idle-high').replace('? for shortcuts', '? for shortcuts · 0 task(s)'), unsentSince: undefined, now: NOW });
  expect(zero.state).toBe('ready');
  const draft = readSeatState({ cli: 'antigravity', name: 'worker', status: 'idle',
    screenText: text.replace(/^>$/m, '> my draft'), unsentSince: undefined, now: NOW });
  expect(draft.state).toBe('draft ?');
});

test('only a declared current footer supplies a background count, not transcript text', () => {
  const text = frame('idle-one-shot');
  const data = screenData('antigravity')!;
  expect(readScreen({ ...data, backgroundTasks: undefined }, text)).toEqual({ kind: 'idle' });
  expect(readScreen(data, text)).toMatchObject({ kind: 'idle', backgroundTasks: 1 });
  expect(readScreen('antigravity', `${text}\n${frame('idle-high')}`)).toEqual({ kind: 'idle' });
  expect(readScreen('antigravity', text.replace('1 task(s)', '9007199254740992 task(s)'))).toEqual({ kind: 'idle' });
  const profile = readFileSync(new URL('../src/profiles/antigravity.yaml', import.meta.url), 'utf8');
  expect(() => loadScreen(profile.replace(/(background_tasks:\n\s+footer:).*/, "$1 'unanchored'"))).toThrow('whole footer');
});

test('recurring command rows and timer durations do not supply one-shot work', () => {
  for (const command of ['cron (every hour)', 'scheduled-check (every hour)', '1m timer', '10m timer']) {
    const text = frame('idle-one-shot').replace('synthetic-check running', `${command} running`);
    expect(readScreen('antigravity', text)).toEqual({ kind: 'idle' });
    expect(readSeatState({ cli: 'antigravity', name: 'worker', status: 'idle', screenText: text,
      unsentSince: undefined, now: NOW }).state).toBe('ready');
  }
});

for (const queued of [false, true]) {
  for (const waiting of [false, true]) {
    test(`${queued ? 'queue' : 'worker'} idle report excludes ${waiting ? 'background waiting' : 'no work'} correctly`, () => {
      const w = world(null, [{ name: 'worker', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
      cleanups.push(w.cleanup);
      const loaded = loadTeamFile(w.root, { home: w.home });
      if (!loaded.ok) throw new Error('synthetic team did not load');
      const team = { ...loaded.team, seats: loaded.team.seats.filter(seat => seat.name === 'lead' || seat.name === 'worker') };
      const state = emptySession();
      state.seats.worker = { stage: 'ready', pane: PANE, launched: { shell: 11, cli: [22] } };
      const memory = newMemory();
      const cycle = (now: number) => pass({ team, watch: team.watch, state, memory, machine: unreadMachine(), now, approval: [],
        ...(queued ? { queueDepths: { worker: 0 } } : {}),
        live: { running: true, agents: [{ name: 'worker', agent: 'agy', pane: PANE, workspace: 'fixture-room', status: 'idle', cwd: w.root }],
          workspaces: [], screens: { [PANE]: frame(waiting ? 'idle-one-shot' : 'idle-high') } },
        processes: { [PANE]: { shell: 11, foreground: [22] } },
      });
      cycle(NOW.getTime());
      const result = cycle(NOW.getTime() + team.watch.teamIdle * 1000);
      expect(result.reports.filter(report => report.key === (queued ? 'queue-idle' : 'team-idle'))).toHaveLength(waiting ? 0 : 1);
    });
  }
}

for (const name of ['idle-cron', 'idle-timer', 'idle-one-shot', 'idle-mixed-tasks', 'idle-tasks-footer-only']) {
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

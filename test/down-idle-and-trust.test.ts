// Synthetic transcriptions of supplied 2026-12-13 Codex frames; no live pane reads or keys.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDown, type DownLaunch, type DownSources } from '../src/commands/down.ts';
import { runApprove } from '../src/approve/command.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { readScreen, screenWord } from '../src/watch/screen.ts';
import { launchKind } from '../src/launch/execute.ts';
import { signalProblem } from '../src/launch/stop-guard.ts';
import { deliverTypedWake } from '../src/send/typed-wake.ts';
import { stopIoFor } from './helpers/stop-io.ts';
import { testIo } from './helpers.ts';

const trust = readFileSync(new URL('./fixtures/codex/synthetic-folder-trust.txt', import.meta.url), 'utf8');
const home = readFileSync(new URL('./fixtures/codex/synthetic-command-center-idle.txt', import.meta.url), 'utf8');
const busy = readFileSync(new URL('./fixtures/codex/0.161.0/working.txt', import.meta.url), 'utf8');
const draft = readFileSync(new URL('./fixtures/codex/0.161.0/unsent.txt', import.meta.url), 'utf8');
const cleanups: string[] = [];
afterEach(() => { for (const root of cleanups.splice(0)) rmSync(root, { recursive: true, force: true }); });
const NOW = new Date('2026-12-13T17:00:00Z');

async function world(frame: string, ignores?: readonly ('SIGTERM' | 'SIGKILL')[]) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'down-trust-home-'))); cleanups.push(base);
  const root = join(base, 'repo'), home = join(base, 'home'), dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true }); mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const file = join(dir, 'team.yaml');
  writeFileSync(file, `format: 1\nproject: acme\nsession: acme\ncoordinator: chief\noperator: chief\nworkspace:\n  mode: shared\nseats:\n  - name: chief\n    role: coordinator\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: '5.5'\n    launch: claude\n  - name: worker\n    role: builder\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: '6.2'\n    launch: codex -m gpt-6.2-sol\n`);
  updateState(dir, (s) => { const session = s.sessions.acme = emptySession(); session.seats.worker = { stage: 'ready', pane: 'pane', workspace: 'space', launched: { shell: 100, cli: [101] } }; });
  expect(await runApprove(['--file', file], testIo(root, { kind: 'owner' }), { home, now: () => NOW, ask: async () => '5', waiting: () => 'empty' })).toBe(0);
  let running = true, sessionRunning = true;
  const signals: string[] = [], closed: string[] = [], keys: string[] = [];
  const launch: DownLaunch = {
    typeText: () => { keys.push('text'); return false; }, sendKey: (_s, _p, key) => { keys.push(key); return false; }, pressEnter: () => { keys.push('enter'); return false; },
    agentPanes: () => running ? ['pane'] : [], closeWorkspace: (_s, name) => { closed.push(name); return true; },
    stopSession: () => { sessionRunning = false; return true; }, deleteSession: () => true, kill: () => false,
    stopIo: stopIoFor(dir, { running: () => running, end: () => { running = false; }, signals, ignores }, 'codex'), now: () => NOW, sleep: async () => {},
  };
  const sources: DownSources = {
    home, now: () => NOW, sessionRunning: () => sessionRunning, alive: () => false, launch,
    agents: () => running ? [{ name: 'worker', pane: 'pane', workspace: 'space', agent: 'codex', status: 'blocked', cwd: root }] : [],
    screen: () => readScreen('codex', frame), screenText: () => frame, status: () => 'blocked',
    foreground: () => running ? ['codex'] : ['zsh'], processes: () => ({ shell: 100, foreground: running ? [100, 101] : [100] }),
  };
  const run = async (scoped: boolean) => { const io = testIo(root, { kind: 'owner' }); const code = await runDown([...(scoped ? ['worker'] : []), '--file', file, '--json'], io, sources); return { code, out: io.out, err: io.err }; };
  return { dir, sources, signals, closed, keys, run };
}

test('the trust capture is recognized, while the command center is a distinct idle home without a composer', () => {
  expect(readScreen('codex', trust).kind).toBe('trust');
  expect(readScreen('codex', home).kind).toBe('home');
  expect(screenWord(readScreen('codex', home))).toBe('idle');
  expect(launchKind(readScreen('codex', home).kind)).toBe('unknown');
});

for (const [label, frame] of [['trust', trust], ['home', home]] as const) {
  for (const scoped of [false, true]) test(`${scoped ? 'one-seat' : 'whole-team'} down ends the ${label} with SIGTERM and no keys`, async () => {
    const w = await world(frame); const ran = await w.run(scoped);
    expect(ran.code, ran.err || ran.out).toBe(0); expect(w.signals, ran.out).toEqual(['101:SIGTERM']);
    expect(w.closed).toEqual(['space']); expect(w.keys).toEqual([]);
    expect(readState(w.dir).sessions.acme?.seats.worker).toBeUndefined();
  });
  test(`a ${label} that changes to a draft before the signal stays untouched`, async () => {
    const w = await world(frame); w.sources.screenText = () => draft;
    await w.run(false); expect(w.signals).toEqual([]); expect(w.keys).toEqual([]);
    expect(readState(w.dir).sessions.acme?.seats.worker).toBeDefined();
  });
  test(`a typed wake sends no text or keys into ${label}`, async () => {
    const sent: string[] = [];
    const ran = await deliverTypedWake({ read: () => frame, type: (_p, text) => { sent.push(text); return true; }, enter: () => { sent.push('enter'); return true; }, key: (_p, key) => { sent.push(key); return true; }, wait: async () => {} }, 'pane', 'read the inbox', 'codex');
    expect(ran.delivered).toBe(false); expect(sent).toEqual([]);
  });
}

test('partial, working and draft screens never gain a home-screen signal proof', () => {
  const seat = { seat: 'worker', cli: 'codex', pane: 'pane', workspace: 'space' };
  for (const frame of [home.replace('enter open  n new', ''), home.replace('  ? help', 'owner draft\n  ? help'), busy + '\n' + home, home + '\n' + busy, home + '\n' + draft]) {
    expect(readScreen('codex', frame).kind).not.toBe('home');
    expect(signalProblem('SIGTERM', seat, { agents: () => [{ name: 'worker', pane: 'pane', workspace: 'space', agent: 'codex', status: 'idle', cwd: null }], screen: () => frame, status: () => 'idle' })).not.toBeNull();
  }
});

test('the home frame never overrides a working host or a foreign conversation', () => {
  const seat = { seat: 'worker', cli: 'codex', pane: 'pane', workspace: 'space', conversation: 'ours' };
  for (const entry of [{ status: 'working', session: 'ours' }, { status: 'idle', session: 'foreign' }]) {
    expect(signalProblem('SIGTERM', seat, { agents: () => [{ name: 'worker', pane: 'pane', workspace: 'space', agent: 'codex', cwd: null, ...entry }], screen: () => home })).not.toBeNull();
  }
});

for (const [label, frame] of [['trust', trust], ['home', home]] as const) {
  test(`a proven unnamed ${label} pane can also be stopped without a key`, async () => {
    const w = await world(frame); const agents = w.sources.agents;
    w.sources.agents = (session) => agents(session)!.map((agent) => ({ ...agent, name: null }));
    const ran = await w.run(true);
    expect(ran.code, ran.err || ran.out).toBe(0); expect(w.signals).toEqual(['101:SIGTERM']); expect(w.keys).toEqual([]);
  });
  test(`a stable ${label} frame admits signal escalation without any key`, async () => {
    const w = await world(frame, ['SIGTERM']);
    const ran = await w.run(false);
    expect(ran.code, ran.err || ran.out).toBe(0); expect(w.signals).toEqual(['101:SIGTERM', '101:SIGKILL']); expect(w.keys).toEqual([]);
  });
}

test('a home frame that changes to working after SIGTERM receives no SIGKILL', async () => {
  const w = await world(home, ['SIGTERM']);
  w.sources.screenText = () => w.signals.length === 0 ? home : busy;
  await w.run(false);
  expect(w.signals).toEqual(['101:SIGTERM']); expect(w.keys).toEqual([]);
  expect(readState(w.dir).sessions.acme?.seats.worker).toBeDefined();
});

test('other seats listed as working in the home do not turn this CLI home into a running turn', () => {
  const otherWork = home.replace('Working 0', 'Working 1').replace('Inactive 3', 'Inactive 2');
  expect(readScreen('codex', otherWork).kind).toBe('home');
  expect(signalProblem('SIGTERM', { seat: 'worker', cli: 'codex', pane: 'pane', workspace: 'space' }, {
    agents: () => [{ name: 'worker', pane: 'pane', workspace: 'space', agent: 'codex', status: 'idle', cwd: null }],
    screen: () => otherWork,
  })).toBeNull();
});

import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runDown, type DownLaunch, type DownSources } from '../src/commands/down.ts';
import { getTeam, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { claudeBox, gitEnv, testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const QUESTION = readFileSync(new URL('./fixtures/claude-code/2.1.302/question.txt', import.meta.url), 'utf8');
const PERMISSION = readFileSync(new URL('./fixtures/claude-code/2.1.346/permission-bash.txt', import.meta.url), 'utf8');
const NOW = new Date('2026-12-13T23:20:00Z');
const SESSION = 'synthetic-down'; const PANE = 'synthetic-worker-pane'; const SPACE = 'synthetic-worker-space';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function world(kind: 'question' | 'permission' | 'idle' | 'unsent' | 'unknown' = 'question', named = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'down-seat-blocked-'))); dirs.push(base);
  const home = join(base, 'home'); const root = join(base, 'repo'); const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true }); mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnv() });
  const file = join(dir, 'team.yaml');
  writeFileSync(file, `format: 1
project: synthetic-down
session: ${SESSION}
coordinator: chief
operator: chief
workspace:
  mode: shared
seats:
  - name: chief
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`);
  upsertTeam(home, teamIdOf(root), { project: 'synthetic-down', root, session: SESSION, lifecycle: 'running' });
  updateState(dir, state => {
    const current = state.sessions[SESSION] = emptySession();
    current.seats.chief = { stage: 'ready', pane: 'synthetic-chief-pane', workspace: 'synthetic-chief-space' };
    current.seats.worker = { stage: 'launched', pane: PANE, workspace: SPACE, launched: { shell: 100, cli: [101] },
      waiting: { state: 'waiting-owner', classification: 'question' } };
  });
  let frame = kind === 'question' ? QUESTION : kind === 'permission' ? PERMISSION : kind === 'unknown' ? 'synthetic unreadable frame' : claudeBox(kind === 'unsent' ? 'unfinished synthetic draft' : '');
  let clock = NOW.getTime(); let status = 'idle'; let ended = false; let workingThenQuestion = false;
  const closed: string[] = []; const signals: string[] = []; const input: string[] = [];
  const neverInput = () => { input.push('input'); throw new Error('down never answers or types into a dialog'); };
  const launch: DownLaunch = {
    typeText: neverInput, sendKey: neverInput, pressEnter: neverInput,
    agentPanes: () => ended ? [] : [PANE],
    closeWorkspace: (_session, workspace) => { closed.push(workspace); return true; },
    stopSession: () => { throw new Error('a seat stop must not stop the session'); },
    deleteSession: () => { throw new Error('a seat stop must not delete the session'); },
    kill: () => { throw new Error('a seat stop must not stop shared services'); },
    stopIo: stopIoFor(dir, { running: () => !ended, end: () => { ended = true; }, signals }),
    now: () => new Date(clock), sleep: async () => {},
  };
  const sources: DownSources = {
    home, launch, now: () => new Date(clock), sessionRunning: () => true, alive: () => false,
    agents: () => ended ? [] : [{ name: named ? 'worker' : null, agent: 'claude', pane: PANE, workspace: SPACE, status, cwd: root }],
    screen: () => readScreen('claude-code', frame), screenText: () => frame, status: () => status,
    foreground: () => ended ? ['zsh'] : ['claude'], processes: () => ({ shell: 100, foreground: ended ? [100] : [101] }),
    sleep: async ms => { clock += ms; if (workingThenQuestion) { status = 'idle'; frame = QUESTION; } },
  };
  const run = async (dry: boolean, json = false, caller: Caller = { kind: 'owner' }, extra: string[] = []) => {
    const io = testIo(root, caller); const code = await runDown(['worker', ...(dry ? ['--dry-run'] : []), ...(json ? ['--json'] : []), ...extra], io, sources);
    return { code, out: io.out, err: io.err };
  };
  return { home, root, dir, file, sources, run, closed, signals, input,
    working: (wait = false) => { status = 'working'; workingThenQuestion = wait; frame = claudeBox(''); } };
}

for (const json of [false, true]) test(`dry and live refuse the same unnamed question dialog (${json ? 'JSON' : 'text'}) without any effect`, async () => {
  expect(readScreen('claude-code', QUESTION).kind).toBe('question');
  const w = world(); const state = readState(w.dir); const file = readFileSync(w.file, 'utf8');
  const dry = await w.run(true, json); const live = await w.run(false, json);
  expect(dry.code).toBe(1); expect(live.code).toBe(1);
  if (json) {
    expect(JSON.parse(dry.out).error).toEqual(JSON.parse(live.out).error);
    expect(JSON.parse(dry.out).error.id).toBe('down.held');
  } else { expect(dry.err).toBe(live.err); expect(dry.out).toBe(''); }
  const output = dry.out + dry.err;
  expect(output).toContain('blocked'); expect(output).toContain('question');
  expect(output).toContain('owner'); expect(output).toContain('team down worker --abandon');
  expect(output).not.toContain('would stop'); expect(output).not.toContain('team restart');
  expect(w.closed).toEqual([]); expect(w.signals).toEqual([]); expect(w.input).toEqual([]);
  expect(readState(w.dir)).toEqual(state); expect(readFileSync(w.file, 'utf8')).toBe(file);
  expect(getTeam(w.home, teamIdOf(w.root))?.lifecycle).toBe('running');
});

test('a lead gets the same blocked refusal and the owner-only recovery decision', async () => {
  const w = world(); const caller: Caller = { kind: 'seat', name: 'chief', pane: 'synthetic-chief-pane', session: SESSION };
  const dry = await w.run(true, true, caller); const live = await w.run(false, true, caller);
  expect(dry.code).toBe(1); expect(live.code).toBe(1);
  expect(JSON.parse(dry.out).error).toEqual(JSON.parse(live.out).error);
  expect(JSON.parse(dry.out).error.message).toContain('only the owner');
  expect(w.closed).toEqual([]); expect(w.signals).toEqual([]); expect(w.input).toEqual([]);
});

for (const kind of ['unsent', 'unknown', 'working'] as const) test(`dry and live share the ${kind} refusal`, async () => {
  const w = world(kind === 'working' ? 'idle' : kind); if (kind === 'working') w.working();
  const dry = await w.run(true, true); const live = await w.run(false, true);
  expect(dry.code).toBe(1); expect(live.code).toBe(1);
  expect(JSON.parse(dry.out).error).toEqual(JSON.parse(live.out).error);
  expect(w.closed).toEqual([]); expect(w.signals).toEqual([]); expect(w.input).toEqual([]);
});

test('--wait re-reads into the same question refusal without acting', async () => {
  const errors: unknown[] = [];
  for (const dry of [true, false]) {
    const w = world('idle'); w.working(true); const result = await w.run(dry, true, { kind: 'owner' }, ['--wait']);
    expect(result.code).toBe(1); errors.push(JSON.parse(result.out).error);
    expect(w.closed).toEqual([]); expect(w.signals).toEqual([]); expect(w.input).toEqual([]);
  }
  expect(errors[0]).toEqual(errors[1]);
});

test('dry-run also predicts a partial record and an unproved unnamed launch refusal', async () => {
  for (const fault of ['workspace', 'identity']) {
    const w = world('idle');
    updateState(w.dir, state => { const held = state.sessions[SESSION]!.seats.worker!; if (fault === 'workspace') delete held.workspace; else delete held.launched; });
    const dry = await w.run(true, true); const live = await w.run(false, true);
    expect(dry.code).toBe(1); expect(live.code).toBe(1); expect(JSON.parse(dry.out).error).toEqual(JSON.parse(live.out).error);
    expect(w.signals).toEqual([]); expect(w.closed).toEqual([]); expect(w.input).toEqual([]);
  }
});

for (const named of [false, true]) test(`an idle ${named ? 'named' : 'proved unnamed'} seat keeps its admitted stop`, async () => {
  const w = world('idle', named); const before = readState(w.dir);
  expect((await w.run(true)).code).toBe(0); expect(readState(w.dir)).toEqual(before);
  expect(w.signals).toEqual([]); expect(w.closed).toEqual([]);
  const live = await w.run(false); expect(live.code, live.out + live.err).toBe(0);
  expect(w.closed).toEqual([SPACE]); expect(w.signals).toEqual(['101:SIGTERM']); expect(w.input).toEqual([]);
});

test('the existing abandon option stays owner-only and its dry-run never acts', async () => {
  const w = world(); const caller: Caller = { kind: 'seat', name: 'chief', pane: 'synthetic-chief-pane', session: SESSION };
  for (const dry of [true, false]) {
    const result = await w.run(dry, true, caller, ['--abandon']);
    expect(result.code).toBe(1); expect(JSON.parse(result.out).error.id).toBe('down.abandon');
  }
  expect((await w.run(true, false, { kind: 'owner' }, ['--abandon'])).code).toBe(0);
  expect(w.signals).toEqual([]); expect(w.closed).toEqual([]); expect(w.input).toEqual([]);
});

test('an already-admitted permission-dialog stop stays admitted, with no dialog input', async () => {
  expect(readScreen('claude-code', PERMISSION).kind).toBe('permission');
  const w = world('permission');
  expect((await w.run(true)).code).toBe(0); expect(w.signals).toEqual([]); expect(w.closed).toEqual([]);
  const live = await w.run(false); expect(live.code, live.out + live.err).toBe(0);
  expect(w.signals).toEqual(['101:SIGTERM']); expect(w.closed).toEqual([SPACE]); expect(w.input).toEqual([]);
});

test('the live executor still refuses a question appearing after the eligibility reading', async () => {
  const w = world('idle');
  w.sources.screenText = () => QUESTION;
  const live = await w.run(false);
  expect(live.code).toBe(1); expect(w.signals).toEqual([]); expect(w.closed).toEqual([]); expect(w.input).toEqual([]);
});

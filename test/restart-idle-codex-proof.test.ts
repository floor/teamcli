import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSeat, performRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Seat, TeamFile } from '../src/file/types.ts';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { emptySession, readState, updateState, type SeatState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { testIo } from './helpers.ts';

const IDLE = readFileSync(new URL('./fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8');
const SHELL_BIRTH = 1_700_000_000_000;
const CLI_BIRTH = SHELL_BIRTH + 1_000;
const CWD = '/synthetic/worktrees/operator';
const seat = {
  name: 'operator', label: 'operator', role: 'operator', cli: 'codex', vendor: 'openai',
  model: 'GPT Sol', version: '6.1', display: 'GPT Sol 6.1', launch: 'codex', cwd: CWD,
} as Seat;

function scene() {
  const record: SeatState = {
    stage: 'launched', cli: 'codex', pane: 'pane-operator', workspace: 'workspace-operator',
    pane_shell: 100, pane_shell_start: SHELL_BIRTH, start_cwd: CWD,
    // The failed launch has an endpoint, but no recorded CLI identity or bound conversation.
    presence_binding: 'prs_0123456789ab',
    codex_endpoint: {
      url: 'unix:///synthetic/endpoint.sock', binding: 'prs_0123456789ab', pid: 900,
      started_at: new Date(CLI_BIRTH).toISOString(),
    },
  };
  const state = {
    process: { shell: 100, foreground: [200] } as PaneProcesses | null,
    agents: [{ name: 'operator', agent: 'codex', pane: 'pane-operator', workspace: 'workspace-operator', status: 'idle', cwd: CWD }] as HerdrAgent[],
    records: { operator: record } as Record<string, SeatState>,
    frame: IDLE,
    panes: ['pane-operator'] as string[] | null,
    birth: SHELL_BIRTH as number | null,
    competitor: { shell: 300, foreground: [400] } as PaneProcesses | null,
    reads: 0,
    effects: [] as string[],
    afterRead: undefined as (() => void) | undefined,
  };
  const effect = (name: string) => () => { state.effects.push(name); throw new Error(`unexpected ${name}`); };
  const processes = (_session: string, pane: string) => {
    if (pane !== 'pane-operator') return state.competitor;
    state.reads++;
    if (state.reads === 2) state.afterRead?.();
    return state.process;
  };
  const sources = {
    home: '/synthetic/home',
    processes,
    foreground: () => ['codex'],
    foregroundCwd: () => CWD,
    screen: () => readScreen('codex', state.frame, { cwd: CWD, home: '/synthetic/home' }),
    screenText: () => state.frame,
    upLaunch: {
      workspacePanes: () => state.panes,
      processInfo: processes,
      processStartOf: (pid: number) => pid === 100 ? state.birth : pid === 200 ? CLI_BIRTH : null,
      paneCwd: () => CWD,
      paneText: () => state.frame,
      sendText: effect('type'), sendKey: effect('key'), closeWorkspace: effect('close'), kill: effect('signal'),
    },
  } as unknown as RestartSources;
  const inspect = () => inspectSeat('/synthetic', 'demo', seat.name, seat, record, state.agents, false, false,
    sources, false, true, undefined, state.records);
  const refusal = () => {
    const result = inspect();
    expect(result.kind).toBe('busy');
    expect(state.effects).toEqual([]);
    if (result.kind !== 'busy') throw new Error(`unexpected ${result.kind}`);
    expect(result.message).toContain('left as it is');
    expect(result.message).toContain('team restart operator');
    return result.message;
  };
  return { state, record, sources, inspect, refusal };
}

describe('restart proof for an idle Codex with an incomplete launch record', () => {
  test('an idle prompt cannot substitute for the missing launch PID identity', () => {
    const { state, refusal } = scene();
    expect(readScreen('codex', state.frame, { cwd: CWD }).kind).toBe('idle');
    const message = refusal();
    expect(message).toContain('pane-operator');
    expect(message).toContain('no CLI process identity was recorded at launch');
    expect(message).toContain('exit the CLI by hand');
    expect(message).not.toContain('or a competing pane');
  });

  test('the restart sequence returns the precise refusal before any preflight, stop or launch', async () => {
    const base = mkdtempSync(join(tmpdir(), 'restart-proof-'));
    try {
      const { state, record, sources } = scene();
      const home = join(base, 'home');
      const dir = join(base, 'project', '.agents');
      mkdirSync(home);
      mkdirSync(dir, { recursive: true });
      updateState(dir, (file) => { file.sessions.demo = { ...emptySession(), seats: { operator: record } }; });
      const before = readState(dir);
      const fail = () => { state.effects.push('preflight or stop'); throw new Error('an unproved pane must not reach preflight or stop'); };
      sources.home = home;
      sources.now = () => new Date(CLI_BIRTH);
      sources.doctor = new Proxy({}, { get: fail }) as RestartSources['doctor'];
      sources.launch = new Proxy({}, { get: fail }) as RestartSources['launch'];
      const result = await performRestart({
        out: testIo(join(base, 'project'), { kind: 'owner' }), json: false, notes: [],
        root: join(base, 'project'), home, dir, path: join(dir, 'team.yaml'), launchFile: join(dir, 'team.yaml'),
        team: { project: 'demo', session: 'demo', seats: [seat] } as TeamFile,
        session: 'demo', name: seat.name, declared: seat, recorded: record, agents: state.agents,
        abandon: false, owner: true, callerText: 'owner',
        standing: { kind: 'none' }, ceilings: { seats: 1, temporary: 0, vendors: {} },
        dev: { on: false, by: null, governed: false, ignored: false, expired: null, refusals: [] }, devFolded: false,
        command: 'restart', endReason: 'restart', dry: false, now: () => new Date(CLI_BIRTH), sources,
      });
      expect(result.kind).toBe('busy');
      if (result.kind === 'busy') expect(result.message).toContain('no CLI process identity was recorded at launch');
      expect(state.effects).toEqual([]);
      expect(readState(dir)).toEqual(before);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('a complete recorded launch still proves the same idle Codex pane', () => {
    const { state, record, inspect } = scene();
    record.launched = { shell: 100, cli: [200], cli_start: [CLI_BIRTH] };
    const result = inspect();
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') expect(result.agent?.pane).toBe('pane-operator');
    expect(state.effects).toEqual([]);
  });

  test('the original shell-only recovery remains available after the owner exits Codex', () => {
    const { state, inspect } = scene();
    state.process = { shell: 100, foreground: [100], foregroundNames: ['zsh'] };
    state.frame = `${CWD}\n❯\n`;
    const result = inspect();
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') expect(result.deadShell?.pane).toBe('pane-operator');
    expect(state.reads).toBeGreaterThanOrEqual(2);
    expect(state.effects).toEqual([]);
  });

  test('a competing named pane is identified separately from the launch shell', () => {
    const { state, refusal } = scene();
    state.agents.push({ name: 'operator', agent: 'codex', pane: 'pane-other', workspace: 'workspace-other', status: 'idle', cwd: CWD });
    const message = refusal();
    expect(message).toContain('pane-other');
    expect(message).toContain('also named operator');
    expect(message).not.toContain('no CLI process identity was recorded at launch');
  });

  test('another seat owning the recorded pane is named without touching it', () => {
    const { state, refusal } = scene();
    state.records.other = { stage: 'ready', pane: 'pane-operator' };
    expect(refusal()).toContain('also recorded by seat other');
  });

  test('unreadable pane processes have their own repair sentence', () => {
    const { state, refusal } = scene();
    state.process = null;
    expect(refusal()).toContain('process information for pane-operator could not be read');
  });

  test('a replaced shell and a reused shell PID are distinguished', () => {
    const replaced = scene();
    replaced.state.process = { shell: 101, foreground: [200] };
    expect(replaced.refusal()).toContain('shell changed from 100 to 101');
    const reused = scene();
    reused.state.birth = SHELL_BIRTH + 10_000;
    expect(reused.refusal()).toContain('shell 100 no longer has its recorded start time');
  });

  test('another agent on the pane and a changed workspace are identified', () => {
    const foreign = scene();
    foreign.state.agents[0]!.name = 'other';
    expect(foreign.refusal()).toContain('pane-operator is named other by the terminal host');
    const moved = scene();
    moved.state.agents[0]!.workspace = 'workspace-other';
    expect(moved.refusal()).toContain('no longer in recorded workspace workspace-operator');
  });

  test('an unreadable or shared workspace cannot be treated as an owned single pane', () => {
    const unreadable = scene();
    unreadable.state.panes = null;
    expect(unreadable.refusal()).toContain('panes of recorded workspace workspace-operator could not be read');
    const shared = scene();
    shared.state.panes!.push('pane-other');
    expect(shared.refusal()).toContain('workspace-operator does not contain only pane-operator');
  });

  test('an unreadable competing pane is never dropped from the ownership proof', () => {
    const { state, refusal } = scene();
    state.agents.push({ name: 'operator', agent: 'codex', pane: 'pane-other', workspace: 'workspace-other', status: 'idle', cwd: CWD });
    state.competitor = null;
    expect(refusal()).toContain('pane-other is also named operator, and its process information could not be read');
  });

  test('the empty-shell proof is re-read and refuses a process that appears during the screen read', () => {
    const { state, refusal } = scene();
    state.process = { shell: 100, foreground: [100], foregroundNames: ['zsh'] };
    state.frame = `${CWD}\n❯\n`;
    state.afterRead = () => { state.process = { shell: 100, foreground: [200] }; };
    expect(refusal()).toContain('no CLI process identity was recorded at launch');
    expect(state.reads).toBe(2);
  });

  test('an unreadable shell birth is never accepted as a matching generation', () => {
    const { state, refusal } = scene();
    state.birth = null;
    expect(refusal()).toContain('start time of shell 100 in pane-operator could not be read');
  });
});

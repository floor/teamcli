// Independent cross-lab coverage for a resumed seat on its managed Codex endpoint. The scenes
// here drive the product's own resume carry (`withResume`) through the launch seam, and a whole
// `team restart` through its injected reads, rather than reusing the branch author's scenes.
//
// What they pin:
// - the endpoint is started from the *resumed* command, so the line's `-a`/`-s` reach it as
//   config even when the attach sheds them from the TUI line;
// - a restart whose live pane runs another conversation never puts the recorded thread on a
//   launch line, and a second live agent of the seat's name is refused before any effect;
// - a registry record that ran another CLI is never a resume source.
// Every pane, socket and home is synthetic; no live pane session or CLI home is read.
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DownLaunch } from '../../src/commands/down.ts';
import { runConfig } from '../../src/commands/config.ts';
import { runRestart, type RestartSources } from '../../src/commands/restart.ts';
import type { Launch } from '../../src/commands/up.ts';
import type { DoctorSources } from '../../src/commands/doctor.ts';
import { executePlan, type Host } from '../../src/launch/execute.ts';
import { relaySocket, turnAttachmentMatches } from '../../src/launch/codex-live-effort.ts';
import type { SeatState } from '../../src/state.ts';
import type { Step } from '../../src/launch/plan.ts';
import { withResume } from '../../src/profiles/profile.ts';
import { findAgent, registerAgent } from '../../src/registry/agents.ts';
import { recordedSeatSession } from '../../src/registry/resume.ts';
import { teamIdOf, upsertTeam } from '../../src/registry/teams.ts';
import { readState, updateState } from '../../src/state.ts';
import { emptySession } from '../../src/state.ts';
import { gitEnv, testIo } from '../helpers.ts';
import { stopIoFor } from '../helpers/stop-io.ts';

const NOW = new Date('2026-10-31T09:00:00Z');
const STATE_DIR = '/tmp/acme/.agents';
const ENDPOINT_URL = 'unix:///tmp/acme/endpoint.sock';
// The seat's own line: permissions and one config pair the endpoint must keep even though the
// attached TUI sheds the permission words.
const LINE = 'codex -m gpt-6.1-sol -a never -s danger-full-access -c model_reasoning_effort=high';
const RECORDED = '01a207cc-cb97-7f40-aefb-720ca41a420e';
// The recorded thread, selected by the product's own resume carry.
const RESUMED = withResume('codex', LINE, RECORDED) as string;

const IDLE = readFileSync(new URL('../fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8')
  .replace('gpt-5.6-terra', 'gpt-6.1-sol')
  .replace('GPT-5.6-Terra', 'GPT-6.1-Sol');

describe('the launch seam starts the endpoint from the resumed command', () => {
  type Seen = { dir: string; session: string; seat: string; cwd?: string; config?: string[]; pane?: string };

  function launchSteps(command = RESUMED, effort?: string): Step[] {
    return [
      {
        kind: 'run',
        argv: [],
        do: {
          do: 'launch',
          seat: 'coder',
          label: 'coder',
          command,
          pane: 'p1',
          cli: 'codex',
          cwd: '/seat/folder',
          codexEndpoint: { dir: STATE_DIR, ...(effort === undefined ? {} : { effort }) },
        },
      },
      { kind: 'skip', text: 'ready', do: { do: 'record', seat: 'coder', record: { kind: 'ready' } } },
    ];
  }

  test('preloads the saved effort for the selected thread before attaching the pane', async () => {
    const calls: string[] = [];
    const savedLine = LINE.replace('effort=high', 'effort=medium');
    const resumed = withResume('codex', savedLine, RECORDED) as string;
    const host = hostOf(calls, [], []);
    host.resumeCodexEffort = async (input) => {
      expect(input).toEqual({ url: ENDPOINT_URL, threadId: RECORDED, effort: 'medium', model: 'gpt-6.1-sol', cwd: '/seat/folder' });
      calls.push('resume');
      return null;
    };
    await executePlan(launchSteps(resumed, 'medium'), 'acme', host);
    expect(calls.map((call) => call.split(':')[0])).toEqual(['managed', 'resume', 'paneRun']);
    calls.length = 0;
    await executePlan(launchSteps(savedLine, 'medium'), 'acme', host);
    expect(calls.map((call) => call.split(':')[0])).toEqual(['managed', 'paneRun']);
  });

  function hostOf(calls: string[], said: string[], seen: Seen[]): Host {
    return {
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace: () => ({ pane: 'p1', workspace: 'w1' }),
      paneRun: (_session, _pane, command) => {
        calls.push(`paneRun:${command}`);
        return true;
      },
      managedCodexEndpoint: async (input: Seen) => {
        seen.push(input);
        calls.push('managed');
        return { kind: 'up', url: ENDPOINT_URL, started: true };
      },
      stopManagedCodexEndpoint: () => ({ stopped: true }),
      typeLine: () => false,
      renameAgent: () => true,
      closeWorkspace: () => true,
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      classify: () => 'idle',
      sleep: async () => {},
      now: () => 0,
      allow: () => null,
      record: () => {},
      running: () => {},
      drop: () => {},
      say: (line) => { said.push(line); },
      log: () => {},
    };
  }

  test.each(['relay', 'direct', 'refused'] as const)('only a submitted relay launch can record the foreground attachment (%s)', async (mode) => {
    const binding = 'prs_0123456789ab';
    const attachUrl = `unix://${relaySocket(ENDPOINT_URL)}`;
    const state: SeatState = {
      stage: 'launched', presence_binding: binding,
      codex_endpoint: { binding, url: ENDPOINT_URL, pid: 800, started_at: NOW.toISOString() },
      codex_turn_relay: { binding, pid: 801, birth: 900 },
    };
    const host = hostOf([], [], []);
    host.managedCodexEndpoint = async () => ({ kind: 'up', url: ENDPOINT_URL, started: true, ...(mode === 'direct' ? {} : { attachUrl }) });
    host.paneRun = () => mode !== 'refused';
    host.seatStates = () => ({ coder: state });
    host.processInfo = () => ({ shell: 21, foreground: [22] });
    host.processStartOf = (pid) => pid * 100;
    host.foreground = () => ['codex'];
    host.record = (_seat, patch) => {
      const { waiting: _waiting, effort: _effort, ...rest } = patch;
      Object.assign(state, rest);
    };
    const steps = launchSteps();
    steps.splice(1, 0, {
      kind: 'wait', text: 'wait for the prompt',
      do: { do: 'idle', seat: 'coder', label: 'coder', cli: 'codex', seconds: 1, pane: 'p1', command: RESUMED, repairLine: 'restart the seat' },
    });
    await executePlan(steps, 'acme', host);
    expect(turnAttachmentMatches(state)).toBe(mode === 'relay');
    if (mode === 'relay') {
      expect(turnAttachmentMatches({ ...state, pane: 'p2' })).toBe(false);
      expect(turnAttachmentMatches({ ...state, launched: { shell: 21, cli: [22], cli_start: [2201] } })).toBe(false);
      expect(turnAttachmentMatches({ ...state, codex_turn_relay: { binding, pid: 801, birth: 901 } })).toBe(false);
    }
  });

  test('the resumed line keeps its thread, and its permissions are the endpoint config', async () => {
    const calls: string[] = [];
    const said: string[] = [];
    const seen: Seen[] = [];
    await executePlan(launchSteps(), 'acme', hostOf(calls, said, seen));

    // The resume is carried by the product, not typed here.
    expect(RESUMED).toBe(`${LINE} resume ${RECORDED}`);
    // The endpoint is configured from the command whose thread is being resumed: the -a/-s
    // words the attached TUI cannot take are present here as their config keys, and the
    // remaining config pair rides along.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.config).toEqual([
      '-c', 'approval_policy="never"',
      '-c', 'sandbox_mode="danger-full-access"',
      '-c', 'model_reasoning_effort=high',
      // The profile's computer- and browser-use pins close the endpoint's config.
    ]);
    // And the line the pane runs selects that same thread with the permission flags shed.
    expect(calls).toEqual([
      'managed',
      `paneRun:codex -m gpt-6.1-sol -c model_reasoning_effort=high resume ${RECORDED} --remote ${ENDPOINT_URL}`,
    ]);
    expect(said.join('')).not.toContain('starts a fresh Codex thread');
  });
});

const TEAM_YAML = `format: 1
project: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    label: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5

  - role: implementer
    name: worker
    label: worker
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: ${LINE}
`;

type Fixture = { base: string; root: string; home: string; file: string; dir: string };

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-a7-resume-')));
  made.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });
  const yaml = TEAM_YAML.replace('workspace:\n', `trust:\n  - ~/.config/team/lobby\n  - ${root}\nworkspace:\n`);
  const file = join(dir, 'team.yaml');
  writeFileSync(file, yaml);
  return { base, root, home, file, dir };
}

type Did = { signals: string[]; typed: string[]; pasted: string[]; closed: string[]; created: number; runs: string[] };

/** A synthetic restart world: one recorded Codex pane whose process is still the one team
 *  launched, a registry binding, and a launcher that paints the new pane as the CLI's own idle
 *  screen. `liveSession` is the conversation the live pane reports; `phantom` adds a second
 *  live agent of the seat's name on another pane. */
function makeHarness(
  fixture: Fixture,
  opts: { liveSession?: string; phantomSession?: string; working?: boolean; readyScreen?: string; endpoint?: { configs: (string[] | undefined)[] } },
): { sources: RestartSources; did: Did } {
  const did: Did = { typed: [], signals: [], pasted: [], closed: [], created: 0, runs: [] };
  let workerAlive = true;
  let oldText = IDLE;
  let shelled = false;
  let turnStarted = false;
  const newPanes = new Map<string, { text: string; agent: boolean; name: string | null; workspace: string; session?: string }>();

  const currentAgents = () => {
    const list = [];
    if (workerAlive) {
      list.push({
        name: 'worker', agent: 'codex', pane: 'pane-old', workspace: 'ws-old', status: 'idle',
        cwd: fixture.root,
        ...(opts.working === true ? { status: 'working' } : {}),
        ...(opts.liveSession === undefined ? {} : { session: opts.liveSession }),
      });
    }
    if (opts.phantomSession !== undefined) {
      list.push({
        name: 'worker', agent: 'codex', pane: 'pane-other', workspace: 'ws-other', status: 'idle',
        cwd: fixture.root, session: opts.phantomSession,
      });
    }
    for (const [pane, slot] of newPanes) {
      if (slot.agent) {
        list.push({
          name: slot.name ?? 'worker', agent: 'codex', pane, workspace: slot.workspace, status: 'idle',
          cwd: fixture.root,
          ...(slot.session === undefined ? {} : { session: slot.session }),
        });
      }
    }
    return list;
  };

  const downLaunch: DownLaunch = {
    typeText(_session, _pane, text) {
      did.typed.push(text);
      oldText = IDLE.replace('› Ask Codex to do anything', `› ${text}`);
      return true;
    },
    sendKey: () => true,
    pressEnter: () => true,
    // The stop signals the recorded CLI, with nothing typed, and the pane is back at its shell.
    stopIo: stopIoFor(fixture.dir, { running: () => !shelled, end: () => { shelled = true; }, signals: did.signals, name: 'codex' }),
    agentPanes: () => currentAgents().map((agent) => agent.pane),
    closeWorkspace(_session, workspace) {
      did.closed.push(workspace);
      if (workspace === 'ws-old') workerAlive = false;
      return true;
    },
    stopSession: () => true,
    deleteSession: () => true,
    kill: () => true,
    sleep: async () => {},
    now: () => NOW,
  };

  const upLaunch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace() {
      did.created += 1;
      const pane = did.created === 1 ? 'pane-new' : `pane-new-${did.created}`;
      const workspace = did.created === 1 ? 'ws-new' : `ws-new-${did.created}`;
      newPanes.set(pane, { text: IDLE, agent: false, name: null, workspace });
      return { pane, workspace };
    },
    paneRun(_session, pane, command) {
      did.runs.push(command);
      const slot = newPanes.get(pane);
      if (slot) {
        slot.agent = true;
        // The measured CLI reports the thread its command selected, as the live agent list reads it.
        slot.session = /(?:^|\s)resume\s+(\S+)/.exec(command)?.[1];
      }
      return true;
    },
    renameAgent(_session, pane, name) {
      const slot = newPanes.get(pane);
      if (slot) slot.name = name;
      return true;
    },
    closeWorkspace: downLaunch.closeWorkspace,
    agentPanes: () => currentAgents().map((agent) => agent.pane),
    agents: () => currentAgents(),
    paneText(_session, pane) {
      if (pane === 'pane-old') return oldText;
      return newPanes.get(pane)?.text ?? IDLE;
    },
    typeText(_session, pane, text) {
      did.pasted.push(text);
      const slot = newPanes.get(pane);
      const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(text);
      if (slot) slot.text = IDLE.replace('› Ask Codex to do anything', `› ${pasted ? (pasted[1] ?? '') : text}`);
      return true;
    },
    pressEnter(_session, pane) {
      const slot = newPanes.get(pane);
      if (slot) {
        slot.text = IDLE;
        turnStarted = true;
      }
      return true;
    },
    agentStatus: () => (turnStarted ? 'working' : 'idle'),
    foreground: () => ['codex'],
    // The pane still holds the process this launch recorded: the pid verdict is `same`.
    processInfo: () => ({ shell: 101, foreground: [201] }),
    sleep: async () => {},
    now: () => NOW,
  };
  if (opts.endpoint !== undefined) {
    upLaunch.codexEndpoint = {
      managed: async (input) => {
        opts.endpoint!.configs.push(input.config);
        return { kind: 'up', url: 'unix:///tmp/acme/endpoint.sock', started: true };
      },
      stop: () => ({ stopped: true }),
    };
  }

  const doctor: DoctorSources = {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now: () => NOW,
    home: fixture.home,
  };

  const sources: RestartSources = {
    home: fixture.home,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => currentAgents(),
    workspaces: () => currentAgents().map((agent) => ({ id: agent.workspace })),
    alive: () => true,
    screen: () => opts.working ? ({ kind: 'working' }) : ({ kind: 'idle' }),
    screenText: (_session, pane) => (pane === 'pane-old' ? oldText : opts.readyScreen ?? newPanes.get(pane)?.text ?? IDLE),
    status: () => opts.working ? 'working' : 'idle',
    foreground: (_session, pane) => (pane === 'pane-old' && shelled ? ['zsh'] : ['codex']),
    now: () => NOW,
    sleep: async () => {},
    launch: downLaunch,
    upLaunch,
    doctor,
  };

  return { sources, did };
}

/** A seat whose state and registry agree on the recorded conversation, in the pane whose
 *  process is still the one the state recorded. */
function recorded(opts: { liveSession?: string; phantomSession?: string; working?: boolean; readyScreen?: string } = {}, endpoint = true) {
  const fixture = makeFixture();
  const seatId = 'seat_0123456789ab';
  updateState(fixture.dir, (state) => {
    const session = (state.sessions.acme ??= emptySession());
    session.seats.worker = {
      stage: 'ready',
      pane: 'pane-old',
      workspace: 'ws-old',
      id: seatId,
      launched: { shell: 101, cli: [201] },
      agent_session: RECORDED,
    };
  });
  registerAgent(fixture.home, {
    name: 'worker',
    signing: { model: 'GPT Sol', version: '6.1', role: 'implementer' },
    lab: 'openai',
    cli: 'codex',
    launcher: null,
    launch: LINE,
    reach: {
      team: teamIdOf(fixture.root),
      seat: 'worker',
      session: 'acme',
      pane: 'pane-old',
      address: null,
      agent_session: RECORDED,
    },
    seat_handle: seatId,
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'team up',
  });
  const configs: (string[] | undefined)[] = [];
  const run = makeHarness(fixture, { ...opts, ...(endpoint ? { endpoint: { configs } } : {}) });
  return { fixture, run, configs };
}

const registrySession = (fixture: Fixture) =>
  findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session;
const stateSession = (fixture: Fixture) => readState(fixture.dir).sessions.acme?.seats.worker?.agent_session;

describe('a managed restart of a seat whose pane still runs the recorded conversation', () => {
  test.each([false, true])('the shipped launcher receives the saved effort (fresh=%j)', async (fresh) => {
    const { fixture, run, configs } = recorded({ liveSession: RECORDED });
    const shipped = readFileSync(fixture.file, 'utf8')
      .replace(`launch: ${LINE}`, 'launcher: codex\n    launch: codex\n    effort: medium\n    cwd: .');
    writeFileSync(fixture.file, shipped);
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', ...(fresh ? ['--fresh'] : [])], io, run.sources), io.err).toBe(0);
    expect(configs[0]).toContain('model_reasoning_effort=medium');
    expect(run.did.runs[0]).toContain('model_reasoning_effort=medium');
    expect(run.did.runs[0]!.includes(`resume ${RECORDED}`)).toBe(!fresh);
    expect(io.out).toContain('effort medium verified');
  });

  test('resumes the recorded thread on an endpoint carrying the line permissions', async () => {
    const { fixture, run, configs } = recorded({ liveSession: RECORDED });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(io.err).toBe('');
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.typed).toEqual([]);
    expect(run.did.signals).toEqual(['201:SIGTERM']);
    // One launch, selecting exactly the recorded thread, with the permission flags shed.
    expect(run.did.runs).toHaveLength(1);
    const command = run.did.runs[0] ?? '';
    expect(command.match(/(?:^|\s)resume(?=\s|$)/g)).toHaveLength(1);
    expect(command).toContain(`resume ${RECORDED} --cd ${join(fixture.home, ".config", "team", "lobby")} --no-alt-screen`);
    expect(command.endsWith(`--remote ${ENDPOINT_URL}`)).toBe(true);
    // The permission words live on the endpoint now: the attached line carries neither them nor
    // their flags. The seat's other config and its inbox server stay on the line.
    expect(command).not.toMatch(/(?:^|\s)(?:-a|-s)(?=\s|$)/);
    expect(command).not.toContain('never');
    expect(command).not.toContain('danger-full-access');
    expect(command).toContain('mcp_servers.team_inbox.command=');
    // The endpoint was configured from the resumed command, so the attached thread's turns run
    // under the seat's permissions, not an app-server default.
    expect(configs).toHaveLength(1);
    expect(configs[0]!.slice(0, 6)).toEqual([
      '-c', 'approval_policy="never"',
      '-c', 'sandbox_mode="danger-full-access"',
      '-c', 'model_reasoning_effort=high',
    ]);
    expect(configs[0]!.join(' ')).toContain('mcp_servers.team_inbox.command=');
    // Both records still name the one thread now live in the new pane.
    expect(stateSession(fixture)).toBe(RECORDED);
    expect(registrySession(fixture)).toBe(RECORDED);
    expect(io.err).not.toContain('starts a fresh Codex thread');
  });

  test('a saved effort takes effect on a new endpoint without losing the recorded thread', async () => {
    const { fixture, run, configs } = recorded({ liveSession: RECORDED });
    const io = testIo(fixture.root, { kind: 'owner' });
    const options = { home: fixture.home, env: { TEAM_CONFIG_SOURCE: 'file' }, now: () => NOW, restart: run.sources };
    expect(await runConfig(['set', 'seats.worker.effort', 'medium', '--when-idle'], io, options), io.err).toBe(0);
    expect(io.out).toContain('restarted with its conversation');
    expect(io.out).toContain('effort medium verified');
    expect(readFileSync(fixture.file, 'utf8')).toContain('effort: medium');
    expect(configs[0]).toContain('model_reasoning_effort=medium');
    expect(run.did.runs[0]).toContain(`resume ${RECORDED}`);
    expect(run.did.runs[0]).toContain('model_reasoning_effort=medium');
    expect(stateSession(fixture)).toBe(RECORDED);
  });

  test.each([
    ['xhigh', 'running xhigh'],
    ['', 'running effort could not be read'],
  ])('reports a saved effort when the restarted screen shows %j', async (shown, reason) => {
    const { fixture, run } = recorded({ liveSession: RECORDED, readyScreen: IDLE.replace('Sol medium ·', `Sol ${shown} ·`) });
    const options = { home: fixture.home, env: { TEAM_CONFIG_SOURCE: 'file' }, now: () => NOW, restart: run.sources };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runConfig(['set', 'seats.worker.effort', 'medium'], io, options), io.err).toBe(0);
    const restarted = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--json'], restarted, run.sources), restarted.err).toBe(0);
    expect(JSON.parse(restarted.out).notes).toContain(`team restart: worker: effort medium saved, not applied (${reason})`);
    expect(stateSession(fixture)).toBe(RECORDED);
  });

  test('a JSON effort edit reports the restart read-back', async () => {
    const { fixture, run } = recorded({ liveSession: RECORDED, readyScreen: IDLE.replace('Sol medium ·', 'Sol xhigh ·') });
    const options = { home: fixture.home, env: { TEAM_CONFIG_SOURCE: 'file' }, now: () => NOW, restart: run.sources };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runConfig(['set', 'seats.worker.effort', 'medium', '--when-idle', '--json'], io, options), io.err).toBe(0);
    expect(JSON.parse(io.out).restarts).toEqual([
      { seat: 'worker', state: 'restarted', effort_note: 'effort medium saved, not applied (running xhigh)' },
    ]);
  });

  test('a working seat keeps its pane and records the effort for a later start', async () => {
    const { fixture, run, configs } = recorded({ liveSession: RECORDED, working: true });
    const io = testIo(fixture.root, { kind: 'owner' });
    const options = { home: fixture.home, env: { TEAM_CONFIG_SOURCE: 'file' }, now: () => NOW, restart: run.sources };
    expect(await runConfig(['set', 'seats.worker.effort', 'low', '--when-idle'], io, options), io.err).toBe(0);
    expect(io.out).toContain('saved for a later start');
    expect(readFileSync(fixture.file, 'utf8')).toContain('effort: low');
    expect(run.did.signals).toEqual([]);
    expect(run.did.typed).toEqual([]);
    expect(run.did.runs).toEqual([]);
    expect(configs).toEqual([]);
  });

  test('a placed lead can restart an idle recorded conversation in its registry session', async () => {
    const { fixture, run } = recorded({ liveSession: RECORDED });
    const lobby = join(fixture.base, 'lobby');
    mkdirSync(lobby, { mode: 0o700 });
    writeFileSync(fixture.file, readFileSync(fixture.file, 'utf8').replace('trust:\n', `trust:\n  - ${lobby}\n`));
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', root: fixture.root, session: 'acme',
      lobby, lifecycle: 'running', by: 'crash restore', at: NOW.toISOString() });
    updateState(fixture.dir, (state) => { state.sessions.acme!.seats.lead = { stage: 'ready', pane: 'pane-lead' }; });
    const caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' } as const;
    const io = testIo(fixture.root, caller);
    const options = { home: fixture.home, env: { TEAM_CONFIG_SOURCE: 'file' }, now: () => NOW, restart: run.sources };
    expect(await runConfig(['set', 'seats.worker.effort', 'medium', '--when-idle'], io, options), io.err).toBe(0);
    expect(io.out, io.err).toContain('restarted with its conversation');
    expect(run.did.runs[0]).toContain(`resume ${RECORDED}`);
    const direct = testIo(fixture.root, caller);
    expect(await runRestart(['worker', '--session', 'acme'], direct, run.sources)).toBe(1);
    expect(direct.err).toContain('--session is the owner');
  });

  test('a pane running another conversation is left as it is, and --abandon restarts it fresh: the recorded thread is never launched beside it', async () => {
    const { fixture, run, configs } = recorded({ liveSession: 'ses_other' });
    const left = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], left, run.sources)).toBe(1);
    // The refusal line names what was seen; nothing is stopped and nothing is launched.
    expect(left.err).toContain('team restart: worker: not resuming its recorded session (its live agent session is not the recorded one)');
    expect(left.err).toContain(`its pane runs conversation ses_other, and its record names ${RECORDED}; left as it is`);
    expect(run.did.signals).toEqual([]);
    expect(run.did.closed).toEqual([]);
    expect(run.did.runs).toEqual([]);
    expect(configs).toEqual([]);

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--abandon'], io, run.sources), io.err).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.typed).toEqual([]);
    // The launch line carries no resume at all.
    expect(run.did.runs).toHaveLength(1);
    const command = run.did.runs[0] ?? '';
    expect(command.match(/(?:^|\s)resume(?=\s|$)/g)).toBeNull();
    // A fresh line keeps its own permission words, once each, and attaches as it is.
    expect(command).toStartWith('TMPDIR=');
    expect(command).toContain(' AGENT_UNATTENDED=1 codex -m gpt-6.1-sol -a never -s danger-full-access -c model_reasoning_effort=high --no-alt-screen -c ');
    expect(command.endsWith(`--remote ${ENDPOINT_URL}`)).toBe(true);
    expect(command.match(/(?:^|\s)-a(?=\s|$)/g)).toHaveLength(1);
    expect(command.match(/(?:^|\s)-s(?=\s|$)/g)).toHaveLength(1);
    // The endpoint still receives the line's configuration.
    expect(configs).toHaveLength(1);
    expect(configs[0]!.slice(0, 6)).toEqual([
      '-c', 'approval_policy="never"',
      '-c', 'sandbox_mode="danger-full-access"',
      '-c', 'model_reasoning_effort=high',
    ]);
  });

  test('a second live agent of the seat name is refused before any endpoint or stop', async () => {
    const { fixture, run, configs } = recorded({ liveSession: 'ses_other', phantomSession: RECORDED });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(io.err).toContain('worker: herdr lists more than one agent of this name; left as it is');
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(run.did.runs).toEqual([]);
    expect(configs).toEqual([]);
    expect(stateSession(fixture)).toBe(RECORDED);
    expect(registrySession(fixture)).toBe(RECORDED);
  });
});

describe('a registry record that ran another CLI is never a resume source', () => {
  test('the record is refused, and the seat keeps launching fresh', () => {
    const fixture = makeFixture();
    const seatId = 'seat_0123456789ab';
    registerAgent(fixture.home, {
      name: 'worker',
      signing: { model: 'GPT Sol', version: '6.1', role: 'implementer' },
      lab: 'openai',
      cli: 'claude-code',
      launcher: null,
      launch: 'claude --model claude-opus-5-5',
      reach: {
        team: teamIdOf(fixture.root),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-old',
        address: null,
        agent_session: RECORDED,
      },
      seat_handle: seatId,
      mcp: [],
      skills: [],
      lifecycle: 'running',
      by: 'team up',
    });
    const state = { stage: 'ready' as const, pane: 'pane-old', workspace: 'ws-old', id: seatId, agent_session: RECORDED };

    expect(recordedSeatSession({
      home: fixture.home,
      root: fixture.root,
      herdrSession: 'acme',
      seat: { name: 'worker', cli: 'codex' },
      state,
    })).toEqual({ kind: 'refused', why: 'the record ran claude-code, the seat now declares codex' });
  });
});

// Regression test for restart/up when a seat's recorded launch_line or registry launch carries
// TeamCLI's own generated `--settings <cliHookSettingsPath>` flag:
// - TeamCLI's own generated path is not a user-declared `--settings` flag; restart succeeds,
//   re-installs the private generated settings, grants allowed directories, and passes `--settings`
//   once on the relaunched command.
// - A `--settings` flag declared by the seat's own `launch` (pointing to another path) is still
//   refused with the exact refusal reason and leaves the seat out.
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { cliHookSettingsPath, installCliHooks, plannedCliHooks } from '../src/launch/cli-hook.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { CLAUDE_IDLE, claudeBox, gitEnv, testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-12-20T09:00:00Z');
const SESSION = 'acme';
const SEAT = 'worker';

const makeTeamYaml = (root: string, workerLaunch: string, channelOff = false): string => `format: 1
project: acme
coordinator: lead
operator: ops
trust:
  - ~/.config/team/lobby
  - ${root}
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

  - role: coordinator
    name: ops
    label: ops
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5

  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
${channelOff ? '    channel: off\n' : ''}    launch: ${workerLaunch}
`;

type Fixture = { base: string; root: string; home: string; file: string; dir: string; hooksHome: string };

const made: string[] = [];
const priorHooksHome = process.env.TEAM_HOOKS_HOME;
afterEach(() => {
  if (priorHooksHome === undefined) delete process.env.TEAM_HOOKS_HOME;
  else process.env.TEAM_HOOKS_HOME = priorHooksHome;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(workerLaunch = 'claude --model claude-opus-5-5', channelOff = false): Fixture {
  const base = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-own-settings-')));
  made.push(base);
  const root = join(base, SESSION);
  const home = join(base, 'home');
  const hooksHome = join(base, 'hooks');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  process.env.TEAM_HOOKS_HOME = hooksHome;
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });
  const file = join(dir, 'team.yaml');
  writeFileSync(file, makeTeamYaml(root, workerLaunch, channelOff));
  return { base, root, home, file, dir, hooksHome };
}

function seedRecordedSeat(fixture: Fixture, recordedLaunch: string): void {
  updateState(fixture.dir, (state) => {
    const session = (state.sessions[SESSION] ??= emptySession());
    session.seats.lead = {
      id: 'seat_000000000001',
      stage: 'ready',
      pane: 'pane-lead',
      workspace: 'ws-lead',
      cli: 'claude-code',
    };
    session.seats[SEAT] = {
      id: 'seat_000000000002',
      stage: 'ready',
      pane: 'pane-old',
      workspace: 'ws-old',
      cli: 'claude-code',
      agent_session: 'sess-prev-1',
      launch_line: recordedLaunch,
    };
  });

  registerAgent(fixture.home, {
    name: SEAT,
    seat_handle: 'seat_000000000002',
    cli: 'claude-code',
    lab: 'anthropic',
    signing: { model: 'Claude Opus', version: '5.5', role: 'implementer' },
    launcher: null,
    launch: recordedLaunch,
    reach: {
      session: SESSION,
      pane: 'pane-old',
      team: teamIdOf(fixture.root),
      seat: SEAT,
      address: null,
      agent_session: 'sess-prev-1',
    },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'test',
  });
}

function makeHarness(fixture: Fixture): {
  sources: RestartSources;
  did: { created: number; runs: string[]; closed: string[] };
} {
  const did = { created: 0, runs: [] as string[], closed: [] as string[] };
  let workerAlive = true;
  let boxedText = claudeBox('');
  let shelled = false;
  let turnStarted = false;
  let clock = NOW.getTime();
  const newPanes = new Map<string, { text: string; agent: boolean; name: string | null; workspace: string }>();

  const currentAgents = (): HerdrAgent[] => {
    const list: HerdrAgent[] = [
      { name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: fixture.root },
      { name: 'ops', agent: 'claude-code', pane: 'pane-ops', workspace: 'ws-ops', status: 'idle', cwd: fixture.root },
    ];
    if (workerAlive) {
      list.push({ name: SEAT, agent: 'claude-code', pane: 'pane-old', workspace: 'ws-old', status: 'idle', cwd: fixture.root });
    }
    for (const [pane, slot] of newPanes) {
      if (slot.agent) {
        list.push({ name: slot.name, agent: 'claude-code', pane, workspace: slot.workspace, status: 'idle', cwd: fixture.root });
      }
    }
    return list;
  };

  const downLaunch: DownLaunch = {
    typeText(_session, _pane, text) {
      boxedText = claudeBox(text);
      return true;
    },
    sendKey: () => true,
    pressEnter() {
      shelled = true;
      return true;
    },
    agentPanes: () => currentAgents().map((agent) => agent.pane),
    closeWorkspace(_session, workspace) {
      did.closed.push(workspace);
      if (workspace === 'ws-old') workerAlive = false;
      return true;
    },
    stopSession: () => true,
    deleteSession: () => true,
    kill: () => true,
    stopIo: stopIoFor(fixture.dir, {
      running: (pane) => !(pane === 'pane-old' && shelled),
      end: (pane) => { if (pane === 'pane-old') shelled = true; },
    }),
    sleep: async () => {},
    now: () => new Date(clock),
  };

  const upLaunch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace() {
      did.created += 1;
      const pane = did.created === 1 ? 'pane-new' : `pane-new-${did.created}`;
      const workspace = did.created === 1 ? 'ws-new' : `ws-new-${did.created}`;
      newPanes.set(pane, { text: CLAUDE_IDLE, agent: false, name: null, workspace });
      return { pane, workspace };
    },
    paneRun(_session, pane, command) {
      did.runs.push(command);
      const slot = newPanes.get(pane);
      if (slot) slot.agent = true;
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
      return newPanes.get(pane)?.text ?? CLAUDE_IDLE;
    },
    typeText(_session, pane, text) {
      const slot = newPanes.get(pane);
      const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(text);
      if (slot && pasted) slot.text = claudeBox(pasted[1] ?? '');
      return true;
    },
    pressEnter(_session, pane) {
      const slot = newPanes.get(pane);
      if (slot) {
        slot.text = CLAUDE_IDLE;
        turnStarted = true;
      }
      return true;
    },
    agentStatus() {
      return turnStarted ? 'working' : 'idle';
    },
    foreground: () => ['claude'],
    sleep: async () => { clock += 2000; },
    now: () => new Date(clock),
  };

  const doctor: DoctorSources = {
    version: () => '2.1.303',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now: () => new Date(clock),
    home: fixture.home,
  };

  const sources: RestartSources = {
    home: fixture.home,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => currentAgents(),
    workspaces: () => currentAgents().map((agent) => ({ id: agent.workspace })),
    alive: () => true,
    screen: () => ({ kind: 'idle' }),
    screenText: () => boxedText,
    status: () => 'idle',
    foreground: (_session, pane) => (pane === 'pane-old' && shelled ? ['zsh'] : ['claude']),
    now: () => new Date(clock),
    sleep: async () => { clock += 2000; },
    launch: downLaunch,
    upLaunch,
    doctor,
  };
  return { sources, did };
}

describe('restart with TeamCLI own generated --settings flag in recorded launch_line', () => {
  test('restarts a seat whose recorded launch_line carries TeamCLI own generated --settings path', async () => {
    const fixture = makeFixture();
    const ownSettings = cliHookSettingsPath(fixture.dir, SESSION, SEAT);
    expect(ownSettings).not.toBeNull();
    const recordedLaunch = `AGENT_UNATTENDED=1 CLAUDE_CODE_EFFORT_LEVEL=high claude --model claude-opus-5-5 --dangerously-skip-permissions --settings ${ownSettings}`;
    seedRecordedSeat(fixture, recordedLaunch);

    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart([SEAT], io, sources);

    expect(code).toBe(0);
    expect(io.err).not.toContain('declares its own --settings flag');
    expect(io.err).not.toContain('allowed directories could not be added');
    expect(did.runs.length).toBe(1);
    const settingsOccurrences = (did.runs[0] ?? '').match(/--settings(?=\s|=)/g) ?? [];
    expect(settingsOccurrences.length).toBe(1);
    expect(did.runs[0] ?? '').toContain(ownSettings!);
    expect(existsSync(ownSettings!)).toBe(true);
    expect(readState(fixture.dir).sessions[SESSION]?.seats[SEAT]?.stage).toBe('ready');
  });

  test('restarts a seat whose recorded launch_line has env command substitution and --settings=<own path>', async () => {
    const fixture = makeFixture();
    const ownSettings = cliHookSettingsPath(fixture.dir, SESSION, SEAT)!;
    const recordedLaunch = `AGENT_UNATTENDED=1 ANTHROPIC_AUTH_TOKEN="$(printf token)" claude --model claude-opus-5-5 --settings=${ownSettings}`;
    seedRecordedSeat(fixture, recordedLaunch);

    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart([SEAT], io, sources);

    expect(code).toBe(0);
    expect(did.runs.length).toBe(1);
    const settingsOccurrences = (did.runs[0] ?? '').match(/--settings(?=\s|=)/g) ?? [];
    expect(settingsOccurrences.length).toBe(1);
    expect(did.runs[0] ?? '').toContain(ownSettings);
  });

  test('still refuses a seat whose own launch declares a foreign --settings flag', async () => {
    const fixture = makeFixture('claude --model claude-opus-5-5 --settings /tmp/custom-settings.json', true);
    const ownSettings = cliHookSettingsPath(fixture.dir, SESSION, SEAT)!;
    seedRecordedSeat(fixture, 'claude --model claude-opus-5-5 --settings /tmp/custom-settings.json');

    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart([SEAT], io, sources);

    expect(code).not.toBe(0);
    expect(did.runs.length).toBe(0);
    expect(io.err).toContain('the launch line declares its own --settings flag');
    expect(existsSync(ownSettings)).toBe(false);
  });

  test('plannedCliHooks and installCliHooks treat own generated --settings as non-declared, but refuse foreign or mixed --settings', () => {
    const fixture = makeFixture();
    const ownSettings = cliHookSettingsPath(fixture.dir, SESSION, SEAT)!;
    const otherSeatSettings = cliHookSettingsPath(fixture.dir, SESSION, 'lead')!;

    const ownPlanned = plannedCliHooks(fixture.dir, SESSION, [
      { name: SEAT, cli: 'claude-code', launch: `claude --model claude-opus-5-5 --settings ${ownSettings}` },
    ]);
    expect(ownPlanned[SEAT]).toBe(ownSettings);

    const refusals: Record<string, string> = {};
    const landed = installCliHooks(
      fixture.dir,
      SESSION,
      [{ name: SEAT, cli: 'claude-code', launch: `claude --model claude-opus-5-5 --settings ${ownSettings}` }],
      { project: 'acme', root: fixture.root, home: fixture.home },
      fixture.root,
      null,
      undefined,
      refusals,
    );
    expect(landed[SEAT]).toBe(ownSettings);
    expect(refusals[SEAT]).toBeUndefined();

    const foreignRefusals: Record<string, string> = {};
    const foreignLanded = installCliHooks(
      fixture.dir,
      SESSION,
      [{ name: SEAT, cli: 'claude-code', launch: `claude --model claude-opus-5-5 --settings ${otherSeatSettings}` }],
      { project: 'acme', root: fixture.root, home: fixture.home },
      fixture.root,
      null,
      undefined,
      foreignRefusals,
    );
    expect(foreignLanded[SEAT]).toBeUndefined();
    expect(foreignRefusals[SEAT]).toBe('the launch line declares its own --settings flag');

    const mixedRefusals: Record<string, string> = {};
    const mixedLanded = installCliHooks(
      fixture.dir,
      SESSION,
      [{ name: SEAT, cli: 'claude-code', launch: `claude --settings /tmp/custom.json --settings ${ownSettings}` }],
      { project: 'acme', root: fixture.root, home: fixture.home },
      fixture.root,
      null,
      undefined,
      mixedRefusals,
    );
    expect(mixedLanded[SEAT]).toBeUndefined();
    expect(mixedRefusals[SEAT]).toBe('the launch line declares its own --settings flag');
  });
});

import { rulesFilePath } from '../src/launch/rules-file.ts';
import { relaunchLoginProblem } from '../src/launch/relaunch-login.ts';
import { execFileSync } from 'node:child_process';
import type { StopIo } from '../src/launch/stop-signal.ts';
import { exitedStopIo, stopIoFor } from './helpers/stop-io.ts';
import { runUp } from '../src/commands/up.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { readScreen } from '../src/watch/screen.ts';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { Caller, CallerSources } from '../src/caller.ts';
import { standingOf } from '../src/caller.ts';
import { runTeamCheck } from '../src/check/team.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { inspectSeat, realSources as restartRealSources, runRestart, USAGE, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { noteLaunchedPane } from '../src/file/launched-file.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { acquireSeatLock, seatLockPath } from '../src/launch/seat-lock.ts';
import { selfRestartPath } from '../src/launch/self-restart.ts';
import { cliHookSettingsPath } from '../src/launch/cli-hook.ts';
import { seatTempOf } from '../src/launch/seat-temp.ts';
import { acquireRunLock } from '../src/launch/run-lock.ts';
import { codexEndpointSocket } from '../src/launch/codex-endpoint.ts';
import { seatDeliveryClass } from '../src/launch/delivery-class.ts';
import type { Machine } from '../src/watch/machine.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { markStopped, seatIsStopped } from '../src/file/lines.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { readTeamText, writeTeamText } from '../src/file/team-text.ts';
import { RESTART_OUTPUT_SCHEMA } from '../src/output/schema.ts';
import { agentsDir, findAgent, readAgents, recordAgentSession, registerAgent, updateAgent } from '../src/registry/agents.ts';
import { recordedSeatSession } from '../src/registry/resume.ts';
import { CHANNEL_FLAG } from '../src/mcp/channel.ts';
import { setRoster, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { placedCallerTeam, teamBinding } from '../src/registry/binding.ts';
import { registerLaunch } from '../src/registry/sync.ts';
import { approvalOf } from '../src/approve/approval.ts';
import { cliWordList } from '../src/profiles/profile.ts';
import { unverifiedRecordSentence } from '../src/approve/unverified-record.ts';
import { recordedGeneration } from '../src/store/keys.ts';
import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import { isLeadSeat } from '../src/file/sections/lead.ts';
import { gateVerdict } from '../src/permissions/who.ts';
import { emptySession, LOG_FILE, readState, updateState } from '../src/state.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { CLAUDE_IDLE, claudeBox, gitEnv, shortSocketBase, testIo } from './helpers.ts';
import { intoRegistry, storedTeam, underRegistry, unreadableRegistryFolder } from './helpers/registry-team.ts';
import { assertJsonErrorShape, assertMatchesOutputSchema } from './helpers/output.ts';

const NOW = new Date('2026-10-16T02:00:00Z');
const IDLE = CLAUDE_IDLE;
// The old pane's own Codex screen: idle until the stop signals its CLI (nothing is typed into it).
// Captured from codex 0.161.0, the version its launch line declares.
const CODEX_OLD_IDLE = readFileSync(new URL('./fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8');
// The same screen naming this scene's recipe: model GPT Sol, version 6.1.
const CODEX_NEW_IDLE = CODEX_OLD_IDLE.replace('gpt-5.6-terra', 'gpt-6.1-sol').replace('GPT-5.6-Terra', 'GPT-6.1-Sol');
// Cursor's own idle screen, captured from cursor-agent 2026.10.01: the relaunched pane must draw
// a prompt this version reads as ready for a cursor seat to have launched.
const CURSOR_IDLE = readFileSync(new URL('./fixtures/cursor/2026.10.01/idle.txt', import.meta.url), 'utf8');
// Antigravity's own idle screen, until the stop signals its CLI. The footer names Gemini Flash
// 3.8, the model this scene's file declares.
const AGY_IDLE = readFileSync(new URL('./fixtures/antigravity/1.2.16/idle.txt', import.meta.url), 'utf8');
const AGY_CONVERSATION = 'b4b1b021-e8af-4213-9b7e-470b233b712f';
// Grok's own screens. The idle footer names Grok 4.7, the model this scene's file declares.
const GROK_IDLE = readFileSync(new URL('./fixtures/grok/1.0.52/idle.txt', import.meta.url), 'utf8');
const GROK_SESSION = '7c2e9a14-6b0d-4f83-9a21-0d5e8c3b71a6';

const TEAM_YAML = `format: 1
project: acme
coordinator: lead
operator: ops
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
    launch: claude --model claude-opus-5-5

  - role: implementer
    name: parked-seat
    label: parked
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    stopped: true
`;

// The target team of the entity-reach scenes: one entity's project team, its own lead seat named
// exactly as the entity's main orchestrator is. A restart of that seat, run from the main
// orchestrator, is the pair a name comparison refuses.
function crossTeamTargetYaml(entity: string): string {
  // These admission scenes opt out of the channel so their exact diagnostic assertions keep their purpose.
  return TEAM_YAML.split('\n  - role:').map((part, index) => index === 0 || /\n    channel:/.test(part)
    ? part : part.replace('\n    launch: claude', '\n    channel: off\n    launch: claude')).join('\n  - role:')
    .replace('coordinator: lead', 'coordinator: orchestrator')
    .replace('    name: lead\n', '    name: orchestrator\n')
    .replace('workspace:\n', `entity: ${entity}\nworkspace:\n`);
}

// The entity's head team: the team whose project is the entity itself (`onMainCoordinator`'s
// place), its own lead seat named `orchestrator` too. The lead may be spelled either way the
// file allows — the legacy `coordinator:` key, or `leads: true` on the seat.
function headTeamYaml(project: string, entity: string, lead: 'coordinator' | 'leads' = 'coordinator'): string {
  const leadKey = lead === 'coordinator' ? 'coordinator: orchestrator\n' : '';
  const leadMark = lead === 'leads' ? '    leads: true\n' : '';
  return `format: 1
project: ${project}
${leadKey}operator: ops
entity: ${entity}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: orchestrator
    label: orchestrator
${leadMark}    cli: claude-code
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
`;
}

// The same team with a Codex worker: its profile carries no resume flag, so a restored pane can
// only be recognized through the registry binding, never through the launch line a resume writes.
const CODEX_TEAM_YAML = TEAM_YAML.replace(
  `  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5`,
  `  - role: implementer
    name: worker
    label: worker
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol`,
);

// The same team with a Cursor worker: a CLI with no measured resume form at all, so a recorded
// conversation has no launch-line way back and the stop is refused unless the caller abandons it.
const CURSOR_TEAM_YAML = TEAM_YAML.replace(
  `  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5`,
  `  - role: implementer
    name: worker
    label: worker
    cli: cursor
    vendor: cursor
    model: Grok
    version: "4.7"
    launch: cursor-agent --model cursor-model`,
);

// The same team with an Antigravity worker. Resume is `--conversation=<id>` on the launch line,
// read from the registry's reach.agent_session the way a Codex seat's subcommand is.
const AGY_TEAM_YAML = TEAM_YAML.replace(
  `  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5`,
  `  - role: implementer
    name: worker
    label: worker
    cli: antigravity
    vendor: google
    model: Gemini Flash
    version: "3.8"
    launch: agy`,
);

// The same team with a Grok worker. Resume is `-r <id>` on the launch line, read from the
// registry's reach.agent_session the way an Antigravity seat's conversation flag is.
const GROK_TEAM_YAML = TEAM_YAML.replace(
  `  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5`,
  `  - role: implementer
    name: worker
    label: worker
    cli: grok
    vendor: xai
    model: Grok
    version: "4.7"
    launch: grok`,
);

// The live restart reading: the file asks for 0.5 GB free swap — which no longer refuses a
// launch — and the OS's own pressure level is what the gate acts on.
const MACHINE_YAML = TEAM_YAML.replace('workspace:\n', 'machine:\n  swap_free_min: 0.5GB\nworkspace:\n');
const ROOMY: Machine = { loadPerCore: 0.4, memoryFree: 62, diskFree: 120e9, swapTotal: 8e9, swapFree: 4e9, swapUsed: 4e9 };
const TIGHT: Machine = { ...ROOMY, pressure: 'critical' };

type Fixture = {
  base: string;
  root: string;
  home: string;
  file: string;
  dir: string;
  yaml: string;
};

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the real restart launch', () => {
  test('registers a seat inbox with the team file the run read', () => {
    // Without this, a real restart leaves every file-route CLI unregistered: the launch host
    // forwards `registerInbox` only when the launch object defines it.
    expect(typeof restartRealSources.upLaunch.registerInbox).toBe('function');
  });
});

function makeFixture(rawYaml = TEAM_YAML, options: { channelRegistry?: boolean } = {}): Fixture {
  // The state folder sits under the short socket base so the endpoint path a managed launch owns
  // for this seat (`<dir>/run/<session>/<seat>/<binding>.sock`) stays inside the socket path
  // limit; the scene below measures that path against the limit.
  const base = realpathSync(mkdtempSync(join(shortSocketBase(), 'tr-')));
  made.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });
  // A team that names an entity trusts its entity's lobby, and the loader says so: the injected
  // block lists it beside the default lobby.
  const entity = /^entity:[ \t]*(\S+)/m.exec(rawYaml)?.[1];
  const entityLobby = entity && entity !== 'null' ? `  - ~/.config/team/lobbies/${entity.toLowerCase()}\n` : '';
  const yaml = rawYaml.includes('trust:')
    ? rawYaml
    : rawYaml.replace('workspace:\n', `trust:\n  - ~/.config/team/lobby\n${entityLobby}  - ${root}\nworkspace:\n`);
  const file = join(dir, 'team.yaml');
  writeFileSync(file, yaml);
  // Default-channel scenes need a real synthetic registry and trusted lobby. A failed
  // preparation now refuses the launch instead of silently turning off its channel.
  const parsed = validateTeamFile(yaml);
  if (parsed.ok && options.channelRegistry !== false) {
    const lobby = join(home, '.config/team', entity ? `lobbies/${entity.toLowerCase()}` : 'lobby');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    upsertTeam(home, teamIdOf(root), { project: parsed.team.project, session: parsed.team.session,
      entity: parsed.team.entity, root, lobby, lobbies: { [parsed.team.session]: lobby },
      roster: parsed.team.seats.map((seat, index) => ({ agent: `agt_${String(index + 1).padStart(12, '0')}`,
        seat: seat.name, role: seat.role, leads: isLeadSeat(parsed.team, seat.name) })) });
  }
  return { base, root, home, file, dir, yaml };
}

/** Admission, sign-off and output scenes opt out explicitly so channel setup adds no unrelated notice. */
function withoutChannel(seat: string, rawYaml = TEAM_YAML): string {
  const block = `    name: ${seat}\n`;
  if (rawYaml.includes(block)) return rawYaml.replace(block, `${block}    channel: off\n`);
  const flow = `name: ${seat},`;
  if (rawYaml.includes(flow)) return rawYaml.replace(flow, `${flow} channel: off,`);
  throw new Error(`the fixture declares no seat ${seat}`);
}

/** Resume and fresh-launch scenes keep the default channel with one registered root and roster. */
function registerDefaultChannel(fixture: Fixture): void {
  const loaded = loadTeamFile(fixture.root, { home: fixture.home });
  if (!loaded.ok) throw new Error('fixture team does not validate');
  const agent = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' });
  if (agent === null || agent === undefined) throw new Error('the fixture has no worker record');
  const lobby = join(fixture.home, '.config', 'team', 'lobby');
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  upsertTeam(fixture.home, teamIdOf(fixture.root), {
    project: loaded.team.project,
    session: loaded.team.session,
    root: fixture.root,
    lobby,
    lobbies: { [loaded.team.session]: lobby },
    roster: [{ agent: agent.id, seat: 'worker', role: 'implementer', leads: false }],
  });
}

/** The team before its implementer seats were added: the file a session launched earlier still
 *  points at. `worker` is undeclared there, as today's seats are in a retired file. */
function olderTeamYaml(yaml: string): string {
  const cut = yaml.indexOf('\n  - role: implementer');
  if (cut < 0) throw new Error('the fixture team names no implementer to leave out');
  return yaml.slice(0, cut);
}

/** The entity's head team beside a target fixture: its own checkout, its live file, and the
 *  folder its state is written to — the three records a main-orchestrator proof reads. */
function makeHeadTeam(base: string, project: string, entity: string, lead: 'coordinator' | 'leads' = 'coordinator'): { root: string; dir: string; session: string } {
  const root = join(base, project);
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  const yaml = headTeamYaml(project, entity, lead).replace(
    'workspace:\n',
    `trust:\n  - ~/.config/team/lobby\n  - ~/.config/team/lobbies/${entity.toLowerCase()}\n  - ${root}\nworkspace:\n`,
  );
  writeFileSync(join(dir, 'team.yaml'), yaml);
  return { root, dir, session: project };
}

/** The pane the head team's own launch recorded for its orchestrator: the proof's last step. */
function recordMainOrchestrator(dir: string, session: string, pane: string): void {
  updateState(dir, (state) => {
    const held = (state.sessions[session] ??= emptySession());
    held.seats.orchestrator = { stage: 'ready', pane, workspace: 'ws-main' };
  });
}

/** The reach proof stays real; two recorded placements deliberately leave pane targeting unproven. */
function cwdTargetForReach(fixture: Fixture, head: { session: string }, io: ReturnType<typeof testIo>): void {
  // Pane-first falls back to cwd only when no unique team records this caller; this scene targets the other team.
  const root = join(fixture.base, 'placement-shadow');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'team.yaml'), headTeamYaml('placement-shadow', 'other-entity'));
  recordMainOrchestrator(dir, head.session, 'pane-main');
  upsertTeam(fixture.home, teamIdOf(root), {
    project: 'placement-shadow', entity: 'other-entity', session: head.session, root, at: NOW.toISOString(),
  });
  expect(placedCallerTeam(fixture.home, io)).toBeNull();
  const target = teamBinding(fixture.home, fixture.root, undefined, io);
  expect(target.kind === 'bound' ? target.team.root : null).toBe(fixture.root);
}

/**
 * The caller's walk as one shared herdr session shows it: the entity's main orchestrator on its
 * own pane, and the target team's seats beside it. Only the main orchestrator's pane root is
 * among the caller's ancestors, so the walk places the caller on that pane whatever session is
 * asked about; the target team's own `orchestrator` seat sits on a pane the walk never claims.
 */
function sharedFleetSources(options: { headPane: string; headRoot: string; targetRoot: string }): () => CallerSources {
  const agents: HerdrAgent[] = [
    { name: 'orchestrator', agent: 'claude-code', pane: options.headPane, workspace: 'ws-main', status: 'idle', cwd: options.headRoot },
    { name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: options.targetRoot },
    { name: 'ops', agent: 'claude-code', pane: 'pane-ops', workspace: 'ws-ops', status: 'idle', cwd: options.targetRoot },
    { name: 'orchestrator', agent: 'claude-code', pane: 'pane-old', workspace: 'ws-old', status: 'idle', cwd: options.targetRoot },
  ];
  return () => ({
    ancestors: () => [{ pid: 501, name: 'zsh' }, { pid: 500, name: 'herdr' }],
    agents: () => agents,
    paneRootPid: (pane) => (pane === options.headPane ? 501 : null),
    env: {},
    stdinIsTTY: false,
  });
}

/** The process sources one lead seat's terminal passes down: the walk places `lead` on its pane
 *  only when asked about that seat's session, so a candidate on any other session places nobody.
 *  A scene writes these onto its own io — never a spread copy — because `testIo`'s writers close
 *  over the object they were built on, and a copy would never see the output the command wrote. */
function leadCallerSources(sessionName: string, cwd: string): (session?: string) => CallerSources {
  return (session) => ({
    ancestors: () => [
      { pid: 200, name: 'claude' },
      { pid: 100, name: 'herdr' },
    ],
    agents: () =>
      session === undefined || session === sessionName
        ? [{ name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd }]
        : [],
    paneRootPid: (pane) => (pane === 'pane-lead' ? 200 : null),
    env: { HERDR_PANE_ID: 'pane-lead' },
    stdinIsTTY: false,
  });
}

/** A registry record torn by a write that did not finish: JSON a reader cannot parse. */
const CORRUPT_RECORD = '{"format": 1, "text": ';

/** Overwrites the registry's record of the fixture team with `CORRUPT_RECORD`; its path. */
function corruptStoredTeam(fixture: Fixture): string {
  const path = join(fixture.home, '.config', 'team', 'team-config', `${teamIdOf(fixture.root)}.json`);
  writeFileSync(path, CORRUPT_RECORD);
  return path;
}

function makeHarness(
  fixture: Fixture,
  opts: {
    initialRunning?: boolean;
    workerStatus?: string;
    /** The name the faked herdr gives the third running seat; `worker` unless a scene restarts a
     *  seat whose name is another team's own (the main orchestrator's, for one). */
    workerName?: string;
    workerScreen?: 'idle' | 'working' | 'permission' | 'unsent' | 'unknown';
    /** The running pane's whole screen, read by the shipped profile. */
    workerText?: string;
    /** The text the unsent box draws, when `workerScreen` is `unsent`. */
    workerDraft?: string;
    workerSession?: string;
    /** The foreground program the faked herdr reports: the CLI the scene declares. */
    foregroundArgv0?: string;
    /** The screen a relaunched pane draws: another CLI's idle screen, when the scene declares one. */
    newPaneScreen?: string;
    /** The relaunched pane never draws the paste: the restore's read-back fails. */
    pasteDrops?: boolean;
    closeFails?: boolean;
    /** Workspace creation fails: the launch never reaches a pane. */
    createFails?: boolean;
    /** The launch command fails: the pane is there and its CLI never starts. */
    paneRunFails?: boolean;
    doctorVersion?: string | null;
    machine?: (root: string) => Machine;
  } = {},
): {
  sources: RestartSources;
  did: { typed: string[]; pasted: string[]; closed: string[]; created: number; runs: string[]; signals: string[] };
} {
  const did = { typed: [] as string[], pasted: [] as string[], closed: [] as string[], created: 0, runs: [] as string[], signals: [] as string[] };
  let workerAlive = opts.initialRunning ?? true;
  let boxedText = opts.workerScreen === 'unsent' ? claudeBox(opts.workerDraft ?? 'draft') : opts.workerText ?? claudeBox('');
  let shelled = false;
  // The delivered rules line is this seat's first turn: a CLI whose rules arrive as a message
  // (Codex's line cannot carry them) starts working once Enter takes it.
  let turnStarted = false;
  const newPanes = new Map<string, { text: string; agent: boolean; name: string | null; workspace: string }>();

  const currentAgents = (): HerdrAgent[] => {
    const list: HerdrAgent[] = [
      { name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: fixture.root },
      { name: 'ops', agent: 'claude-code', pane: 'pane-ops', workspace: 'ws-ops', status: 'idle', cwd: fixture.root },
    ];
    if (workerAlive) {
      list.push({
        name: opts.workerName ?? 'worker',
        agent: 'claude-code',
        pane: 'pane-old',
        workspace: 'ws-old',
        status: opts.workerStatus ?? (opts.workerScreen === 'working' ? 'working' : 'idle'),
        cwd: fixture.root,
        ...(opts.workerSession ? { session: opts.workerSession } : {}),
      });
    }
    for (const [pane, slot] of newPanes) {
      if (slot.agent) {
        list.push({
          name: slot.name,
          agent: 'claude-code',
          pane,
          workspace: slot.workspace,
          status: 'idle',
          cwd: fixture.root,
        });
      }
    }
    return list;
  };

  const downLaunch: DownLaunch = {
    typeText(_session, _pane, text) {
      did.typed.push(text);
      boxedText = claudeBox(text);
      return true;
    },
    sendKey: () => true,
    pressEnter() {
      shelled = true;
      return true;
    },
    agentPanes: () => currentAgents().map((a) => a.pane),
    closeWorkspace(_session, workspace) {
      if (opts.closeFails) return false;
      did.closed.push(workspace);
      if (workspace === 'ws-old') workerAlive = false;
      return true;
    },
    stopSession: () => true,
    deleteSession: () => true,
    kill: () => true,
    // The stop types nothing: it signals the worker's verified CLI, which leaves to its shell.
    stopIo: stopIoFor(fixture.dir, {
      running: (pane) => pane !== 'pane-old' || (workerAlive && !shelled),
      end: (pane) => { if (pane === 'pane-old') shelled = true; },
      signals: did.signals,
      // The process name the scene's foreground reports: the CLI it declares.
      name: opts.foregroundArgv0 ?? 'claude',
      // The pane's pids as the scene's own launch reads them: a host-restored pane runs pids
      // its record does not name, and the restart's proof is made on this reading.
      processes: (pane, session) => upLaunch.processInfo?.(session, pane),
    }),
    sleep: async () => {},
    now: () => NOW,
  };

  const upLaunch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    // The fake panes' pids name no process of this scene: the machine's own table may hold a
    // real one at that pid (low pids are system processes on Linux), so no birth reads here.
    processStartOf: () => null,
    createWorkspace() {
      did.created += 1;
      if (opts.createFails) return null;
      const pane = did.created === 1 ? 'pane-new' : `pane-new-${did.created}`;
      const workspace = did.created === 1 ? 'ws-new' : `ws-new-${did.created}`;
      newPanes.set(pane, { text: opts.newPaneScreen ?? IDLE, agent: false, name: null, workspace });
      return { pane, workspace };
    },
    paneRun(_session, pane, command) {
      did.runs.push(command);
      if (opts.paneRunFails) return false;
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
    agentPanes: () => currentAgents().map((a) => a.pane),
    agents: () => currentAgents(),
    paneText: (_session, pane) => newPanes.get(pane)?.text ?? IDLE,
    // The relaunched seat's own box: a bracketed paste draws its text as the composer rows, so
    // the delivery's read-back verifies exactly as it does on a real CLI.
    typeText(_session, pane, text) {
      did.pasted.push(text);
      const slot = newPanes.get(pane);
      const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(text);
      if (!slot || opts.pasteDrops) return true;
      if (opts.newPaneScreen?.includes('› Ask Codex to do anything')) {
        // The CLI's own composer: the first line replaces the grey placeholder, and Enter sends it.
        slot.text = opts.newPaneScreen.replace('› Ask Codex to do anything', `› ${pasted ? (pasted[1] ?? '') : text}`);
      } else if (opts.newPaneScreen?.includes('→ Plan, search, build anything')) {
        // Cursor's composer, from its capture: the first draft row takes the arrow, the rest are
        // indented under it, exactly as `cursor/2026.10.01/rules-fit-7.txt` draws them.
        const rows = (pasted ? pasted[1] ?? '' : text).split('\n');
        slot.text = opts.newPaneScreen.replace(
          '→ Plan, search, build anything',
          rows.map((row, at) => (at === 0 ? `→ ${row}` : `    ${row}`)).join('\n'),
        );
      } else if (opts.newPaneScreen?.includes('Antigravity CLI')) {
        // Antigravity's composer, from its capture: the first row takes the prompt, later rows
        // sit at the prompt's own width, exactly as `antigravity/1.2.16/unsent.txt` draws them.
        const body = pasted ? (pasted[1] ?? '') : text;
        const [first = '', ...rest] = body.split('\n');
        const drawn = [`> ${first}`, ...rest.map((line) => `  ${line}`)].join('\n');
        slot.text = opts.newPaneScreen.replace('\n>\n', `\n${drawn}\n`);
      } else if (pasted) slot.text = claudeBox(pasted[1] ?? '');
      return true;
    },
    pressEnter(_session, pane) {
      const slot = newPanes.get(pane);
      if (slot) {
        slot.text = opts.newPaneScreen ?? IDLE;
        if (opts.newPaneScreen !== undefined) turnStarted = true;
      }
      return true;
    },
    agentStatus: () => (turnStarted ? 'working' : 'idle'),
    foreground: () => [opts.foregroundArgv0 ?? 'claude'],
    sleep: async () => {},
    now: () => NOW,
  };

  const doctor: DoctorSources = {
    version: () => (opts.doctorVersion === undefined ? '2.1.288' : opts.doctorVersion),
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now: () => NOW,
    home: fixture.home,
  };

  const screenKind = opts.workerScreen ?? 'idle';
  const sources: RestartSources = {
    home: fixture.home,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => currentAgents(),
    workspaces: () => currentAgents().map((a) => ({ id: a.workspace })),
    alive: () => true,
    screen: () => {
      if (opts.workerText !== undefined) return readScreen('claude-code', opts.workerText);
      if (screenKind === 'working') return { kind: 'working' };
      if (screenKind === 'permission') return { kind: 'permission' };
      if (screenKind === 'unsent') return { kind: 'unsent' };
      if (screenKind === 'unknown') return { kind: 'unknown' };
      return { kind: 'idle' };
    },
    screenText: () => boxedText,
    status: () => opts.workerStatus ?? (screenKind === 'working' ? 'working' : 'idle'),
    foreground: (_session, pane) => (pane === 'pane-old' && shelled ? ['zsh'] : [opts.foregroundArgv0 ?? 'claude']),
    now: () => NOW,
    sleep: async () => {},
    launch: downLaunch,
    upLaunch,
    doctor,
    ...(opts.machine ? { machine: opts.machine } : {}),
  };

  return { sources, did };
}

/** The endpoint URL a managed launch owns for this fixture's seat under `binding`. The bind reads
 *  only this URL, so a scene recording any other records an endpoint this seat's launch never
 *  started. */
function ownedEndpointUrl(fixture: Fixture, binding: string): string {
  const socket = codexEndpointSocket(fixture.dir, 'acme', 'worker', binding);
  if (socket === null) {
    const path = join(fixture.dir, 'run', 'acme', 'worker', `${binding}.sock`);
    throw new Error(`the fixture state folder is too long for an owned endpoint path: ${String(Buffer.byteLength(path))} bytes against the 100-byte limit`);
  }
  return socket.url;
}

/** What a real managed Codex launch leaves on the seat: a fresh presence incarnation and the
 *  app-server endpoint recorded under it, bound to each other. */
function managedEndpoint(fixture: Fixture, binding: string): NonNullable<Launch['codexEndpoint']> {
  const url = ownedEndpointUrl(fixture, binding);
  return {
    managed: async () => {
      updateState(fixture.dir, (state) => {
        const held = (state.sessions.acme ??= emptySession()).seats.worker;
        if (held !== undefined) {
          held.presence_binding = binding;
          held.codex_endpoint = {
            url,
            binding,
            pid: 4242,
            started_at: '2026-10-31T00:00:00.000Z',
            config: [],
          };
        }
      });
      return { kind: 'up' as const, url, started: true };
    },
    stop: () => ({ stopped: true }),
  } as unknown as NonNullable<Launch['codexEndpoint']>;
}

describe('the fixture temp folder', () => {
  // Measured, not assumed: the base comes from the runtime temp folder, and the endpoint a
  // managed launch owns for this seat is a unix socket path the build refuses over 100 bytes.
  test('keeps the owned endpoint inside the socket path limit', () => {
    const fixture = makeFixture();
    const path = join(fixture.dir, 'run', 'acme', 'worker', 'prs_0123456789ab.sock');
    expect(Buffer.byteLength(path)).toBeLessThanOrEqual(100);
    expect(codexEndpointSocket(fixture.dir, 'acme', 'worker', 'prs_0123456789ab')).not.toBeNull();
  });
});

describe('team restart <seat>', () => {
  for (const dry of [true, false]) test(`an unread host word is not called an unrecognized screen (${dry ? 'dry' : 'live'})`, async () => {
    const fixture = makeFixture();
    const { sources, did } = makeHarness(fixture, { workerStatus: '', workerScreen: 'idle' });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', ...(dry ? ['--dry-run'] : [])], io, sources)).toBe(1);
    expect(io.out + io.err).toContain('has no readable terminal host status');
    expect(io.out + io.err).not.toContain('screen the profile does not recognise');
    expect(did.signals).toEqual([]);
  });

  for (const dry of [true, false]) test(`recognized idle survives a settling host in ${dry ? 'dry' : 'live'} restart`, async () => {
    const fixture = makeFixture();
    const { sources, did } = makeHarness(fixture, { workerStatus: 'unknown', workerScreen: 'idle' });
    const agents = sources.agents;
    sources.agents = session => agents(session)?.map(agent => ({ ...agent, status: 'unknown' })) ?? null;
    sources.upLaunch.agents = sources.agents;
    sources.upLaunch.agentStatus = () => 'unknown';
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', ...(dry ? ['--dry-run'] : [])], io, sources), io.out + io.err).toBe(0);
    expect(io.out + io.err).not.toContain('screen the profile does not recognise');
    if (dry) expect(did.signals).toEqual([]);
    else {
      expect(did.signals.some(signal => signal.endsWith(':SIGTERM'))).toBe(true);
      expect(readState(fixture.dir).sessions.acme?.seats.worker?.stage).toBe('ready');
    }
    expect(did.typed).toEqual([]);
  });
  for (const status of ['working', 'blocked']) test(`launch readiness holds an idle frame while host reports ${status}`, async () => {
    const fixture = makeFixture();
    const { sources } = makeHarness(fixture);
    const agents = sources.agents;
    sources.agents = session => agents(session)?.map(agent => agent.pane.startsWith('pane-new') ? { ...agent, status } : agent) ?? null;
    sources.upLaunch.agents = sources.agents;
    sources.upLaunch.agentStatus = (_session, pane) => pane.startsWith('pane-new') ? status : 'idle';
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources), io.out + io.err).toBe(1);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.stage).not.toBe('ready');
  });

  test('a channel restart pins its generated settings after granting the seat scratch directory', async () => {
    const fixture = makeFixture();
    const { sources, did } = makeHarness(fixture);
    const run = sources.upLaunch.paneRun;
    let settingsAtLaunch: { enabledMcpjsonServers: string[]; permissions: { additionalDirectories: string[] } } | undefined;
    sources.upLaunch.paneRun = (session, pane, command) => {
      settingsAtLaunch = JSON.parse(readFileSync(cliHookSettingsPath(fixture.dir, 'acme', 'worker')!, 'utf8'));
      return run(session, pane, command);
    };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources), io.err).toBe(0);
    expect(did.runs).toHaveLength(1);
    expect(settingsAtLaunch?.enabledMcpjsonServers).toEqual(['team-inbox']);
    expect(settingsAtLaunch?.permissions.additionalDirectories).toContain(seatTempOf(fixture.home, fixture.root, 'acme', 'worker').path);
  });

  test.each(['bytes', 'inode'] as const)('a channel settings %s change after final pinning stops the launch retry', async (change) => {
    const fixture = makeFixture();
    const { sources, did } = makeHarness(fixture);
    let attempts = 0;
    sources.upLaunch.processStartOf = () => 7;
    sources.upLaunch.processInfo = (_session, pane) => pane === 'pane-new'
      ? { shell: 300, foreground: [300] } : { shell: 100, foreground: [200] };
    sources.upLaunch.seatLaunch = (_session, _pane, _command, _expected, beforeSend) => {
      const why = beforeSend(300, 7);
      if (typeof why === 'string') return { sent: false, retry: false, why };
      attempts++;
      const path = cliHookSettingsPath(fixture.dir, 'acme', 'worker')!;
      const before = readFileSync(path, 'utf8');
      if (change === 'bytes') writeFileSync(path, `${before} `);
      else {
        const replacement = `${path}.replacement`;
        writeFileSync(replacement, before, { mode: 0o600 });
        renameSync(replacement, path);
      }
      return { sent: false, retry: true, why: 'synthetic shell is not ready yet' };
    };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(attempts).toBe(1);
    expect(did.runs).toEqual([]);
    expect(io.err).toContain('its channel lease was no longer current');
  });

  test.each(['launch shell', 'recorded process', 'legacy launch record', 'legacy foreign group', 'provisional launch', 'provisional other pane', 'dry run', 'rename retry', 'live name holder', 'shell draft', 'wrong sandbox', 'no sandbox', 'other worktree', 'changed process'] as const)(
    'recovers an unnamed Linux Grok launch from a stale name (%s)', async (evidence) => {
      const fixture = makeFixture(GROK_TEAM_YAML);
      const cwd = join(fixture.base, 'worker-tree');
      mkdirSync(cwd);
      const sandbox = 'team-seat-acme-worker';
      const grok = { shell: 400, shellBirth: 100, after: 110, cwd, sandbox, group: 410, groupBirth: 111, pid: 411, birth: 112 };
      const saved = evidence === 'recorded process' || evidence === 'changed process';
      const legacy = evidence === 'legacy launch record' || evidence === 'legacy foreign group';
      updateState(fixture.dir, (state) => {
        const session = (state.sessions.acme ??= emptySession());
        session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
        session.worktrees.worker = { path: cwd, branch: 'fix/worker', setup: 'ok' };
        session.seats.worker = { stage: 'launched', pane: 'pane-recorded', workspace: 'ws-recorded',
          pane_shell: 400, pane_shell_start: 7, start_cwd: cwd,
          ...(evidence === 'provisional launch' || evidence === 'provisional other pane' ? {
            launch_attempt: { token: 'interrupted', file: fixture.file,
              ...(evidence === 'provisional other pane' ? { prior: { pane: 'pane-foreign', file: fixture.file } } : {}) },
          } : {}),
          ...(saved ? { launched: { shell: 400, cli: [410], grok } } : legacy
            ? { launched: { shell: 400, cli: [evidence === 'legacy foreign group' ? 409 : 410], cli_start: [7] } } : {}) };
      });
      const before = readState(fixture.dir).sessions.acme?.seats.worker;
      const { sources, did } = makeHarness(fixture, { doctorVersion: '1.0.52' });
      sources.autoOrder = () => null;
      let oldNamed = true;
      let named = false;
      const effects: string[] = [];
      const launch = sources.upLaunch;
      const oldList = sources.agents;
      sources.agents = (session) => [
        ...(oldList(session) ?? []).filter((row) => row.pane !== 'pane-old'),
        { name: oldNamed ? 'worker' : null, agent: 'grok', pane: 'pane-old', workspace: 'ws-old', status: 'idle', cwd },
        { name: named ? 'worker' : null, agent: 'grok', pane: 'pane-recorded', workspace: 'ws-recorded', status: 'idle', cwd },
      ];
      launch.agents = sources.agents;
      launch.workspacePanes = (_session, workspace) => workspace === 'ws-recorded' ? ['pane-recorded'] : ['pane-old'];
      launch.paneCwd = () => cwd;
      launch.processStartOf = () => 7;
      launch.processInfo = (_session, pane) => pane === 'pane-recorded' ? { shell: 400, foreground: [410] }
        : pane === 'pane-old' ? { shell: 300, foreground: [evidence === 'live name holder' ? 301 : 300] } : null;
      launch.grokProcesses = {
        ticks: () => 200,
        process: (pid) => {
          if (pid === 400) return { pid, name: 'zsh', ppid: 2, group: 400, session: 400, foreground: 410, birth: 100 };
          if (pid === 410) return { pid, name: 'bwrap', ppid: 400, group: 410, session: 400, foreground: 410, birth: 111 };
          if (pid === 411) return { pid, name: 'grok-1.0.92-lin', ppid: 410, group: 410, session: 400, foreground: 410,
            birth: evidence === 'changed process' ? 113 : 112 };
          return null;
        },
        children: (pid) => pid === 410 ? [411] : [],
        cwd: () => evidence === 'other worktree' ? fixture.root : cwd,
        realpath: (path) => path,
      };
      const prompt = '~/worker-tree\n❯ ';
      const marker = evidence === 'no sandbox' ? '' : `sandbox:${evidence === 'wrong sandbox' ? 'team-seat-other-worker' : sandbox}\n`;
      launch.paneText = (_session, pane) => pane === 'pane-recorded' ? `${marker}${GROK_IDLE}`
        : evidence === 'shell draft' ? `${prompt}draft` : prompt;
      sources.screenText = (session, pane) => launch.paneText(session, pane) ?? undefined;
      launch.clearAgentName = (_session, pane) => { effects.push(`clear ${pane}`); oldNamed = false; return true; };
      launch.renameAgentResult = (_session, pane) => {
        effects.push(`name ${pane}`);
        if (evidence === 'rename retry' && effects.length === 2) return { ok: false, code: 'agent_not_found' };
        named = true;
        return { ok: true };
      };

      const makeIo = () => testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
      if (evidence === 'rename retry') {
        const first = makeIo();
        expect(await runRestart(['worker'], first, sources)).toBe(1);
        expect(first.err).toContain('agent_not_found');
        expect(readState(fixture.dir).sessions.acme?.seats.worker).toEqual(before);
      }
      const io = makeIo();
      const dry = evidence === 'dry run';
      const adopt = evidence === 'launch shell' || evidence === 'recorded process' || evidence === 'legacy launch record' || evidence === 'provisional launch' || evidence === 'rename retry';
      expect(await runRestart(dry ? ['worker', '--dry-run'] : ['worker'], io, sources), io.err).toBe(adopt || dry ? 0 : 1);
      expect(effects).toEqual(adopt ? ['clear pane-old', 'name pane-recorded', ...(evidence === 'rename retry' ? ['name pane-recorded'] : [])] : []);
      if (dry) expect(io.out).toContain('adopt the live Grok launch');
      expect({ typed: did.typed, signals: did.signals, closed: did.closed, created: did.created, runs: did.runs })
        .toEqual({ typed: [], signals: [], closed: [], created: 0, runs: [] });
      const after = readState(fixture.dir).sessions.acme?.seats.worker;
      if (adopt) {
        expect(io.out).toContain('adopted the live Grok launch');
        expect(after?.launch_attempt).toBeUndefined();
        expect(after).toMatchObject({ pane: 'pane-recorded', stage: 'ready', launched: { grok: { pid: 411, group: 410 } } });
      } else {
        expect(after).toEqual(before);
      }
    },
  );

  test.each(['empty', 'draft', 'empty with old launch record'] as const)('a wrapped Grok restart preserves its launch through the name handoff (%s)', async (oldPrompt) => {
    const fixture = makeFixture(GROK_TEAM_YAML);
    const empty = oldPrompt !== 'draft';
    const cwd = join(fixture.base, 'worker-tree');
    mkdirSync(cwd);
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.worktrees.worker = { path: cwd, branch: 'fix/worker', setup: 'ok' };
      session.seats.worker = { stage: 'launched', pane: 'pane-recorded', workspace: 'ws-recorded',
        pane_shell: 400, pane_shell_start: 7, start_cwd: cwd,
        ...(oldPrompt === 'empty with old launch record' ? { launched: { shell: 400, cli: [409], cli_start: [7] } } : {}) };
    });
    const { sources, did } = makeHarness(fixture, { doctorVersion: '1.0.52' });
    let started = false;
    let named = false;
    const cleared: string[] = [];
    const launch = sources.upLaunch;
    const oldList = sources.agents;
    sources.agents = (session) => {
      const entries = (oldList(session) ?? []).filter((row) => row.pane !== 'pane-old');
      if (!cleared.length) entries.push({ name: 'worker', agent: 'grok', pane: 'pane-old', workspace: 'ws-old', status: 'idle', cwd });
      if (started) entries.push({ name: named ? 'worker' : null, agent: 'grok', pane: 'pane-recorded', workspace: 'ws-recorded', status: 'idle', cwd });
      return entries;
    };
    launch.agents = sources.agents;
    launch.workspacePanes = (_session, workspace) => workspace === 'ws-recorded' ? ['pane-recorded'] : ['pane-old'];
    launch.paneCwd = () => cwd;
    launch.processStartOf = () => 7;
    launch.processInfo = (_session, pane) => pane === 'pane-recorded' ? { shell: 400, foreground: [started ? 410 : 400] }
      : pane === 'pane-old' ? { shell: 300, foreground: [300] } : null;
    launch.grokProcesses = {
      ticks: () => 110,
      process: (pid) => {
        if (pid === 400) return { pid, name: 'zsh', ppid: 2, group: 400, session: 400, foreground: started ? 410 : 400, birth: 100 };
        if (started && pid === 410) return { pid, name: 'bwrap', ppid: 400, group: 410, session: 400, foreground: 410, birth: 111 };
        if (started && pid === 411) return { pid, name: 'grok-1.0.92-lin', ppid: 410, group: 410, session: 400, foreground: 410, birth: 112 };
        return null;
      },
      children: (pid) => pid === 410 ? [411] : [],
      cwd: () => cwd,
      realpath: (path) => path,
    };
    const prompt = '~/worker-tree\n❯ ';
    launch.paneText = (_session, pane) => pane === 'pane-recorded' && started ? `sandbox:team-seat-acme-worker\n${GROK_IDLE}`
      : pane === 'pane-old' && oldPrompt === 'draft' ? prompt + 'draft' : prompt;
    sources.screenText = (session, pane) => launch.paneText(session, pane) ?? undefined;
    launch.foreground = () => started ? ['bwrap'] : ['zsh'];
    launch.shellBack = (_session, pane) => pane === 'pane-old' || !started;
    launch.seatLaunch = (_session, pane, command, _expected, beforeSend) => {
      expect(pane).toBe('pane-recorded');
      beforeSend?.(400, 7);
      did.runs.push(command);
      started = true;
      return { sent: true };
    };
    launch.clearAgentName = (_session, pane) => { cleared.push(pane); return true; };
    launch.renameAgentResult = () => {
      if (cleared.length === 0) return { ok: false, code: 'agent_name_taken', message: 'agent name worker is already used' };
      named = true;
      return { ok: true };
    };
    const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
    expect(await runRestart(['worker'], io, sources), io.err).toBe(empty ? 0 : 1);
    expect(cleared).toEqual(empty ? ['pane-old'] : []);
    expect(did.runs).toHaveLength(1);
    expect({ typed: did.typed, signals: did.signals, closed: did.closed, created: did.created })
      .toEqual({ typed: [], signals: [], closed: [], created: 0 });
    const held = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(held).toMatchObject({ pane: 'pane-recorded', stage: empty ? 'ready' : 'launched',
      launched: { grok: { pid: 411, group: 410 } } });
    expect(held?.launch_attempt).toBeUndefined();
    if (empty) expect(io.out).toContain('retired its dead launch record and started Grok fresh');
    if (oldPrompt === 'draft') {
      expect(io.err).toContain('agent_name_taken: agent name worker is already used');
      expect(io.err).not.toContain('did not reach a ready prompt');
    }
  });

  test.each(['shell', 'live', 'unreadable', 'draft', 'launch refusal'] as const)('the lead repairs a launch shell only with safe evidence (%s)', async (evidence) => {
    const fixture = makeFixture();
    const folder = join(fixture.home, '.config', 'team', 'lobby', 'worker');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.worker = { stage: 'launched', pane: 'pane-recorded', workspace: 'ws-recorded', pane_shell: 400, pane_shell_start: 7, start_cwd: folder };
    });
    const { sources, did } = makeHarness(fixture);
    const before = readState(fixture.dir).sessions.acme?.seats.worker;
    const prompt = '~/acme\n❯ ';
    let started = false;
    let named = false;
    const priorList = sources.agents;
    sources.agents = (session) => {
      const list = priorList(session) ?? [];
      if (started) list.push({ name: named ? 'worker' : null, agent: 'claude-code', pane: 'pane-recorded', workspace: 'ws-recorded', status: 'idle', cwd: folder });
      return list;
    };
    sources.upLaunch.agents = sources.agents;
    sources.upLaunch.workspacePanes = (_session, workspace) => workspace === 'ws-recorded' ? ['pane-recorded'] : ['pane-old'];
    sources.upLaunch.processStartOf = () => 7;
    sources.upLaunch.processInfo = (_session, pane) => pane === 'pane-recorded' ? { shell: 400, foreground: [started ? 401 : 400] }
      : pane === 'pane-old' && evidence !== 'unreadable' ? { shell: 300, foreground: [evidence === 'live' ? 301 : 300] } : null;
    sources.upLaunch.paneText = (_session, pane) => pane !== 'pane-recorded' ? prompt
      : started ? IDLE : evidence === 'draft' ? `${prompt}some text` : prompt;
    sources.screenText = (session, pane) => sources.upLaunch.paneText(session, pane) ?? undefined;
    sources.upLaunch.shellBack = (_session, pane) => pane === 'pane-recorded' ? !started : pane === 'pane-old';
    sources.upLaunch.paneRun = (_session, pane, command) => {
      expect(pane).toBe('pane-recorded');
      did.runs.push(command);
      if (evidence === 'launch refusal') return false;
      started = true;
      return true;
    };
    sources.upLaunch.renameAgent = (_session, pane) => {
      expect(pane).toBe('pane-recorded');
      named = true;
      return true;
    };
    const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
    expect(await runRestart(['worker'], io, sources), io.err).toBe(evidence === 'shell' ? 0 : 1);
    expect(did.runs).toHaveLength(evidence === 'shell' || evidence === 'launch refusal' ? 1 : 0);
    expect(did.signals).toEqual([]);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
    const after = readState(fixture.dir).sessions.acme?.seats.worker;
    if (evidence === 'shell') expect(after).toMatchObject({ pane: 'pane-recorded', stage: 'ready' });
    else expect(after).toEqual(before);
  });

  test('a seat whose CLI exits back to its shell is relaunched in the same pane, keeping its sidebar place', async () => {
    // Owner, 2026-11-13: a restarted seat moved to the end of the sidebar, because the restart
    // closed its workspace and opened a new one. A clean exit now leaves the pane at its shell and
    // the launch runs there: nothing is closed and no workspace is created.
    const fixture = makeFixture();
    // The pane is reused only where its record names the folder today's launch plans: the
    // worker's own folder in the lobby.
    const folder = join(fixture.home, '.config', 'team', 'lobby', 'worker');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab', start_cwd: folder };
    });
    const { sources, did } = makeHarness(fixture);
    let exited = false;
    // The stop types nothing: the moment the worker's CLI is signalled is its exit.
    const stopIo = sources.launch!.stopIo!;
    sources.launch!.stopIo = (session, pane, seat) => {
      const io = stopIo(session, pane, seat);
      return { ...io, signal: (pid, signal) => { exited = true; return io.signal(pid, signal); } };
    };
    // Before the exit the CLI is in front; after it only the shell (pid 300) is, until the
    // relaunch runs in the same pane and a new CLI (302) is in front again.
    sources.upLaunch.processInfo = () => (exited && did.runs.length === 0 ? { shell: 300, foreground: [300] } : { shell: 300, foreground: [exited ? 302 : 301] });
    sources.upLaunch.paneText = (_session, pane) => (pane === 'pane-old' && exited && did.runs.length === 0 ? '~/acme\n❯ ' : IDLE);
    sources.upLaunch.workspacePanes = (_session, workspace) => (workspace === 'ws-old' ? ['pane-old'] : []);
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, sources);
    expect(code, io.err).toBe(0);
    // Nothing is typed for the stop: the CLI got SIGTERM.
    expect(did.typed).toEqual([]);
    expect(did.signals.some((one) => one.endsWith(':SIGTERM'))).toBe(true);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.pane).toBe('pane-old');
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.start_cwd).toBe(folder);
  });

  for (const [name, at] of [
    ['a draft at its prompt', { text: '~/acme\n❯ git status' }],
    ['no readable prompt', { text: null }],
    ['a continuation prompt', { text: '~/acme\n❯ cat <<EOF\nheredoc>' }],
    ['a job started while the prompt was read', { job: true }],
    ['another shell than the one its CLI exited to', { shell: 305 }],
    ['a shell of another birth', { birth: true }],
  ] as const) {
    test(`a pane kept for the relaunch that shows ${name} takes no line: the seat stays stopped, and is named with the way on`, async () => {
      const fixture = makeFixture();
      const s = at as { text?: string | null; job?: boolean; shell?: number; birth?: boolean };
      const folder = join(fixture.home, '.config', 'team', 'lobby', 'worker');
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      updateState(fixture.dir, (state) => {
        (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab', start_cwd: folder };
      });
      const { sources, did } = makeHarness(fixture);
      let exited = false;
      let shown = 0;
      const stopIo = sources.launch!.stopIo!;
      sources.launch!.stopIo = (session, pane, seat) => {
        const io = stopIo(session, pane, seat);
        return { ...io, signal: (pid, signal) => { exited = true; return io.signal(pid, signal); } };
      };
      sources.upLaunch.processInfo = () => {
        if (!exited) return { shell: 300, foreground: [301] };
        if (shown > 0 && s.job === true) return { shell: 300, foreground: [300, 400] };
        const shell = shown > 0 && s.shell !== undefined ? s.shell : 300;
        return { shell, foreground: [shell] };
      };
      sources.upLaunch.processStartOf = () => (shown > 0 && s.birth === true ? 2 : 1);
      sources.upLaunch.workspacePanes = (_session, workspace) => (workspace === 'ws-old' ? ['pane-old'] : []);
      sources.upLaunch.paneText = (_session, pane) => {
        if (pane !== 'pane-old' || !exited) return IDLE;
        shown += 1;
        return s.text === undefined ? '~/acme\n❯ ' : s.text;
      };
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources)).toBe(1);
      expect(did.signals).toEqual(['301:SIGTERM']);
      expect(did.runs).toEqual([]);
      expect(did.typed).toEqual([]);
      expect(did.closed).toEqual([]);
      expect(io.err + io.out).toContain('its shell in pane pane-old');
      expect(io.err + io.out).toContain('team restart worker');
    });
  }

  test('a pane kept for the relaunch is sent its line once: a refusal is named with the way on, and nothing is sent again', async () => {
    const fixture = makeFixture();
    const folder = join(fixture.home, '.config', 'team', 'lobby', 'worker');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab', start_cwd: folder };
    });
    const { sources, did } = makeHarness(fixture, { paneRunFails: true });
    const exited = () => did.signals.length > 0;
    sources.upLaunch.processInfo = () => (exited() ? { shell: 300, foreground: [300] } : { shell: 300, foreground: [301] });
    sources.upLaunch.paneText = (_session, pane) => (pane === 'pane-old' && exited() ? '~/acme\n❯ ' : IDLE);
    sources.upLaunch.workspacePanes = (_session, workspace) => (workspace === 'ws-old' ? ['pane-old'] : []);
    const once: (boolean | undefined)[] = [];
    const run = sources.upLaunch.paneRun;
    sources.upLaunch.paneRun = (session, pane, command, only) => { once.push(only); return run(session, pane, command); };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(once).toEqual([true]);
    expect(did.closed).toEqual([]);
    expect(io.err + io.out).toContain('did not take the line in pane pane-old, so nothing was typed there; team restart worker');
  });

  test('a legacy relative folder on record is read against the team root before it is compared', async () => {
    // The record holds the lobby folder relative to the team root, as an older version wrote it.
    // The runner's own working folder is not the root, so read against it the folder would differ.
    const fixture = makeFixture();
    const folder = join(fixture.home, '.config', 'team', 'lobby', 'worker');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab', start_cwd: relative(realpathSync(fixture.root), folder) };
    });
    const { sources, did } = makeHarness(fixture);
    let exited = false;
    // The stop types nothing: the moment the worker's CLI is signalled is its exit.
    const stopIo = sources.launch!.stopIo!;
    sources.launch!.stopIo = (session, pane, seat) => {
      const io = stopIo(session, pane, seat);
      return { ...io, signal: (pid, signal) => { exited = true; return io.signal(pid, signal); } };
    };
    sources.upLaunch.processInfo = () => (exited && did.runs.length === 0 ? { shell: 300, foreground: [300] } : { shell: 300, foreground: [exited ? 302 : 301] });
    sources.upLaunch.paneText = (_session, pane) => (pane === 'pane-old' && exited && did.runs.length === 0 ? '~/acme\n❯ ' : IDLE);
    sources.upLaunch.workspacePanes = (_session, workspace) => (workspace === 'ws-old' ? ['pane-old'] : []);
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(process.cwd()).not.toBe(realpathSync(fixture.root));
    expect(await runRestart(['worker'], io, sources), io.err).toBe(0);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.start_cwd).toBe(folder);
  });

  test('a pane with no folder on record is not reused: where it runs is unknown, so the seat starts fresh', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
    });
    const { sources, did } = makeHarness(fixture);
    let exited = false;
    // The stop types nothing: the moment the worker's CLI is signalled is its exit.
    const stopIo = sources.launch!.stopIo!;
    sources.launch!.stopIo = (session, pane, seat) => {
      const io = stopIo(session, pane, seat);
      return { ...io, signal: (pid, signal) => { exited = true; return io.signal(pid, signal); } };
    };
    sources.upLaunch.processInfo = () => (exited && did.runs.length === 0 ? { shell: 300, foreground: [300] } : { shell: 300, foreground: [exited ? 302 : 301] });
    sources.upLaunch.paneText = (_session, pane) => (pane === 'pane-old' && exited && did.runs.length === 0 ? '~/acme\n❯ ' : IDLE);
    sources.upLaunch.workspacePanes = (_session, workspace) => (workspace === 'ws-old' ? ['pane-old'] : []);
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources), io.err).toBe(0);
    expect(did.closed).toEqual(['ws-old']);
    expect(did.created).toBe(1);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.start_cwd?.startsWith('/')).toBe(true);
  });

  test('owner restarts a free running seat, prints pre-close facts, updates state, and does not edit team.yaml', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
    });
    const { sources, did } = makeHarness(fixture);
    // The relaunched pane's own reading: a shell and the CLI in front of it. The restart writes
    // it as the seat's new identity — the write `team register` may repeat, never make.
    sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(0);
    expect(did.typed).toEqual([]);
    expect(did.signals.some((one) => one.endsWith(':SIGTERM'))).toBe(true);
    expect(did.closed).toEqual(['ws-old']);
    expect(did.created).toBe(1);
    expect(io.out).toContain('worker: input box: empty\n');
    expect(io.out).toContain('worker: turn: not working (free)\n');
    expect(io.out).toContain('worker: context: relaunch runs "claude --model claude-opus-5-5" in its own pane once the CLI exits (a new workspace if the pane does not return to its shell) without passing the old transcript; no recorded conversation\n');
    expect(io.out).toContain('team restart: restarted worker; pane pane-old -> pane-new\n');
    expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);

    const after = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(after?.stage).toBe('ready');
    expect(after?.pane).toBe('pane-new');
    expect(after?.id).toBe('seat_0123456789ab');
    // The launch's own write: the relaunched pane's process identity is the seat's new pane root.
    // `team register` may repeat this record; only a launch the daemon started (or the owner's
    // walk) makes one.
    expect(after?.launched).toEqual({ shell: 300, cli: [301] });

    const log = readFileSync(join(fixture.dir, 'team.log'), 'utf8');
    expect(log).toContain('restart [owner] restarted worker; pane pane-old -> pane-new\n');
  });

  // The launch wrote the state and the registry write that binds the seat to it failed. The seat
  // is ready but reachable only by pull, and the result says so instead of reporting a restart
  // whose native delivery was never written.
  test('a ready restart says pull-only when the final binding could not be written', async () => {
    function blocked(): { fixture: Fixture; io: ReturnType<typeof testIo> } {
      const fixture = makeFixture(withoutChannel('worker'));
      updateState(fixture.dir, (state) => {
        const session = (state.sessions.acme ??= emptySession());
        session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
      });
      // The registry folder this run would write the agent record into is a file.
      mkdirSync(join(fixture.home, '.config', 'team'), { recursive: true, mode: 0o700 });
      writeFileSync(join(fixture.home, '.config', 'team', 'agents'), 'synthetic blocked registry');
      return { fixture, io: testIo(fixture.root, { kind: 'owner' }) };
    }

    const plain = blocked();
    expect(await runRestart(['worker'], plain.io, makeHarness(plain.fixture).sources)).toBe(0);
    expect(plain.io.err).toBe('');
    expect(plain.io.out).toContain('team restart: restarted worker; pane pane-old -> pane-new; pull-only: no agent record for this seat\n');

    const json = blocked();
    expect(await runRestart(['worker', '--json'], json.io, makeHarness(json.fixture).sources)).toBe(0);
    const doc = assertMatchesOutputSchema<{
      schema: { name: string; version: number };
      status: string;
      action_summary: string;
      seat: string;
      pull_only?: string | null;
    }>(json.io.out, RESTART_OUTPUT_SCHEMA);
    expect(doc.status).toBe('ready');
    expect(doc.pull_only).toBe('no agent record for this seat');
    expect(doc.action_summary).toContain('pull-only: no agent record for this seat');
  });

  // The automatic order pass hangs off the ready exit only: a ready restart offers the
  // sidebar to it once (its hint rides the notes), and a dry run never does.
  test('a ready restart offers the sidebar to the automatic order pass; a dry run does not', async () => {
    const calls: string[] = [];
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const io = testIo(fixture.root, { kind: 'owner' });
    const sources = {
      ...makeHarness(fixture).sources,
      autoOrder: (input: { session: string; manage: boolean }) => {
        calls.push(`${input.session}:${input.manage}`);
        return 'the sidebar is out of roster order; run team order once its tail is idle';
      },
    };
    expect(await runRestart(['worker', '--json'], io, sources)).toBe(0);
    expect(calls).toEqual(['acme:true']);
    const doc = JSON.parse(io.out) as { notes?: string[] };
    expect(doc.notes?.some((note) => note.includes('run team order'))).toBe(true);

    const dryFixture = makeFixture();
    updateState(dryFixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const dryIo = testIo(dryFixture.root, { kind: 'owner' });
    const drySources = { ...makeHarness(dryFixture).sources, autoOrder: sources.autoOrder };
    expect(await runRestart(['worker', '--dry-run'], dryIo, drySources)).toBe(0);
    expect(calls).toEqual(['acme:true']);
  });

  describe('restart recovers only the captured exact own pointer', () => {
    const pointer = 'team: 1 unread message waiting — read them all with: team drops --read --seat worker';
    const frame = readFileSync(new URL('./fixtures/codex/own-pointer-empty-row.txt', import.meta.url), 'utf8');
    const oneRowFrame = frame.replace(`› ${pointer}\n\n`, `› ${pointer}\n`);
    for (const [name, text] of [
      ['exact pointer', frame],
      ['suffix', frame.replace(pointer, `${pointer}x`)],
      ['prefix', frame.replace(pointer, `x${pointer}`)],
      ['leading space', frame.replace(`› ${pointer}`, `›  ${pointer}`)],
      ['another row', frame.replace(`${pointer}\n`, `${pointer}\n  x\n`)],
      ['another blank row', frame.replace(`${pointer}\n`, `${pointer}\n\n`)],
      ['another seat', frame.replace('--seat worker', '--seat stranger')],
      ['a working screen', `• Working (0s • esc to interrupt)\n${frame}`],
    ] as const) {
      test(`${name}: preserves every other draft and clears only its pointer`, async () => {
        const fixture = makeFixture(CODEX_TEAM_YAML);
        const run = makeHarness(fixture, { foregroundArgv0: 'codex', newPaneScreen: CODEX_NEW_IDLE });
        let shown = text;
        let sawCtrlU = false;
        const keys: string[] = [];
        run.sources.screen = () => readScreen('codex', shown);
        run.sources.screenText = () => shown;
        run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
        run.sources.launch!.sendKey = (_session, _pane, key) => {
          expect(existsSync(seatLockPath(fixture.dir, 'acme', 'worker'))).toBe(true);
          keys.push(key);
          // Codex's measured clear contract (src/profiles/codex.yaml): one row per [ctrl+u, ctrl+k] pair.
          if (key === 'ctrl+u') sawCtrlU = true;
          else if (key === 'ctrl+k' && sawCtrlU) {
            sawCtrlU = false;
            if (shown === frame) shown = oneRowFrame;
            else if (shown === oneRowFrame) shown = CODEX_OLD_IDLE;
          }
          return true;
        };
        const io = testIo(fixture.root, { kind: 'owner' });
        if (name === 'exact pointer') {
          const dry = testIo(fixture.root, { kind: 'owner' });
          expect(await runRestart(['worker', '--dry-run'], dry, run.sources), dry.err).toBe(0);
          expect(dry.out).toContain('will clear its exact own unsubmitted wake pointer');
          expect(keys).toEqual([]);
        }
        const code = await runRestart(['worker'], io, run.sources);
        if (name === 'exact pointer') {
          expect(code, io.out + io.err).toBe(0);
          expect(keys).toEqual(['ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k']);
          expect(run.did.closed).toEqual(['ws-old']);
          expect(run.did.pasted).not.toContain(pointer);
          expect(existsSync(join(fixture.dir, 'restart-drafts', 'acme', 'worker.draft'))).toBe(false);
        } else {
          expect(code).toBe(1);
          expect(keys).toEqual([]);
          expect(run.did.signals).toEqual([]);
          expect(run.did.closed).toEqual([]);
          expect(run.did.created).toBe(0);
          expect(shown).toBe(text);
        }
      });
    }

    test('a clear that does not empty the box never stops or launches the seat', async () => {
      const fixture = makeFixture(CODEX_TEAM_YAML);
      const run = makeHarness(fixture, { foregroundArgv0: 'codex', newPaneScreen: CODEX_NEW_IDLE });
      run.sources.screen = () => readScreen('codex', frame);
      run.sources.screenText = () => frame;
      const keys: string[] = [];
      run.sources.launch!.sendKey = (_session, _pane, key) => { keys.push(key); return true; };
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, run.sources)).toBe(1);
      expect(io.err).toContain('its own pointer was not cleared');
      expect(keys).toEqual(['ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k']);
      expect(run.did.closed).toEqual([]);
      expect(run.did.signals).toEqual([]);
      expect(run.did.created).toBe(0);
    });

    test('a box that changes after the first clear pair stops before a second pair and refuses restart', async () => {
      const fixture = makeFixture(CODEX_TEAM_YAML);
      const run = makeHarness(fixture, { foregroundArgv0: 'codex', newPaneScreen: CODEX_NEW_IDLE });
      let shown = frame;
      const keys: string[] = [];
      run.sources.screen = () => readScreen('codex', shown);
      run.sources.screenText = () => shown;
      run.sources.launch!.sendKey = (_session, _pane, key) => {
        keys.push(key);
        if (keys.length === 2) shown = oneRowFrame.replace(pointer, `${pointer} user typed`);
        return true;
      };
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, run.sources)).toBe(1);
      expect(io.err).toContain('its own pointer was not cleared');
      expect(keys).toEqual(['ctrl+u', 'ctrl+k']);
      expect(run.did.closed).toEqual([]);
      expect(run.did.signals).toEqual([]);
      expect(run.did.created).toBe(0);
    });

    test('another operation holding the seat lock prevents every clear key', async () => {
      const fixture = makeFixture(CODEX_TEAM_YAML);
      const run = makeHarness(fixture, { foregroundArgv0: 'codex', newPaneScreen: CODEX_NEW_IDLE });
      run.sources.screen = () => readScreen('codex', frame);
      run.sources.screenText = () => frame;
      const keys: string[] = [];
      run.sources.launch!.sendKey = (_session, _pane, key) => { keys.push(key); return true; };
      const lock = acquireSeatLock(fixture.dir, 'acme', 'worker');
      if (!('release' in lock)) throw new Error('fixture lock was not acquired');
      try {
        const io = testIo(fixture.root, { kind: 'owner' });
        expect(await runRestart(['worker'], io, run.sources)).toBe(1);
        expect(io.err).toContain('another seat operation holds its lock');
        expect(keys).toEqual([]);
        expect(run.did.signals).toEqual([]);
        expect(run.did.closed).toEqual([]);
      } finally { lock.release(); }
    });
  });

  // The Codex native route is addressed by the conversation the seat holds (`codex queue
  // --thread <agent_session>`), so the record alone does not make native delivery possible: a
  // relaunch whose new pane has not reported its session yet ends ready and says pull-only with
  // the reader's own reason. The registry writes themselves succeed here — what is missing is the
  // binding the route resolves.
  test('a Codex restart whose new pane has not reported its session says pull-only', async () => {
    function unsettled(): { fixture: Fixture; run: ReturnType<typeof makeHarness>; io: ReturnType<typeof testIo> } {
      const fixture = makeFixture(CODEX_TEAM_YAML);
      updateState(fixture.dir, (state) => {
        const session = (state.sessions.acme ??= emptySession());
        session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
      });
      const run = makeHarness(fixture, { foregroundArgv0: 'codex', newPaneScreen: CODEX_NEW_IDLE });
      // The relaunched pane's own process state, and its agent reports no session — the reading
      // the live agent list gives before the CLI has said which conversation it is in.
      run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
      const agents = run.sources.upLaunch.agents;
      run.sources.upLaunch.agents = (session) => (agents(session) ?? []).map((agent) => (
        agent.pane.startsWith('pane-new') ? { ...agent, agent: 'codex' } : agent
      ));
      run.sources.screenText = (_session, pane) =>
        pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
      return { fixture, run, io: testIo(fixture.root, { kind: 'owner' }) };
    }

    const plain = unsettled();
    expect(await runRestart(['worker'], plain.io, plain.run.sources), plain.io.err).toBe(0);
    expect(plain.io.err).toBe('');
    expect(plain.io.out).toContain('team restart: restarted worker; pane pane-old -> pane-new; pull-only: the record names no agent session\n');
    // The record the launch wrote is there; the conversation its route resolves is not.
    expect(findAgent(plain.fixture.home, { team: teamIdOf(plain.fixture.root), seat: 'worker' })?.reach.agent_session)
      .toBeUndefined();

    const json = unsettled();
    expect(await runRestart(['worker', '--json'], json.io, json.run.sources), json.io.err).toBe(0);
    const doc = assertMatchesOutputSchema<{
      status: string;
      action_summary: string;
      pull_only?: string | null;
    }>(json.io.out, RESTART_OUTPUT_SCHEMA);
    expect(doc.status).toBe('ready');
    expect(doc.pull_only).toBe('the record names no agent session');
    expect(doc.action_summary).toContain('pull-only: the record names no agent session');
  });

  test.each([true, false])('a placed lead restarts a proven Codex trust dialog without approving its displayed folder (owned=%s)', async (owned) => {
    const yaml = CODEX_TEAM_YAML.replace('  mode: shared\n', '  mode: shared\n  protected: []\n')
      .replace('    launch: codex -m gpt-6.1-sol', '    cwd: own-folder\n    launch: codex -m gpt-6.1-sol');
    const fixture = makeFixture(yaml);
    const cwd = join(fixture.root, 'own-folder');
    mkdirSync(cwd, { mode: 0o700 });
    updateState(fixture.dir, (state) => {
      state.sessions.acme = { worktrees: {}, seats: {
        lead: { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' },
        worker: { stage: 'launched', pane: 'pane-old', workspace: 'ws-old', start_cwd: cwd,
          launched: { shell: 50001, cli: [50002], cli_start: [50002] } },
      } };
    });
    const frame = readFileSync(new URL('./fixtures/codex/0.167.0/trust.txt', import.meta.url), 'utf8')
      .replace('<workspace>', owned ? cwd : join(fixture.root, 'other'));
    const run = makeHarness(fixture, { foregroundArgv0: 'codex', newPaneScreen: CODEX_NEW_IDLE, workerText: frame, doctorVersion: '0.167.0' });
    run.sources.screen = () => readScreen('codex', frame);
    run.sources.upLaunch.paneCwd = () => cwd;
    run.sources.upLaunch.processInfo = () => ({ shell: 50001, foreground: [50002] });
    const keys: string[] = [];
    run.sources.launch!.sendKey = (_session, pane, key) => { keys.push(`${pane}:${key}`); return true; };
    run.sources.launch!.pressEnter = (_session, pane) => { keys.push(`${pane}:Enter`); return true; };
    const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
    expect(await runRestart(['worker', '--dry-run'], io, run.sources), io.out + io.err).toBe(0);
    expect(run.did.closed).toEqual([]);
    expect(run.did.typed).toEqual([]);
    if (owned) {
      const stop = run.sources.launch!.stopIo!;
      run.sources.launch!.stopIo = (session, pane, name) => ({ ...stop(session, pane, name)!, shellText: () => frame });
    }
    expect(await runRestart(['worker'], io, run.sources), io.out + io.err).toBe(0);
    expect(run.did.closed).toEqual(['ws-old']);
    expect(run.did.typed).toEqual([]);
    expect(keys).toEqual([]);
    expect(run.did.signals).toEqual(owned ? [] : ['50002:SIGTERM']);
  });

  test('a dev-mode restart records the mark and the caller it admitted', async () => {
    const fixture = makeFixture(withoutChannel('worker'));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
    });
    const { sources } = makeHarness(fixture);
    const recorded = () => readAgents(fixture.home).find((agent) => agent.reach.seat === 'worker');

    // A seat the gate refuses, folded into a warning: the restart proceeds, and its registry
    // write says which mode it ran in and who it admitted — not `dev_mode: false`.
    const folded = testIo(fixture.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' });
    folded.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runRestart(['worker'], folded, sources)).toBe(0);
    expect(folded.err).toBe('team restart: warning: only the owner or `leads` restarts a seat; this call is helper; dev mode continues\n');
    expect(recorded()?.provenance.dev_mode).toBe(true);
    expect(recorded()?.provenance.dev_mode_by).toBe('helper');
  });

  test('a lead\'s restart in force leaves an existing mark, and the owner\'s restart takes it off', async () => {
    /** The worker ready on `pane-old`, its record marked as a folded run wrote it. The lead is
     *  on the roster, as a launched team lists it: the gate reads the record, not the file. */
    function marked(): { fixture: Fixture; sources: RestartSources; recorded(): ReturnType<typeof readAgents>[number] | undefined } {
      const fixture = makeFixture();
      updateState(fixture.dir, (state) => {
        const session = (state.sessions.acme ??= emptySession());
        session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
        session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      });
      const loaded = loadTeamFile(fixture.root, { home: fixture.home });
      if (!loaded.ok) throw new Error('fixture team does not validate');
      const seat = (name: string) => loaded.team.seats.find((item) => item.name === name)!;
      registerLaunch({ home: fixture.home, team: loaded.team, root: fixture.root, by: 'owner' }, seat('lead'), 'pane-lead');
      registerLaunch({ home: fixture.home, team: loaded.team, root: fixture.root, by: 'helper', devMode: true }, seat('worker'), 'pane-old');
      return {
        fixture,
        sources: makeHarness(fixture).sources,
        recorded: () => readAgents(fixture.home).find((agent) => agent.reach.seat === 'worker'),
      };
    }

    // A lead's restart in force is routine: it re-points the record and leaves the mark for the
    // owner. The owner's own restart is the write that answers the finding.
    const byLead = marked();
    const lead = testIo(byLead.fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
    expect(await runRestart(['worker'], lead, byLead.sources)).toBe(0);
    expect(byLead.recorded()?.provenance.dev_mode).toBe(true);
    expect(byLead.recorded()?.provenance.dev_mode_by).toBe('helper');

    const byOwner = marked();
    const owner = testIo(byOwner.fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], owner, byOwner.sources)).toBe(0);
    expect(byOwner.recorded()?.provenance.dev_mode).toBeUndefined();
    expect(byOwner.recorded()?.provenance.dev_mode_by).toBeUndefined();
  });

  test('the lead can restart another seat from its recorded pane, including from the lobby', async () => {
    const fixture = makeFixture(TEAM_YAML, { channelRegistry: false });
    const lobby = join(fixture.home, '.config', 'team', 'lobby');
    mkdirSync(join(fixture.home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.launched_file = fixture.file;
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    noteLaunchedPane(fixture.home, fixture.file, 'pane-lead', 'acme');

    const { sources } = makeHarness(fixture);
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const io = testIo(lobby, leadCaller);

    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(0);
    expect(io.out).toContain('team restart: restarted worker; pane pane-old -> pane-new\n');
  });

  test('a launched pointer to an older team file does not make the registry\'s seat undeclared', async () => {
    // The shape the power-loss note measured: the session's launched pointer names a team file
    // that no longer holds today's seats, while the registry's roster still places the seat on
    // this team. The pointer is a place, not a frozen definition: the seat is declared, so the
    // restart proceeds from the pane-proven team without a pointer fallback.
    const fixture = makeFixture(TEAM_YAML, { channelRegistry: false });
    const lobby = join(fixture.home, '.config', 'team', 'lobby');
    mkdirSync(join(fixture.home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    const olderFile = join(fixture.dir, 'team-old.yaml');
    writeFileSync(olderFile, olderTeamYaml(fixture.yaml));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.launched_file = olderFile;
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
    });
    noteLaunchedPane(fixture.home, olderFile, 'pane-lead', 'acme');
    const id = teamIdOf(fixture.root);
    upsertTeam(fixture.home, id, { project: 'acme', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    setRoster(fixture.home, id, [
      { agent: 'agt_000000000000', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
      { agent: 'agt_222222222222', seat: 'worker', role: 'implementer' },
    ]);

    const { sources, did } = makeHarness(fixture, { initialRunning: false });
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const io = testIo(lobby, leadCaller);

    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(0);
    expect(io.out).toContain('team restart: restarted worker; pane none -> pane-new\n');
    expect(did.created).toBe(1);
    // Pane-first reads the proven team directly, so the retired-pointer fallback notice is absent.
    expect(placedCallerTeam(fixture.home, io)?.root).toBe(fixture.root);
    expect(io.err).not.toContain('reading the team registered for session acme');
  });

  test('real process sources place the caller in the registry team\'s own session', async () => {
    // No `io.caller` is handed in: the placement is the walk every command makes. Under the
    // terminal host the sessionless walk names no session, so the registry authority is asked
    // with none, and each candidate is then judged by placing the caller in that candidate's own
    // session — the session-aware walk, not the sessionless one that places nobody.
    const fixture = makeFixture(TEAM_YAML, { channelRegistry: false });
    const lobby = join(fixture.home, '.config', 'team', 'lobby');
    mkdirSync(join(fixture.home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    const olderFile = join(fixture.dir, 'team-old.yaml');
    writeFileSync(olderFile, olderTeamYaml(fixture.yaml));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.launched_file = olderFile;
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
    });
    noteLaunchedPane(fixture.home, olderFile, 'pane-lead', 'acme');
    const id = teamIdOf(fixture.root);
    upsertTeam(fixture.home, id, { project: 'acme', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    setRoster(fixture.home, id, [
      { agent: 'agt_000000000000', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
      { agent: 'agt_222222222222', seat: 'worker', role: 'implementer' },
    ]);

    const { sources, did } = makeHarness(fixture, { initialRunning: false });
    const io = testIo(lobby);
    io.callerSources = leadCallerSources('acme', lobby);

    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(0);
    expect(did.created).toBe(1);
    expect(io.out).toContain('team restart: restarted worker; pane none -> pane-new\n');
    // Pane-first reads the proven team directly, so the retired-pointer fallback notice is absent.
    expect(placedCallerTeam(fixture.home, io)?.root).toBe(fixture.root);
    expect(io.err).not.toContain(`reading the team registered for session acme (${fixture.root})`);
  });

  test('a seat name on two sessions\' teams resolves by placement, not by the shared name', async () => {
    // Two registry records roster `worker`, on different sessions. The caller's own state places
    // it only on acme's team, so the other session's record is dropped by placement before the
    // one-candidate rule reads anything: a shared seat name never resolves a team by itself.
    const fixture = makeFixture(TEAM_YAML, { channelRegistry: false });
    const lobby = join(fixture.home, '.config', 'team', 'lobby');
    mkdirSync(join(fixture.home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    const olderFile = join(fixture.dir, 'team-old.yaml');
    writeFileSync(olderFile, olderTeamYaml(fixture.yaml));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.launched_file = olderFile;
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
    });
    noteLaunchedPane(fixture.home, olderFile, 'pane-lead', 'acme');
    const id = teamIdOf(fixture.root);
    upsertTeam(fixture.home, id, { project: 'acme', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    setRoster(fixture.home, id, [
      { agent: 'agt_000000000000', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
      { agent: 'agt_222222222222', seat: 'worker', role: 'implementer' },
    ]);
    // The second session's team: a checkout of its own holding a valid file that declares the
    // same seat name, recorded against a session the caller does not stand in.
    const beta = makeFixture();
    writeFileSync(beta.file, beta.yaml.replace(/^project: acme$/m, 'project: beta'));
    const betaId = teamIdOf(beta.root);
    upsertTeam(fixture.home, betaId, { project: 'beta', session: 'beta-sess', root: beta.root, at: NOW.toISOString() });
    setRoster(fixture.home, betaId, [
      { agent: 'agt_444444444444', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_555555555555', seat: 'worker', role: 'implementer' },
    ]);

    const { sources, did } = makeHarness(fixture, { initialRunning: false });
    const io = testIo(lobby);
    io.callerSources = leadCallerSources('acme', lobby);

    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(0);
    expect(did.created).toBe(1);
    expect(io.out).toContain('team restart: restarted worker; pane none -> pane-new\n');
    // Pane-first reads the proven team directly, so the retired-pointer fallback notice is absent.
    expect(placedCallerTeam(fixture.home, io)?.root).toBe(fixture.root);
    expect(io.err).not.toContain(`reading the team registered for session acme (${fixture.root})`);
    expect(io.err).not.toContain(beta.root);
  });

  test('two registry teams on the run\'s session keep the seat refused rather than guessing', async () => {
    // Both records carry the session the run names, so neither is narrowed away: the seat is
    // refused before either file is read. A second record whose file cannot be read is still a
    // candidate — it can neither collapse the ambiguity nor be skipped in favour of the first.
    const fixture = makeFixture(TEAM_YAML, { channelRegistry: false });
    const lobby = join(fixture.home, '.config', 'team', 'lobby');
    mkdirSync(join(fixture.home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    const olderFile = join(fixture.dir, 'team-old.yaml');
    writeFileSync(olderFile, olderTeamYaml(fixture.yaml));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.launched_file = olderFile;
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
    });
    noteLaunchedPane(fixture.home, olderFile, 'pane-lead', 'acme');
    const id = teamIdOf(fixture.root);
    upsertTeam(fixture.home, id, { project: 'acme', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    setRoster(fixture.home, id, [
      { agent: 'agt_000000000000', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
      { agent: 'agt_222222222222', seat: 'worker', role: 'implementer' },
    ]);
    // The second record carries the same session; its file is not even readable as a team.
    const otherRoot = join(fixture.base, 'beta');
    mkdirSync(join(otherRoot, '.agents'), { recursive: true });
    writeFileSync(join(otherRoot, '.agents', 'team.yaml'), 'format: 99\nproject: beta\n');
    const otherId = teamIdOf(otherRoot);
    upsertTeam(fixture.home, otherId, { project: 'beta', session: 'acme', root: otherRoot, at: NOW.toISOString() });
    setRoster(fixture.home, otherId, [{ agent: 'agt_444444444444', seat: 'worker', role: 'implementer' }]);

    // A third team records the caller but not worker: pane-first is unproven while the two worker candidates stay ambiguous.
    const shadowRoot = join(fixture.base, 'placement-shadow');
    const shadowDir = join(shadowRoot, '.agents');
    mkdirSync(shadowDir, { recursive: true });
    writeFileSync(join(shadowDir, 'team.yaml'), olderTeamYaml(fixture.yaml));
    updateState(shadowDir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-shadow-lead' };
    });
    upsertTeam(fixture.home, teamIdOf(shadowRoot), { project: 'placement-shadow', session: 'acme', root: shadowRoot, at: NOW.toISOString() });

    const { sources, did } = makeHarness(fixture, { initialRunning: false });
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const io = testIo(lobby, leadCaller);

    expect(placedCallerTeam(fixture.home, io)).toBeNull();
    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(1);
    expect(did.created).toBe(0);
    expect(io.err).toBe('team restart: worker is not a signed declared seat\n');
  });

  test('a registry team that names the session but cannot be read keeps the configuration refusal', async () => {
    // Exactly one record carries the session and its own team file does not load. The read is
    // not skipped back to the pointer: the run reports that configuration failure, the same
    // refusal the pointer's own file would get, and starts nothing.
    const fixture = makeFixture(TEAM_YAML, { channelRegistry: false });
    const lobby = join(fixture.home, '.config', 'team', 'lobby');
    mkdirSync(join(fixture.home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    const olderFile = join(fixture.dir, 'team-old.yaml');
    writeFileSync(olderFile, olderTeamYaml(fixture.yaml));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.launched_file = olderFile;
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
    });
    noteLaunchedPane(fixture.home, olderFile, 'pane-lead', 'acme');
    const id = teamIdOf(fixture.root);
    upsertTeam(fixture.home, id, { project: 'acme', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    setRoster(fixture.home, id, [
      { agent: 'agt_000000000000', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
      { agent: 'agt_222222222222', seat: 'worker', role: 'implementer' },
    ]);
    // The record's own team file no longer validates.
    writeFileSync(fixture.file, 'format: 99\nproject: acme\n');

    const { sources, did } = makeHarness(fixture, { initialRunning: false });
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const io = testIo(lobby, leadCaller);

    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(2);
    expect(did.created).toBe(0);
  });

  test('a launched pointer to an older team file falls back to the team the folder holds', async () => {
    // The same stale pointer, run from the checkout: the folder's own team is the second
    // authority that declares the seat, and the restart proceeds there.
    const fixture = makeFixture(withoutChannel('worker'), { channelRegistry: false });
    const olderFile = join(fixture.dir, 'team-old.yaml');
    writeFileSync(olderFile, olderTeamYaml(fixture.yaml));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.launched_file = olderFile;
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
    });
    noteLaunchedPane(fixture.home, olderFile, 'pane-lead', 'acme');
    const { sources, did } = makeHarness(fixture, { initialRunning: false });
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const io = testIo(fixture.root, leadCaller);

    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(0);
    expect(io.out).toContain('team restart: restarted worker; pane none -> pane-new\n');
    expect(did.created).toBe(1);
    expect(io.err).toContain('reading the team this folder holds');
  });

  test('a launched pointer to an older team file keeps refusing a seat nothing declares', async () => {
    // The fallback never invents a declaration: a seat in neither the pointer's team, the
    // folder's team nor the registry's roster gets the same refusal as today.
    const fixture = makeFixture();
    const olderFile = join(fixture.dir, 'team-old.yaml');
    writeFileSync(olderFile, olderTeamYaml(fixture.yaml));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.launched_file = olderFile;
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    });
    noteLaunchedPane(fixture.home, olderFile, 'pane-lead', 'acme');
    const { sources } = makeHarness(fixture, { initialRunning: false });
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const io = testIo(fixture.root, leadCaller);

    const code = await runRestart(['ghost'], io, sources);
    expect(code).toBe(1);
    expect(io.err).toBe('team restart: ghost is not a signed declared seat\n');
  });

  test('the lead can start a seat the file lists and no pane holds', async () => {
    // The check names `team restart <seat>` for a seat that is in the file and not running, so a
    // lead must be able to run it with no record and no agent to stop: the map admits the team's
    // leads, and the seat starts where nothing was closed.
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    });
    const { sources, did } = makeHarness(fixture, { initialRunning: false });
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const io = testIo(fixture.root, leadCaller);

    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(0);
    expect(io.out).toContain('team restart: restarted worker; pane none -> pane-new\n');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(1);
  });

  test('check names the lead for the restart it prints, and the restart gate admits that lead', async () => {
    // The missing-seat line prints `team restart <seat>` with `who: the team's lead`. That is the
    // map's own row (`restart: owner-or-leads`) answered by the function `restart.ts` calls, so a
    // lead must be able to run the line as printed. `team add` is the owner's alone — the owner
    // writes a seat into the file — and the check names it nowhere: the two acts are different
    // rows, and a lead reading the line is handed the one it can run. The team is registered with
    // its roster, the shape a launched team has on this machine, not the file-declaration fallback
    // the test above reads.
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
    });
    const id = teamIdOf(fixture.root);
    upsertTeam(fixture.home, id, { project: 'acme', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    setRoster(fixture.home, id, [
      { agent: 'agt_000000000000', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
    ]);
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const opsCaller: Caller = { kind: 'seat', name: 'ops', pane: 'pane-ops', session: 'acme' };

    const { sources, did } = makeHarness(fixture, { initialRunning: false });
    const checkIo = testIo(fixture.root, leadCaller);
    const code = runTeamCheck({}, checkIo, {
      live: () => ({
        running: true,
        agents: [
          { name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: fixture.root },
          { name: 'ops', agent: 'claude-code', pane: 'pane-ops', workspace: 'ws-ops', status: 'idle', cwd: fixture.root },
        ],
        workspaces: [
          { id: 'ws-lead', label: 'lead' },
          { id: 'ws-ops', label: 'ops' },
        ],
        screens: { 'pane-lead': CLAUDE_IDLE, 'pane-ops': CLAUDE_IDLE },
      }),
      branch: () => 'main',
      standing: (at) => approvalStanding(at, fixture.home),
      now: () => NOW,
      home: fixture.home,
    });
    expect(code).toBe(1);
    expect(checkIo.out).toContain(
      'difference: worker is in the file and is not running\n  repair: team restart worker\n  who: the team\'s lead\n',
    );
    expect(checkIo.out).not.toContain('team add');

    // The gate behind the printed command, in the registry-listed shape: the roster's `leads`
    // mark admits the lead, and the default rule also admits the placed operator and `team add`.
    const loaded = loadTeamFile(fixture.root, { home: fixture.home });
    if (!loaded.ok) throw new Error('fixture team does not validate');
    const standingOfLead = standingOf(fixture.dir, 'acme', leadCaller);
    const standingOfOps = standingOf(fixture.dir, 'acme', opsCaller);
    expect(gateVerdict(leadCaller, loaded.team, fixture.root, fixture.home, 'restart', standingOfLead, () => NOW)).toEqual({ kind: 'ok' });
    expect(gateVerdict(opsCaller, loaded.team, fixture.root, fixture.home, 'restart', standingOfOps, () => NOW)).toEqual({ kind: 'ok' });
    expect(gateVerdict(leadCaller, loaded.team, fixture.root, fixture.home, 'add', standingOfLead, () => NOW)).toEqual({ kind: 'ok' });
    expect(gateVerdict({ kind: 'owner' }, loaded.team, fixture.root, fixture.home, 'add', { session: 'acme' }, () => NOW)).toEqual({ kind: 'ok' });

    // And the lead runs the line as printed: the seat starts where nothing was closed.
    const io = testIo(fixture.root, leadCaller);
    expect(await runRestart(['worker'], io, sources)).toBe(0);
    expect(io.out).toContain('team restart: restarted worker; pane none -> pane-new\n');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(1);
  });

  test('--self from the seat\'s own pane queues the restart, returns at once, and signs the request', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready', pane: 'pane-worker', workspace: 'ws-worker', launched: { shell: 701, cli: [801] }, agent_session: 'conv-worker',
      } as never;
    });
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme' });

    const code = await runRestart(['worker', '--self'], io, sources);
    expect(code).toBe(0);
    expect(io.out).toBe('worker: restart queued; the daemon relaunches it with its conversation conv-worker once its turn ends and its input line is empty\n');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
    const request = JSON.parse(readFileSync(selfRestartPath(fixture.dir, 'acme', 'worker'), 'utf8'));
    expect(request).toMatchObject({ format: 1, seat: 'worker', session: 'acme', conversation: 'conv-worker', pane: 'pane-worker', launched: JSON.stringify({ shell: 701, cli: [801] }) });
    expect(request.signature).toMatch(/^[0-9a-f]+$/);
  });

  test('--self for a seat whose line cannot carry its conversation queues nothing', async () => {
    const yaml = TEAM_YAML.replace(
      '    name: worker\n    label: worker\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude --model claude-opus-5-5\n',
      '    name: worker\n    label: worker\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude --model claude-opus-5-5 --session-id 0b9e4f7a-1c2d-4e3f-8a5b-6c7d8e9f0a1b\n',
    );
    const fixture = makeFixture(yaml);
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready', pane: 'pane-worker', workspace: 'ws-worker', launched: { shell: 701, cli: [801] }, agent_session: 'conv-worker',
      } as never;
    });
    const { sources } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme' });
    expect(await runRestart(['worker', '--self'], io, sources)).toBe(1);
    expect(io.err).toContain('a self-restart never starts a fresh one, so nothing was queued');
    expect(existsSync(selfRestartPath(fixture.dir, 'acme', 'worker'))).toBe(false);
    // On a launcher the `launch:` text is never run, so the same legacy line queues fine.
    const onLauncher = makeFixture(yaml.replace('--session-id 0b9e4f7a-1c2d-4e3f-8a5b-6c7d8e9f0a1b\n', '--session-id 0b9e4f7a-1c2d-4e3f-8a5b-6c7d8e9f0a1b\n    launcher: claude-code\n    cwd: .\n'));
    updateState(onLauncher.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready', pane: 'pane-worker', workspace: 'ws-worker', launched: { shell: 701, cli: [801] }, agent_session: 'conv-worker',
      } as never;
    });
    const launcherIo = testIo(onLauncher.root, { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme' });
    expect(await runRestart(['worker', '--self'], launcherIo, makeHarness(onLauncher).sources), launcherIo.err).toBe(0);
    expect(existsSync(selfRestartPath(onLauncher.dir, 'acme', 'worker'))).toBe(true);
    // A legacy `--continue` or `--resume <other id>` on a launcher seat's unused line queues too.
    for (const legacy of ['--continue', '--resume 0b9e4f7a-1c2d-4e3f-8a5b-6c7d8e9f0a1b']) {
      const other = makeFixture(yaml.replace('--session-id 0b9e4f7a-1c2d-4e3f-8a5b-6c7d8e9f0a1b\n', `${legacy}\n    launcher: claude-code\n    cwd: .\n`));
      updateState(other.dir, (state) => {
        (state.sessions.acme ??= emptySession()).seats.worker = {
          stage: 'ready', pane: 'pane-worker', workspace: 'ws-worker', launched: { shell: 701, cli: [801] }, agent_session: 'conv-worker',
        } as never;
      });
      const otherIo = testIo(other.root, { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme' });
      expect(await runRestart(['worker', '--self'], otherIo, makeHarness(other).sources), otherIo.err).toBe(0);
      expect(existsSync(selfRestartPath(other.dir, 'acme', 'worker'))).toBe(true);
    }
  });

  test('--self for another seat\'s pane is refused: no seat queues another\'s restart', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.worker = { stage: 'ready', pane: 'pane-worker', workspace: 'ws-worker', launched: { shell: 701, cli: [801] }, agent_session: 'conv-worker' } as never;
    });
    const { sources } = makeHarness(fixture);
    // The lead names the worker; the worker stands on another pane than its record.
    for (const caller of [
      { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' },
      { kind: 'seat', name: 'worker', pane: 'pane-other', session: 'acme' },
    ] as Caller[]) {
      const io = testIo(fixture.root, caller);
      expect(await runRestart(['worker', '--self'], io, sources)).toBe(1);
      expect(io.err).toContain('--self restarts only the seat this call runs as, from its own recorded pane');
    }
    expect(existsSync(selfRestartPath(fixture.dir, 'acme', 'worker'))).toBe(false);
    const json = testIo(fixture.root, { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme' });
    expect(await runRestart(['worker', '--self', '--resume', 'conv-worker'], json, sources)).toBe(2);
    expect(json.err).toContain('--self takes no other option');
  });

  test('a self-restart with no conversation to resume does not run: nothing is stopped', async () => {
    const fixture = makeFixture(withoutChannel('worker'));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', agent_session: 'conv-worker' };
    });
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });
    const request = { seat: 'worker', pane: 'pane-old', launched: 'null', conversation: 'conv-worker' };
    expect(await runRestart(['worker', '--json'], io, sources, { selfRequest: request })).toBe(1);
    expect(io.out).toContain('"id": "restart.continuity"');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
    // A request for another seat restarts nothing either.
    const other = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], other, sources, { selfRequest: { ...request, seat: 'ops' } })).toBe(1);
    expect(other.err).toContain('restarts no other seat');
  });

  test('refuses self-restart from a seat caller', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    });
    const { sources, did } = makeHarness(fixture);
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const io = testIo(fixture.root, leadCaller);

    const code = await runRestart(['lead'], io, sources);
    expect(code).toBe(1);
    expect(io.err).toBe('team restart: the lead cannot restart its own recorded pane; another `leads` seat (or the owner) restarts it\n');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  test('a lead --abandon closes a blocked non-lead seat, refuses a working seat and the orchestrator, and the operator may restart', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };

    // 1. Refuses --abandon on the orchestrator's seat. The operator seat is the lead's.
    const leadRun = makeHarness(fixture, { workerScreen: 'permission' });
    const ioOpsOnLead = testIo(fixture.root, { kind: 'seat', name: 'ops', pane: 'pane-ops', session: 'acme' });
    expect(await runRestart(['lead', '--abandon'], ioOpsOnLead, leadRun.sources)).toBe(1);
    expect(ioOpsOnLead.err).toContain("does not abandon the orchestrator's seat");

    // 2. Refuses --abandon on a working seat from a lead caller
    const workingRun = makeHarness(fixture, { workerScreen: 'working', workerStatus: 'working' });
    const ioWorking = testIo(fixture.root, leadCaller);
    expect(await runRestart(['worker', '--abandon'], ioWorking, workingRun.sources)).toBe(1);
    expect(ioWorking.err).toBe("team restart: worker is working; a seat's --abandon leaves it (the owner's --abandon closes it)\n");
    expect(workingRun.did.closed).toEqual([]);

    // 3. Succeeds with --abandon on a blocked seat from a lead caller without typing
    const blockedRun = makeHarness(fixture, { workerScreen: 'permission', workerStatus: 'blocked' });
    const ioBlocked = testIo(fixture.root, leadCaller);
    expect(await runRestart(['worker', '--abandon'], ioBlocked, blockedRun.sources)).toBe(0);
    expect(blockedRun.did.typed).toEqual([]);
    expect(blockedRun.did.closed).toEqual(['ws-old']);
    expect(ioBlocked.out).toContain('team restart: restarted worker; pane pane-old -> pane-new\n');

    // 4. The placed operator is admitted to restart another seat. The map row still names `leads`;
    //    the default rule admits the operator at the gate.
    // The host lists the seat on its first pane again; its record names that pane.
    updateState(fixture.dir, (state) => { state.sessions.acme!.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' }; });
    const opsRun = makeHarness(fixture);
    const ioOps = testIo(fixture.root, { kind: 'seat', name: 'ops', pane: 'pane-ops', session: 'acme' });
    expect(await runRestart(['worker'], ioOps, opsRun.sources)).toBe(0);
    expect(ioOps.out).toContain('team restart: restarted worker');
  });

  test('a seat holding unsent text is restarted: the text is copied, the pane closed without typing, and the text pasted back', async () => {
    const fixture = makeFixture();
    const busyRun = makeHarness(fixture, { workerScreen: 'unsent' });
    const ioBusy = testIo(fixture.root, { kind: 'owner' });
    const copy = join(fixture.dir, 'restart-drafts', 'acme', 'worker.draft');
    expect(await runRestart(['worker'], ioBusy, busyRun.sources)).toBe(0);
    // Nothing was typed into the old box: the workspace closed, and the paste went to the new
    // pane only after it was ready.
    expect(busyRun.did.typed).toEqual([]);
    expect(busyRun.did.closed).toEqual(['ws-old']);
    expect(busyRun.did.created).toBe(1);
    expect(busyRun.did.pasted).toEqual(['\x1b[200~draft\x1b[201~']);
    expect(existsSync(copy)).toBe(false);
    expect(ioBusy.out).toContain(`worker: input box: holds unsent text, copied to ${copy} and pasted back once the new pane is ready\n`);
    expect(ioBusy.out).toContain('worker: unsent text pasted back\n');
    expect(ioBusy.out).toContain('team restart: restarted worker; pane pane-old -> pane-new\n');
    expect(readFileSync(join(fixture.dir, 'team.log'), 'utf8')).toContain('restart [owner] worker: unsent text pasted back\n');

    // Preflight doctor failure leaves the running seat untouched
    const docRun = makeHarness(fixture, { doctorVersion: null });
    const ioDoc = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], ioDoc, docRun.sources)).toBe(1);
    expect(docRun.did.typed).toEqual([]);
    expect(docRun.did.closed).toEqual([]);
    expect(docRun.did.created).toBe(0);
  });

  test('a multi-line unsent draft is refused: its rows cannot be told from a soft wrap', async () => {
    const fixture = makeFixture();
    // The box draws the draft's rows at its own indent, exactly as a one-line draft the composer
    // word-wrapped would draw: the screen cannot say which break is a newline, so nothing is
    // copied and the pane is left as it is.
    const draft = 'first line\nsecond line\n\nfourth line';
    const run = makeHarness(fixture, { workerScreen: 'unsent', workerDraft: draft });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(io.err).toBe('team restart: worker holds unsent text in its input box over more than one drawn row, where a soft wrap cannot be told from a newline; left as it is (the owner clears it in its pane, or team restart worker --abandon closes it)\n');
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(run.did.pasted).toEqual([]);
    expect(existsSync(join(fixture.dir, 'restart-drafts', 'acme', 'worker.draft'))).toBe(false);
  });

  test('a draft that cannot be copied faithfully still refuses the restart, and nothing is closed', async () => {
    const fixture = makeFixture();
    const chip = makeHarness(fixture, { workerScreen: 'unsent', workerDraft: '[Pasted text #2 +7 lines]' });
    const ioChip = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], ioChip, chip.sources)).toBe(1);
    expect(ioChip.err).toBe('team restart: worker holds unsent text in its input box behind a paste chip; left as it is (the owner clears it in its pane, or team restart worker --abandon closes it)\n');
    expect(chip.did.closed).toEqual([]);
    expect(chip.did.created).toBe(0);

    // A seat herdr reports mid-turn keeps the old word: its turn is not the restart's to end.
    const working = makeHarness(fixture, { workerScreen: 'unsent', workerStatus: 'working' });
    const ioWorking = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], ioWorking, working.sources)).toBe(1);
    expect(ioWorking.err).toBe('team restart: worker holds unsent text in its input box; left as it is\n');
    expect(working.did.closed).toEqual([]);
  });

  test('an earlier copy with different text is never overwritten: the restart refuses and the old copy keeps its words', async () => {
    const fixture = makeFixture();
    const copy = join(fixture.dir, 'restart-drafts', 'acme', 'worker.draft');
    mkdirSync(join(fixture.dir, 'restart-drafts', 'acme'), { recursive: true });
    writeFileSync(copy, 'older unsent text');
    const run = makeHarness(fixture, { workerScreen: 'unsent' });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(io.err).toBe(`team restart: worker holds unsent text and a different copy already sits at ${copy}; left as it is\n`);
    expect(readFileSync(copy, 'utf8')).toBe('older unsent text');
    expect(run.did.closed).toEqual([]);
  });

  test('a paste the new pane never draws back is named, and its copy stays', async () => {
    const fixture = makeFixture();
    const run = makeHarness(fixture, { workerScreen: 'unsent', pasteDrops: true });
    const io = testIo(fixture.root, { kind: 'owner' });
    const copy = join(fixture.dir, 'restart-drafts', 'acme', 'worker.draft');
    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(existsSync(copy)).toBe(true);
    expect(readFileSync(copy, 'utf8')).toBe('draft');
    expect(io.out).toContain(`worker: the unsent text could not be pasted back (the pasted text did not read back as its rows); its copy is at ${copy}\n`);
    expect(io.out).toContain('team restart: restarted worker; pane pane-old -> pane-new\n');
  });

  test('refuses a busy seat without --abandon, and refuses when preflight fails before stopping the seat', async () => {
    const fixture = makeFixture();
    const busyRun = makeHarness(fixture, { workerScreen: 'working', workerStatus: 'working' });
    const ioBusy = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], ioBusy, busyRun.sources)).toBe(1);
    expect(ioBusy.err).toBe('team restart: worker is working; left as it is\n');
    expect(busyRun.did.closed).toEqual([]);
    expect(busyRun.did.signals).toEqual([]);
    expect(busyRun.did.created).toBe(0);

    // Preflight doctor failure leaves the running seat untouched
    const docRun = makeHarness(fixture, { doctorVersion: null });
    const ioDoc = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], ioDoc, docRun.sources)).toBe(1);
    expect(docRun.did.typed).toEqual([]);
    expect(docRun.did.closed).toEqual([]);
    expect(docRun.did.created).toBe(0);
  });

  // A turn that ended in a model or quota error leaves the CLI at its own empty prompt: nothing
  // waits for an answer, whatever the transcript above it says. Refused three times as "blocked at
  // a prompt" (2026-11-28 and 29); the screens are those panes', as captured.
  describe('a seat whose last turn ended in an error', () => {
    const KIMI = readFileSync(new URL('./fixtures/fallback-reads/claude-code/model-fault-kimi-ansi.txt', import.meta.url), 'utf8');
    const GLM_ECHO = '❯ team: 11 unread messages waiting — read them all with: team drops --read --seat worker [w:9cfb]';
    const GLM_FULL = '  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7] · /clear to start fresh';
    const GLM = (box: string): string => `${GLM_ECHO}\n${GLM_FULL}\n\n${claudeBox(box)}`;
    const CONNECTION = readFileSync(new URL('./fixtures/claude-code/provider-error.txt', import.meta.url), 'utf8');
    const PERMISSION = readFileSync(new URL('./fixtures/claude-code/2.1.289/permission-create-ansi.txt', import.meta.url), 'utf8');
    const BLOCKED = 'team restart: worker is blocked at a prompt, which team never answers; left as it is\n';

    for (const [name, text] of [
      ['a model error, its box showing the CLI\'s own placeholder', KIMI],
      ['a full context and a quota refusal, with an empty box', GLM('')],
      ['a lost connection, with an empty box', CONNECTION],
    ] as const) {
      for (const status of ['idle', 'done']) {
        test(`${name}, is restarted without typing (${status})`, async () => {
          const runFixture = makeFixture();
          const run = makeHarness(runFixture, { workerText: text, workerStatus: status });
          const io = testIo(runFixture.root, { kind: 'owner' });
          expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
          expect(run.did.typed).toEqual([]);
          expect(run.did.closed).toEqual(['ws-old']);
          expect(run.did.created).toBe(1);
        });
      }
    }

    // The last inspection is not the close: the machine and endpoint checks run between them.
    for (const [name, text, change] of [
      ['a person types', GLM(''), (run: ReturnType<typeof makeHarness>) => { run.sources.screen = () => readScreen('claude-code', GLM('wait')); run.sources.screenText = () => GLM('wait'); }],
      ['a permission dialog opens', GLM(''), (run: ReturnType<typeof makeHarness>) => { run.sources.screen = () => ({ kind: 'permission' }); run.sources.screenText = () => PERMISSION; }],
      ['the screen cannot be read', KIMI, (run: ReturnType<typeof makeHarness>) => { run.sources.screen = () => ({ kind: 'unknown' }); run.sources.screenText = () => undefined; }],
      ['a turn starts', KIMI, (run: ReturnType<typeof makeHarness>) => { const listed = run.sources.agents; run.sources.agents = (at) => (listed(at) ?? []).map((one) => (one.name === 'worker' ? { ...one, status: 'working' } : one)); }],
      ['the conversation changes', GLM(''), (run: ReturnType<typeof makeHarness>) => { const listed = run.sources.agents; run.sources.agents = (at) => (listed(at) ?? []).map((one) => (one.name === 'worker' ? { ...one, session: 'ses_other' } : one)); }],
      ['the pane list cannot be read', GLM(''), (run: ReturnType<typeof makeHarness>) => { run.sources.agents = () => null; }],
      ['a person types into an idle seat', undefined, (run: ReturnType<typeof makeHarness>) => { run.sources.screen = () => ({ kind: 'unsent' }); run.sources.screenText = () => claudeBox('wait'); }],
    ] as const) {
      test(`${name} between the last inspection and the close: nothing is closed or signalled`, async () => {
        const runFixture = makeFixture();
        const run = makeHarness(runFixture, { workerSession: 'ses_kept', ...(text === undefined ? {} : { workerText: text }) });
        let reads = 0;
        run.sources.machine = () => {
          reads += 1;
          if (reads === 2) change(run);
          return { loadPerCore: 0.1, memoryFree: 90, diskFree: 900e9, swapTotal: 9e9, swapFree: 9e9, swapUsed: 0 };
        };
        const io = testIo(runFixture.root, { kind: 'owner' });
        expect(await runRestart(['worker'], io, run.sources)).toBe(1);
        expect(reads).toBe(2);
        expect(io.err).toContain('worker could not be stopped; left as it is');
        expect(io.out).toContain('; nothing was signalled');
        expect(run.did.closed).toEqual([]);
        expect(run.did.signals).toEqual([]);
        expect(run.did.created).toBe(0);
      });
    }

    test('a person\'s text in the box under the error is refused, and named as text', async () => {
      const runFixture = makeFixture();
      const run = makeHarness(runFixture, { workerText: GLM('keep this thought'), workerStatus: 'idle' });
      const io = testIo(runFixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, run.sources)).toBe(1);
      expect(io.err).toBe('team restart: worker holds unsent text in its input box; left as it is\n');
      expect(run.did.closed).toEqual([]);
    });

    test('a turn that is running, or an error with no readable box, is refused', async () => {
      const busyFixture = makeFixture();
      const busy = makeHarness(busyFixture, { workerText: GLM(''), workerStatus: 'working' });
      const busyIo = testIo(busyFixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], busyIo, busy.sources)).toBe(1);
      expect(busy.did.closed).toEqual([]);
      const noBoxFixture = makeFixture();
      const noBox = makeHarness(noBoxFixture, { workerText: 'API Error: Connection lost mid-response. The response above may be incomplete.\n', workerStatus: 'idle' });
      const noBoxIo = testIo(noBoxFixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], noBoxIo, noBox.sources)).toBe(1);
      expect(noBoxIo.err).toBe(BLOCKED);
      expect(noBox.did.closed).toEqual([]);
    });

    test('a permission dialog is cancelled by SIGTERM and restarted without answering it', async () => {
      const runFixture = makeFixture();
      const run = makeHarness(runFixture, { workerText: PERMISSION, workerStatus: 'blocked' });
      const io = testIo(runFixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, run.sources), io.out + io.err).toBe(0);
      expect(run.did.signals).toEqual(['11:SIGTERM']);
      expect(run.did.typed).toEqual([]);
      expect(run.did.closed).toEqual(['ws-old']);
      expect(run.did.created).toBe(1);
    });

    for (const kind of ['login', 'trust'] as const) {
      test(`a ${kind} dialog is stopped without answering it`, async () => {
        const runFixture = makeFixture();
        const frame = readFileSync(new URL(kind === 'login'
          ? './fixtures/claude-code/2.1.331/not-logged-in.txt'
          : './fixtures/claude-code/2.1.289/trust-plain.txt', import.meta.url), 'utf8');
        expect(readScreen('claude-code', frame).kind).toBe(kind);
        const run = makeHarness(runFixture, { workerStatus: 'blocked', workerText: frame });
        const keys: string[] = [];
        run.sources.launch!.sendKey = (_session, pane, key) => { keys.push(`${pane}:${key}`); return true; };
        run.sources.launch!.pressEnter = (_session, pane) => { keys.push(`${pane}:Enter`); return true; };
        const io = testIo(runFixture.root, { kind: 'owner' });
        expect(await runRestart(['worker'], io, run.sources), io.out + io.err).toBe(0);
        expect(io.err).toBe('');
        expect(run.did.signals).toEqual(['11:SIGTERM']);
        expect(run.did.typed).toEqual([]);
        expect(keys).toEqual([]);
        expect(run.did.closed).toEqual(['ws-old']);
        expect(io.out).toContain(kind === 'login'
          ? 'stopped cleanly via SIGTERM from owner-reserved login dialog (never answered)'
          : 'stopped cleanly via SIGTERM from trust dialog (no key sent)');
      });
    }
  });

  test('never launches beside a pane that failed to close or holds a replaced process', async () => {
    const fixture = makeFixture();
    const closeFail = makeHarness(fixture, { closeFails: true });
    const ioClose = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], ioClose, closeFail.sources)).toBe(1);
    expect(closeFail.did.created).toBe(0);

    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        launched: { shell: 100, cli: [200] },
      };
    });
    const replaced = makeHarness(fixture);
    replaced.sources.upLaunch.processInfo = () => ({ shell: 100, foreground: [999] });
    const ioReplaced = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], ioReplaced, replaced.sources)).toBe(1);
    expect(ioReplaced.err).toBe('team restart: worker has a process in its old pane that is not the signed seat; left as it is\n');
    expect(replaced.did.closed).toEqual([]);
    expect(replaced.did.created).toBe(0);
  });

  test('refuses unknown and temporary seats, and a held run-lock; supports --dry-run', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats['worker-tmp-1'] = { stage: 'ready', temporary: { like: 'worker', until: 'result:out.md' } };
    });
    const { sources, did } = makeHarness(fixture);

    const ioUnknown = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['no-such-seat'], ioUnknown, sources)).toBe(1);
    expect(ioUnknown.err).toBe('team restart: no-such-seat is not a signed declared seat\n');

    const ioTemp = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker-tmp-1'], ioTemp, sources)).toBe(1);
    expect(ioTemp.err).toBe('team restart: worker-tmp-1 is a temporary copy; use team remove worker-tmp-1 then team add --temporary --like worker\n');

    // Dry run
    const ioDry = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--dry-run'], ioDry, sources)).toBe(0);
    expect(ioDry.out).toContain('stop worker in pane-old (free)\n');
    expect(ioDry.out).toContain('dry run: nothing was run\n');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);

    // Run lock held
    mkdirSync(join(fixture.dir, 'seat-locks', 'acme'), { recursive: true });
    writeFileSync(seatLockPath(fixture.dir, 'acme', '.run'), `${process.pid} 0a1b2c3d\n`);
    const ioLocked = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], ioLocked, sources)).toBe(1);
    expect(ioLocked.err).toContain('another session-mutating run is holding');
  });

  // `remove --keep` writes the sign-off into the registry's record when the team lives there, and
  // leaves `.agents/team.yaml` as it was. A seat that leads the team restarts the stopped seat
  // from its own pane: the run reads the launched pointer through the seam, so the mark it
  // clears is the registry's own — in the same write that records the launch — and the stale
  // file beside it is left exactly as it was launched.
  test('a team\'s lead revives a registry team\'s stopped seat, clearing the registry mark the pointer leads to', async () => {
    const fixture = makeFixture(withoutChannel('worker'));
    intoRegistry(fixture.root, fixture.home);
    const stored = storedTeam(fixture.root, fixture.home);
    if (stored === null) throw new Error('the fixture team is not in the registry');
    await underRegistry(async () => {
      expect(writeTeamText(fixture.file, markStopped(stored.text, 'worker'), { home: fixture.home, command: 'remove' }))
        .toEqual({ ok: true, target: 'registry' });
      // The mark is the registry's; the file the session was launched from is exactly as launched.
      expect(storedTeam(fixture.root, fixture.home)?.text ?? '').toContain('stopped: true');
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);

      updateState(fixture.dir, (state) => {
        const session = (state.sessions.acme ??= emptySession());
        session.launched_file = fixture.file;
        session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
        session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
      });
      noteLaunchedPane(fixture.home, fixture.file, 'pane-lead', 'acme');

      const { sources, did } = makeHarness(fixture);
      const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
      expect(await runRestart(['worker'], io, sources), io.err).toBe(0);
      expect(io.err).toBe('');
      expect(io.out).toContain('team restart: restarted worker; pane pane-old -> pane-new\n');
      // The mark the restart cleared is the registry's, and the stale file is untouched.
      expect(seatIsStopped(storedTeam(fixture.root, fixture.home)?.text ?? '', 'worker')).toBe(false);
      // The write cleared that seat's mark and no other: the fixture's own signed-off seat stands.
      expect(seatIsStopped(storedTeam(fixture.root, fixture.home)?.text ?? '', 'parked-seat')).toBe(true);
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);
      expect(did.typed).toEqual([]);
      expect(did.signals.some((one) => one.endsWith(':SIGTERM'))).toBe(true);
      expect(did.closed).toEqual(['ws-old']);
      expect(did.created).toBe(1);
      const after = readState(fixture.dir).sessions.acme?.seats.worker;
      expect(after?.stage).toBe('ready');
      expect(after?.pane).toBe('pane-new');
    });
  });

  // The owner's own terminal carries no launched pointer: the same mark is read from the registry
  // itself, and the owner's restart clears and relaunches the seat the same way.
  test('the owner revives a registry team\'s stopped seat from the owner\'s own terminal', async () => {
    const fixture = makeFixture();
    intoRegistry(fixture.root, fixture.home);
    const stored = storedTeam(fixture.root, fixture.home);
    if (stored === null) throw new Error('the fixture team is not in the registry');
    await underRegistry(async () => {
      expect(writeTeamText(fixture.file, markStopped(readTeamText(fixture.file, { home: fixture.home }), 'worker'), { home: fixture.home, command: 'remove' }))
        .toEqual({ ok: true, target: 'registry' });
      const { sources, did } = makeHarness(fixture);
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources), io.err).toBe(0);
      expect(io.out).toContain('team restart: restarted worker; pane pane-old -> pane-new\n');
      expect(seatIsStopped(storedTeam(fixture.root, fixture.home)?.text ?? '', 'worker')).toBe(false);
      expect(did.closed).toEqual(['ws-old']);
      expect(did.created).toBe(1);
    });
  });

  test.each([['file', 'owner'], ['file', 'lead'], ['registry', 'owner'], ['registry', 'lead']] as const)(
    'a channel revival preflights its active declaration before clearing the sign-off (%s, %s)', async (backing, caller) => {
      const fixture = makeFixture();
      if (backing === 'registry') intoRegistry(fixture.root, fixture.home);
      updateState(fixture.dir, state => {
        (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      });
      const { sources, did } = makeHarness(fixture);
      const who: Caller = caller === 'owner' ? { kind: 'owner' }
        : { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
      const run = async () => {
        const before = readTeamText(fixture.file, { home: fixture.home });
        const preview = testIo(fixture.root, who);
        expect(await runRestart(['parked-seat', '--dry-run'], preview, sources), preview.err).toBe(0);
        expect(readTeamText(fixture.file, { home: fixture.home })).toBe(before);
        expect(did.runs).toEqual([]);
        expect(did.created).toBe(0);
        expect(did.signals).toEqual([]);
        const live = testIo(fixture.root, who);
        expect(await runRestart(['parked-seat'], live, sources), live.err + live.out).toBe(0);
        expect(did.runs).toHaveLength(1);
        expect(did.runs[0]).toContain(CHANNEL_FLAG);
        expect(seatIsStopped(readTeamText(fixture.file, { home: fixture.home }), 'parked-seat')).toBe(false);
        expect(readState(fixture.dir).sessions.acme?.seats['parked-seat']?.stage).toBe('ready');
      };
      if (backing === 'registry') await underRegistry(run);
      else await run();
    },
  );

  // A stopped seat is its own team's to revive: the owner, or a seat that leads this team on its
  // own recorded pane. The run clears `stopped: true` in the same write that records the launch,
  // then relaunches; a launch that does not reach ready puts the mark back. Every scene below
  // runs with dev mode off, except where it says otherwise.
  test('a team\'s lead restarts its own team\'s stopped seat: the mark is cleared in the run that launches it', async () => {
    const fixture = makeFixture(withoutChannel('parked-seat'));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    });
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
    expect(await runRestart(['parked-seat'], io, sources), io.err).toBe(0);
    expect(io.err).toBe('');
    expect(io.out).toContain('team restart: restarted parked-seat; pane none -> pane-new\n');
    expect(seatIsStopped(readFileSync(fixture.file, 'utf8'), 'parked-seat')).toBe(false);
    expect(readFileSync(fixture.file, 'utf8')).not.toContain('stopped: true');
    expect(did.created).toBe(1);
    expect(did.runs).toHaveLength(1);
    const after = readState(fixture.dir).sessions.acme?.seats['parked-seat'];
    expect(after?.stage).toBe('ready');
    expect(after?.pane).toBe('pane-new');
  });

  // A seat may be written as a bare dash item: YAML reads the fields under `  -` as one entry, and
  // so must the write that signs the revival into the same file. The dry run never writes, so it
  // prints a plan; the real run's write decides the seat from the parsed record and clears its mark
  // through the record editor.
  test('a stopped seat written as a bare dash item is revived in one run, as the dry run planned', async () => {
    const yaml = TEAM_YAML.replace(
      `  - role: implementer
    name: parked-seat`,
      `  -
    role: implementer
    name: parked-seat`,
    );
    expect(validateTeamFile(yaml).ok).toBe(true);
    const fixture = makeFixture(withoutChannel('parked-seat', yaml));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    });
    const { sources, did } = makeHarness(fixture);
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const ioDry = testIo(fixture.root, caller);
    expect(await runRestart(['parked-seat', '--dry-run'], ioDry, sources)).toBe(0);
    expect(ioDry.err).toBe('');
    expect(ioDry.out).toContain('parked-seat');
    expect(ioDry.out).toContain('dry run: nothing was run\n');
    expect(did.created).toBe(0);
    const io = testIo(fixture.root, caller);
    expect(await runRestart(['parked-seat'], io, sources), io.err).toBe(0);
    expect(io.err).toBe('');
    expect(io.out).toContain('team restart: restarted parked-seat; pane none -> pane-new\n');
    const after = readFileSync(fixture.file, 'utf8');
    expect(seatIsStopped(after, 'parked-seat')).toBe(false);
    expect(seatIsStopped(after, 'lead')).toBe(false);
    expect(after).toContain('    name: parked-seat\n');
    expect(did.created).toBe(1);
    expect(did.runs).toHaveLength(1);
    expect(readState(fixture.dir).sessions.acme?.seats['parked-seat']?.stage).toBe('ready');
  });

  // A seat may be written as a flow mapping: the validator declares it, while the line writer
  // finds no name inside the braces. The revival decides the seat from the parsed record and
  // rewrites its mark through the record editor, so the sign-off clears and the launch runs.
  test('a stopped seat written as a flow mapping is revived in one run', async () => {
    const yaml = TEAM_YAML.replace(
      `  - role: implementer
    name: parked-seat
    label: parked
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    stopped: true
`,
      `  - { role: implementer, name: parked-seat, label: parked, cli: claude-code, vendor: anthropic, model: Claude Opus, version: "5.5", launch: claude --model claude-opus-5-5, stopped: true }
`,
    );
    expect(validateTeamFile(yaml).ok).toBe(true);
    const fixture = makeFixture(withoutChannel('parked-seat', yaml));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    });
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
    expect(await runRestart(['parked-seat'], io, sources), io.err).toBe(0);
    expect(io.err).toBe('');
    expect(io.out).toContain('team restart: restarted parked-seat; pane none -> pane-new\n');
    const after = readFileSync(fixture.file, 'utf8');
    expect(seatIsStopped(after, 'parked-seat')).toBe(false);
    expect(validateTeamFile(after).ok).toBe(true);
    expect(did.created).toBe(1);
    expect(did.runs).toHaveLength(1);
    expect(readState(fixture.dir).sessions.acme?.seats['parked-seat']?.stage).toBe('ready');
  });

  // A launch that never reaches ready is no revival: the run puts the sign-off back in its own
  // validated write, so the file keeps the mark exactly as it had it, and the failure is said.
  for (const failure of ['create', 'run'] as const) {
    test(`a stopped seat whose ${failure === 'create' ? 'workspace creation' : 'launch command'} fails keeps its mark`, async () => {
      const fixture = makeFixture();
      updateState(fixture.dir, (state) => {
        (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      });
      const { sources, did } = makeHarness(fixture, failure === 'create' ? { createFails: true } : { paneRunFails: true });
      const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
      expect(await runRestart(['parked-seat'], io, sources)).not.toBe(0);
      expect(did.created).toBe(1);
      expect(did.runs).toHaveLength(failure === 'run' ? 1 : 0);
      expect(seatIsStopped(readFileSync(fixture.file, 'utf8'), 'parked-seat')).toBe(true);
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);
      expect(readState(fixture.dir).sessions.acme?.seats['parked-seat']?.stage).not.toBe('ready');
      expect(io.err).toContain('its sign-off was put back in the team file');
    });
  }

  // A worker is not `leads`, whatever pane it stands on: the caller gate refuses it as it always
  // has, and nothing is cleared or launched.
  test('a worker is refused the stopped seat, naming the caller, and nothing is written', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'seat', name: 'worker', pane: 'pane-old', session: 'acme' });
    expect(await runRestart(['parked-seat'], io, sources)).toBe(1);
    expect(io.err).toBe('team restart: only the owner or `leads` restarts a seat; this call is worker\n');
    expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  // A seat leading another team is placed, but not as a lead of this one: the placement alone is
  // no admission.
  test('another team\'s lead is refused this team\'s stopped seat, and nothing is written', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats['rival-lead'] = { stage: 'ready', pane: 'pane-rival', workspace: 'ws-rival' };
    });
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'seat', name: 'rival-lead', pane: 'pane-rival', session: 'acme' });
    expect(await runRestart(['parked-seat'], io, sources)).toBe(1);
    expect(io.err).toBe('team restart: only the owner or `leads` restarts a seat; this call is rival-lead\n');
    expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  // The entity's main orchestrator stands as, and reaches as, each team lead, and the
  // proof is its own head team's record, live file and recorded pane — never its seat name. The
  // target team's lead is named `orchestrator` too, so the name alone would refuse the pair.
  test("the entity's main orchestrator restarts a team's seat named like itself", async () => {
    const fixture = makeFixture(crossTeamTargetYaml('floor'));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const head = makeHeadTeam(fixture.base, 'floor', 'floor');
    recordMainOrchestrator(head.dir, head.session, 'pane-main');
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: 'floor', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    upsertTeam(fixture.home, teamIdOf(head.root), { project: 'floor', entity: 'floor', session: head.session, root: head.root, at: NOW.toISOString() });
    const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
    const io = testIo(fixture.root);
    io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    // Pane-first: unproven placement keeps this security scene aimed at the other team's root.
    cwdTargetForReach(fixture, head, io);

    expect(await runRestart(['orchestrator'], io, sources), io.err).toBe(0);
    expect(did.typed).toEqual([]);
    expect(did.signals.some((one) => one.endsWith(':SIGTERM'))).toBe(true);
    expect(did.closed).toEqual(['ws-old']);
    expect(did.created).toBe(1);
    expect(io.out).toContain('team restart: restarted orchestrator; pane pane-old -> pane-new\n');
  });

  // The reach carries the sign-off half of a lead's place too: the entity's main orchestrator
  // lifts a stopped seat of the entity's team, and the revival clears the mark in the same write
  // that records the launch, exactly as the team's own lead does.
  test("the entity's main orchestrator lifts a team's stopped seat", async () => {
    const fixture = makeFixture(crossTeamTargetYaml('floor'));
    const head = makeHeadTeam(fixture.base, 'floor', 'floor');
    recordMainOrchestrator(head.dir, head.session, 'pane-main');
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: 'floor', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    upsertTeam(fixture.home, teamIdOf(head.root), { project: 'floor', entity: 'floor', session: head.session, root: head.root, at: NOW.toISOString() });
    const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
    const io = testIo(fixture.root);
    io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    // Pane-first: unproven placement keeps this security scene aimed at the other team's root.
    cwdTargetForReach(fixture, head, io);

    expect(await runRestart(['parked-seat'], io, sources), io.err).toBe(0);
    expect(io.err).toBe('');
    expect(io.out).toContain('team restart: restarted parked-seat; pane none -> pane-new\n');
    expect(seatIsStopped(readFileSync(fixture.file, 'utf8'), 'parked-seat')).toBe(false);
    expect(readFileSync(fixture.file, 'utf8')).not.toContain('stopped: true');
    expect(did.created).toBe(1);
    expect(did.runs).toHaveLength(1);
    // The target's own session is its team name.
    const after = readState(fixture.dir).sessions.acme?.seats['parked-seat'];
    expect(after?.stage).toBe('ready');
    expect(after?.pane).toBe('pane-new');
  });

  // The proof reads the head team's live file as the file resolves its lead: `leads: true` on the
  // seat is the other spelling of the legacy `coordinator:` key, and the reach holds through it.
  test('the main orchestrator is proven through a head file that spells its lead with `leads: true`', async () => {
    const fixture = makeFixture(crossTeamTargetYaml('floor'));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const head = makeHeadTeam(fixture.base, 'floor', 'floor', 'leads');
    recordMainOrchestrator(head.dir, head.session, 'pane-main');
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: 'floor', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    upsertTeam(fixture.home, teamIdOf(head.root), { project: 'floor', entity: 'floor', session: head.session, root: head.root, at: NOW.toISOString() });
    const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
    const io = testIo(fixture.root);
    io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    // Pane-first: unproven placement keeps this security scene aimed at the other team's root.
    cwdTargetForReach(fixture, head, io);

    expect(await runRestart(['orchestrator'], io, sources), io.err).toBe(0);
    expect(did.typed).toEqual([]);
    expect(did.signals.some((one) => one.endsWith(':SIGTERM'))).toBe(true);
    expect(did.closed).toEqual(['ws-old']);
    expect(did.created).toBe(1);
    expect(io.out).toContain('team restart: restarted orchestrator; pane pane-old -> pane-new\n');
  });

  // The reach never lifts a seat off the pane it stands on: the head team's own orchestrator,
  // recorded on its own pane in its own session, is refused exactly as before.
  test("the head team's own orchestrator on its recorded pane is still refused", async () => {
    const fixture = makeFixture(headTeamYaml('floor', 'floor'));
    updateState(fixture.dir, (state) => {
      (state.sessions.floor ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-main', workspace: 'ws-main' };
    });
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'floor', entity: 'floor', session: 'floor', root: fixture.root, at: NOW.toISOString() });
    // A launched team's record carries its roster, and the record is the map's judge: a seat the
    // roster omits has no record at all. The head orchestrator is its own team's lead here, so
    // the caller gate admits it and the self guard — not the gate — is what refuses.
    setRoster(fixture.home, teamIdOf(fixture.root), [
      { agent: 'agt_000000000000', seat: 'orchestrator', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
    ]);
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root);
    io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: fixture.root, targetRoot: fixture.root });

    expect(await runRestart(['orchestrator'], io, sources)).toBe(1);
    expect(io.err).toBe('team restart: the orchestrator cannot restart its own recorded pane; another `leads` seat (or the owner) restarts it\n');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  // The reach stops at the entity's edge: another entity's main orchestrator is named
  // `orchestrator` too, placed in this session on its own pane, and is refused the same seat.
  test("another entity's main orchestrator is refused the same seat", async () => {
    const fixture = makeFixture(crossTeamTargetYaml('floor'));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const head = makeHeadTeam(fixture.base, 'radio', 'radio');
    recordMainOrchestrator(head.dir, head.session, 'pane-main');
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: 'floor', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    // The target's record lists its own lead, named `orchestrator` too: the name is admitted by
    // this team's map, and the pane the target's state records for that seat is another one, so
    // the refusal is the placement's — the name proves nothing across entities.
    setRoster(fixture.home, teamIdOf(fixture.root), [
      { agent: 'agt_000000000000', seat: 'orchestrator', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
    ]);
    upsertTeam(fixture.home, teamIdOf(head.root), { project: 'radio', entity: 'radio', session: head.session, root: head.root, at: NOW.toISOString() });
    const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
    const io = testIo(fixture.root);
    io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    // Pane-first: unproven placement keeps this security scene aimed at the other team's root.
    cwdTargetForReach(fixture, head, io);

    expect(await runRestart(['orchestrator'], io, sources)).toBe(1);
    expect(io.err).toContain('not the pane this call is on');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  // A `<seat>@<team>` address: the main orchestrator's own pane places it in its head team, so a
  // bare `orchestrator` names its own seat and is refused as a self restart (2026-11-16, run from
  // another team's folder). The address names the other team's seat, and the reach proof admits it.
  describe('restart by <seat>@<team> address', () => {
    function addressWorld(targetEntity = 'floor'): { fixture: Fixture; head: { root: string; dir: string; session: string } } {
      const fixture = makeFixture(crossTeamTargetYaml(targetEntity));
      updateState(fixture.dir, (state) => {
        (state.sessions.acme ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
      });
      const head = makeHeadTeam(fixture.base, 'floor', 'floor');
      recordMainOrchestrator(head.dir, head.session, 'pane-main');
      upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: targetEntity, session: 'acme', root: fixture.root, at: NOW.toISOString() });
      upsertTeam(fixture.home, teamIdOf(head.root), { project: 'floor', entity: 'floor', session: head.session, root: head.root, at: NOW.toISOString() });
      return { fixture, head };
    }

    test("the bare name from the main orchestrator's own folder is its own seat; another team's folder, or the address, reaches that team", async () => {
      const { fixture, head } = addressWorld();
      const bare = makeHarness(fixture, { workerName: 'orchestrator' });
      const bareIo = testIo(head.root);
      bareIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
      expect(placedCallerTeam(fixture.home, bareIo)?.root).toBe(head.root);
      expect(await runRestart(['orchestrator'], bareIo, bare.sources)).toBe(1);
      expect(bareIo.err).toBe('team restart: the orchestrator cannot restart its own recorded pane; another `leads` seat (or the owner) restarts it\n');
      expect(bare.did.closed).toEqual([]);

      // Run in the other team's folder, the bare name is that folder's seat: a command that changes
      // a team never carries the caller's own team into another team's folder.
      const there = makeHarness(fixture, { workerName: 'orchestrator' });
      const thereIo = testIo(fixture.root);
      thereIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
      expect(await runRestart(['orchestrator', '--dry-run'], thereIo, there.sources), thereIo.err).toBe(0);
      expect(thereIo.out).toContain('stop orchestrator in pane-old (free)\n');
      expect(thereIo.out).toContain('herdr --session acme workspace create');
      expect(thereIo.out + thereIo.err).not.toContain('cannot restart its own recorded pane');
      expect(there.did.closed).toEqual([]);

      const dryRun = makeHarness(fixture, { workerName: 'orchestrator' });
      const dryIo = testIo(fixture.root);
      dryIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
      expect(await runRestart(['orchestrator@acme', '--dry-run'], dryIo, dryRun.sources), dryIo.err).toBe(0);
      expect(dryIo.out).toContain(`! addressed: orchestrator of team acme in session acme (${teamIdOf(fixture.root)}) at ${fixture.root}\n`);
      expect(dryIo.out).toMatch(/! orchestrator: would (resume conversation|start a fresh conversation)/);
      expect(dryRun.did.closed).toEqual([]);
      expect(dryRun.did.created).toBe(0);

      const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
      const io = testIo(fixture.root);
      io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
      expect(await runRestart(['orchestrator@acme'], io, sources), io.err).toBe(0);
      expect(did.typed).toEqual([]);
      expect(did.signals.some((one) => one.endsWith(':SIGTERM'))).toBe(true);
      expect(did.closed).toEqual(['ws-old']);
      expect(did.created).toBe(1);
      expect(io.out).toContain('team restart: restarted orchestrator; pane pane-old -> pane-new\n');
    });

    // Pane ids are one session's own: the main orchestrator in pane-old of session `floor` is not
    // the seat the target's state records in pane-old of session `acme` (seen 2026-11-28).
    test("the caller's pane id, in another session, is not the target's recorded pane", async () => {
      const { fixture, head } = addressWorld();
      recordMainOrchestrator(head.dir, head.session, 'pane-old');
      const perSession = (session?: string): CallerSources => ({
        ancestors: () => [{ pid: 501, name: 'zsh' }, { pid: 500, name: 'herdr' }],
        agents: () => [{ name: 'orchestrator', agent: 'claude-code', pane: 'pane-old', workspace: 'ws-old', status: 'idle', cwd: session === 'floor' ? head.root : fixture.root }],
        paneRootPid: (pane) => (pane === 'pane-old' && session !== 'acme' ? 501 : null),
        env: {},
        stdinIsTTY: false,
      });
      const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
      const io = testIo(fixture.root);
      io.callerSources = perSession;
      expect(await runRestart(['orchestrator@acme', '--dry-run'], io, sources), io.err).toBe(0);
      expect(io.out).toContain('stop orchestrator in pane-old (free)\n');
      expect(io.out + io.err).not.toContain('cannot restart its own recorded pane');

      // The same seat on the same pane of its own session is still its own.
      const own = makeHarness(fixture, { workerName: 'orchestrator' });
      const ownIo = testIo(head.root);
      ownIo.callerSources = perSession;
      expect(await runRestart(['orchestrator'], ownIo, own.sources)).toBe(1);
      expect(ownIo.err).toContain('cannot restart its own recorded pane');
      expect(did.closed).toEqual([]);
    });

    test('a head-team seat that is not the main orchestrator is refused the address, dev mode included', async () => {
      const { fixture } = addressWorld();
      const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
      const io = testIo(fixture.root, { kind: 'seat', name: 'ops', pane: 'pane-hops', session: 'floor' });
      io.env = { TEAMCLI_DEV_MODE: '1' };
      expect(await runRestart(['orchestrator@acme'], io, sources)).toBe(1);
      expect(io.err).toContain("orchestrator@acme: only that team's owner or `leads`, or the entity's main orchestrator, restarts a seat by address");
      expect(did.typed).toEqual([]);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
    });

    test("an address to another entity's team is refused", async () => {
      const { fixture, head } = addressWorld('radio');
      const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
      const io = testIo(fixture.root);
      io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
      expect(await runRestart(['orchestrator@acme'], io, sources)).toBe(1);
      expect(io.err).toContain('restarts a seat by address');
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
    });

    test("an address naming the caller's own seat through its team id is a self restart", async () => {
      const { fixture, head } = addressWorld();
      setRoster(fixture.home, teamIdOf(head.root), [
        { agent: 'agt_000000000000', seat: 'orchestrator', role: 'coordinator', leads: true },
        { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator' },
      ]);
      const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
      const io = testIo(fixture.root);
      io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
      expect(await runRestart([`orchestrator@${teamIdOf(head.root)}`], io, sources)).toBe(1);
      expect(io.err).toBe('team restart: the orchestrator cannot restart its own recorded pane; another `leads` seat (or the owner) restarts it\n');
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
    });

    // The registry record names session `acme-b`; the file's default is `acme`, and the state also
    // holds an older `acme` session where the lead is placed and the worker runs. The address is
    // judged in `acme-b` only: the lead is not placed there, so it is refused, and nothing in
    // `acme` is stopped or launched — the bare name's search across sessions is never used.
    test("an address is judged in its record's session only, never another session of the root", async () => {
      const fixture = makeFixture();
      updateState(fixture.dir, (state) => {
        const older = (state.sessions.acme ??= emptySession());
        older.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
        older.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
        (state.sessions['acme-b'] ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-b', workspace: 'ws-b' };
      });
      upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', session: 'acme-b', root: fixture.root, at: NOW.toISOString() });
      setRoster(fixture.home, teamIdOf(fixture.root), [
        { agent: 'agt_000000000000', seat: 'lead', role: 'coordinator', leads: true },
        { agent: 'agt_111111111111', seat: 'worker', role: 'implementer' },
      ]);
      const { sources, did } = makeHarness(fixture);

      // The bare name keeps its search: the lead is admitted in `acme`, where it stands.
      const bareDry = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
      expect(await runRestart(['worker', '--dry-run'], bareDry, sources), bareDry.err).toBe(0);

      const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
      expect(await runRestart(['worker@acme', '--dry-run'], io, sources)).toBe(1);
      expect(io.out).not.toContain('! addressed:');
      const real = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
      expect(await runRestart(['worker@acme'], real, sources)).toBe(1);
      expect(real.err).toContain('restarts a seat by address');
      expect(did.typed).toEqual([]);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
      expect(readState(fixture.dir).sessions.acme?.seats.worker?.pane).toBe('pane-old');
    });

    // A refused address leaves no dev-mode trace in the target team: a governing team policy turns
    // dev mode off, so a run with the variable set would log that it was ignored, but the
    // address is refused before dev mode is read at all — dry and real.
    test('a refused address writes no dev-mode line to the target team log', async () => {
      const { fixture } = addressWorld();
      const written = writePolicySet(fixture.home, { level: 'team', target: fixture.root, teamRoot: fixture.root, name: 'dev-mode', value: 'off' }, { now: NOW });
      if (!written.ok) throw new Error(written.why);
      const logPath = join(fixture.dir, LOG_FILE);
      const before = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
      const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
      for (const extra of [['--dry-run'], []]) {
        const io = testIo(fixture.root, { kind: 'seat', name: 'ops', pane: 'pane-hops', session: 'floor' });
        io.env = { TEAMCLI_DEV_MODE: '1' };
        expect(await runRestart(['orchestrator@acme', ...extra], io, sources)).toBe(1);
        expect(io.err).toContain('restarts a seat by address');
        expect(`${io.out}${io.err}`).not.toContain('dev mode');
      }
      const after = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
      expect(after).toBe(before);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
    });

    test('an address takes no --file or --session, and a scope no record holds is refused', async () => {
      const { fixture, head } = addressWorld();
      const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
      for (const extra of [['--session', 'acme'], ['--file', 'team.yaml']]) {
        const io = testIo(fixture.root);
        io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
        expect(await runRestart(['orchestrator@acme', ...extra], io, sources)).toBe(2);
        expect(io.err).toContain('a <seat>@<team> address names its team');
      }
      const io = testIo(fixture.root);
      io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
      expect(await runRestart(['orchestrator@nowhere'], io, sources)).not.toBe(0);
      expect(io.err).toContain('no team registry record matches "nowhere"');
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
    });
  });

  test("the entity's main orchestrator lifts a stopped seat's sign-off, and puts it back when the launch fails", async () => {
    const fixture = makeFixture(crossTeamTargetYaml('floor'));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const head = makeHeadTeam(fixture.base, 'floor', 'floor');
    recordMainOrchestrator(head.dir, head.session, 'pane-main');
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: 'floor', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    upsertTeam(fixture.home, teamIdOf(head.root), { project: 'floor', entity: 'floor', session: head.session, root: head.root, at: NOW.toISOString() });

    // 1. Failed launch restores `stopped: true` on `parked-seat`.
    const failedHarness = makeHarness(fixture, { createFails: true });
    const failIo = testIo(fixture.root);
    failIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    // Pane-first: unproven placement keeps this security scene aimed at the other team's root.
    cwdTargetForReach(fixture, head, failIo);
    expect(await runRestart(['parked-seat'], failIo, failedHarness.sources)).not.toBe(0);
    expect(seatIsStopped(readFileSync(fixture.file, 'utf8'), 'parked-seat')).toBe(true);
    expect(failIo.err).toContain('its sign-off was put back in the team file');

    // 2. Successful launch clears `stopped: true` and brings `parked-seat` to ready.
    const { sources, did } = makeHarness(fixture);
    const okIo = testIo(fixture.root);
    okIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    cwdTargetForReach(fixture, head, okIo);
    expect(await runRestart(['parked-seat'], okIo, sources), okIo.err).toBe(0);
    expect(okIo.out).toContain('team restart: restarted parked-seat; pane none -> pane-new\n');
    expect(seatIsStopped(readFileSync(fixture.file, 'utf8'), 'parked-seat')).toBe(false);
    expect(did.created).toBe(1);
    expect(readState(fixture.dir).sessions.acme?.seats['parked-seat']?.stage).toBe('ready');
  });

  test("the entity's main orchestrator is still refused --abandon on the orchestrator or a working seat", async () => {
    const fixture = makeFixture(crossTeamTargetYaml('floor'));
    updateState(fixture.dir, (state) => {
      const held = (state.sessions.acme ??= emptySession());
      held.seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
      held.seats.ops = { stage: 'ready', pane: 'pane-ops', workspace: 'ws-ops' };
      held.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const head = makeHeadTeam(fixture.base, 'floor', 'floor');
    recordMainOrchestrator(head.dir, head.session, 'pane-main');
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: 'floor', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    upsertTeam(fixture.home, teamIdOf(head.root), { project: 'floor', entity: 'floor', session: head.session, root: head.root, at: NOW.toISOString() });

    const { sources, did } = makeHarness(fixture, { workerName: 'orchestrator' });
    const io = testIo(fixture.root);
    io.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    // Pane-first: unproven placement keeps this security scene aimed at the other team's root.
    cwdTargetForReach(fixture, head, io);
    expect(await runRestart(['orchestrator', '--abandon'], io, sources)).toBe(1);
    expect(io.err).toBe('team restart: a seat caller does not abandon the orchestrator\'s seat; this call is orchestrator\n');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);

    // The operator seat is past the owner wall. This fixture then stops on two agents of that name.
    const opsHarness = makeHarness(fixture, { workerName: 'ops' });
    const opsIo = testIo(fixture.root);
    opsIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    cwdTargetForReach(fixture, head, opsIo);
    expect(await runRestart(['ops', '--abandon'], opsIo, opsHarness.sources)).toBe(1);
    expect(opsIo.err).toBe('team restart: ops: herdr lists more than one agent of this name; left as it is\n');
    expect(opsHarness.did.closed).toEqual([]);

    // `--abandon` on a `working` worker seat is also refused to the main orchestrator.
    const workingHarness = makeHarness(fixture, { workerScreen: 'working', workerStatus: 'working' });
    const workingIo = testIo(fixture.root);
    workingIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    cwdTargetForReach(fixture, head, workingIo);
    expect(await runRestart(['worker', '--abandon'], workingIo, workingHarness.sources)).toBe(1);
    expect(workingIo.err).toContain('worker is working');
    expect(workingHarness.did.closed).toEqual([]);
    expect(workingHarness.did.created).toBe(0);
  });

  test('a same-named caller from a foreign session or wrong pane is refused, and the name self-guard still holds when mainOrchestrator is null', async () => {
    const fixture = makeFixture(crossTeamTargetYaml('floor'));
    updateState(fixture.dir, (state) => {
      const held = (state.sessions.acme ??= emptySession());
      held.seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
      held.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const head = makeHeadTeam(fixture.base, 'floor', 'floor');
    recordMainOrchestrator(head.dir, head.session, 'pane-main');
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: 'floor', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    upsertTeam(fixture.home, teamIdOf(head.root), { project: 'floor', entity: 'floor', session: head.session, root: head.root, at: NOW.toISOString() });

    // 1. Wrong pane in head session (`pane-spoof` when state records `pane-main`): refused.
    const wrongPaneHarness = makeHarness(fixture, { workerName: 'orchestrator' });
    const wrongPaneIo = testIo(fixture.root);
    wrongPaneIo.callerSources = sharedFleetSources({ headPane: 'pane-spoof', headRoot: head.root, targetRoot: fixture.root });
    expect(await runRestart(['orchestrator'], wrongPaneIo, wrongPaneHarness.sources)).toBe(1);
    expect(wrongPaneHarness.did.created).toBe(0);

    // 2. Same-named caller placed in a foreign session (`stranger`): refused.
    const foreignHarness = makeHarness(fixture, { workerName: 'orchestrator' });
    const foreignIo = testIo(fixture.root, { kind: 'seat', name: 'orchestrator', pane: 'pane-main', session: 'stranger' });
    expect(await runRestart(['orchestrator'], foreignIo, foreignHarness.sources)).toBe(1);
    expect(foreignHarness.did.created).toBe(0);

    // 3. With `mainOrchestrator === null` (caller stands on `pane-spoof`) and dev mode folding the
    //    caller gate, the `byName` self-guard still refuses `orchestrator` restarting `orchestrator`.
    const devSelfHarness = makeHarness(fixture, { workerName: 'orchestrator' });
    const devSelfIo = testIo(fixture.root, { kind: 'seat', name: 'orchestrator', pane: 'pane-spoof', session: 'acme' });
    devSelfIo.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runRestart(['orchestrator'], devSelfIo, devSelfHarness.sources)).toBe(1);
    expect(devSelfIo.err).toContain('team restart: the orchestrator cannot restart its own recorded pane; another `leads` seat (or the owner) restarts it\n');
    expect(devSelfHarness.did.created).toBe(0);
  });

  test('an unreadable teams registry, a target with no entity, and a head team without a valid single orchestrator all fail closed', async () => {
    // 1. Target team has no `entity:` in its file (`team.entity === null`).
    const noEntityFixture = makeFixture(
      TEAM_YAML.replace('coordinator: lead', 'coordinator: orchestrator').replace('    name: lead\n', '    name: orchestrator\n'),
    );
    updateState(noEntityFixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const noEntityHead = makeHeadTeam(noEntityFixture.base, 'floor', 'floor');
    recordMainOrchestrator(noEntityHead.dir, noEntityHead.session, 'pane-main');
    upsertTeam(noEntityFixture.home, teamIdOf(noEntityFixture.root), { project: 'acme', entity: null, session: 'acme', root: noEntityFixture.root, at: NOW.toISOString() });
    upsertTeam(noEntityFixture.home, teamIdOf(noEntityHead.root), { project: 'floor', entity: 'floor', session: noEntityHead.session, root: noEntityHead.root, at: NOW.toISOString() });
    const noEntityHarness = makeHarness(noEntityFixture, { workerName: 'orchestrator' });
    const noEntityIo = testIo(noEntityFixture.root);
    noEntityIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: noEntityHead.root, targetRoot: noEntityFixture.root });
    // Pane-first: unproven placement keeps this security scene aimed at the other team's root.
    cwdTargetForReach(noEntityFixture, noEntityHead, noEntityIo);
    expect(await runRestart(['orchestrator'], noEntityIo, noEntityHarness.sources)).toBe(1);
    expect(noEntityHarness.did.created).toBe(0);

    // 2. Head team led by `leads: true` on one seat without top-level `coordinator:` resolves
    //    `loaded.team.orchestrator` to that seat (`src/file/sections/lead.ts:22-48`); whereas a
    //    head file with `leads: true` on two seats or on another seat (or no lead key at all) is
    //    refused (`!loaded.ok` or `placed.name !== loaded.team.orchestrator`).
    const fixture = makeFixture(crossTeamTargetYaml('floor'));
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const head = makeHeadTeam(fixture.base, 'floor', 'floor');
    recordMainOrchestrator(head.dir, head.session, 'pane-main');
    upsertTeam(fixture.home, teamIdOf(fixture.root), { project: 'acme', entity: 'floor', session: 'acme', root: fixture.root, at: NOW.toISOString() });
    upsertTeam(fixture.home, teamIdOf(head.root), { project: 'floor', entity: 'floor', session: head.session, root: head.root, at: NOW.toISOString() });
    setRoster(fixture.home, teamIdOf(head.root), [
      { agent: 'agt_000000000000', seat: 'orchestrator', role: 'coordinator', leads: true },
      { agent: 'agt_111111111111', seat: 'ops', role: 'coordinator', leads: true },
    ]);
    const headFile = join(head.dir, 'team.yaml');
    const validHeadText = readFileSync(headFile, 'utf8');

    // 2a. Head `team.yaml` with neither `coordinator:` nor `leads: true` fails closed (`!loaded.ok`).
    writeFileSync(headFile, validHeadText.replace('coordinator: orchestrator\n', ''));
    const noOrchestratorHarness = makeHarness(fixture, { workerName: 'orchestrator' });
    const noOrchestratorIo = testIo(fixture.root);
    noOrchestratorIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    cwdTargetForReach(fixture, head, noOrchestratorIo);
    expect(await runRestart(['orchestrator'], noOrchestratorIo, noOrchestratorHarness.sources)).toBe(1);
    expect(noOrchestratorHarness.did.created).toBe(0);

    // 2b. Head `team.yaml` omitting `coordinator:` and putting `leads: true` on `ops` instead of
    //     `orchestrator` refuses `orchestrator` (`placed.name !== loaded.team.orchestrator`).
    writeFileSync(
      headFile,
      validHeadText
        .replace('coordinator: orchestrator\n', '')
        .replace('    name: ops\n', '    name: ops\n    leads: true\n'),
    );
    const otherLeadHarness = makeHarness(fixture, { workerName: 'orchestrator' });
    const otherLeadIo = testIo(fixture.root);
    otherLeadIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    cwdTargetForReach(fixture, head, otherLeadIo);
    expect(await runRestart(['orchestrator'], otherLeadIo, otherLeadHarness.sources)).toBe(1);
    expect(otherLeadHarness.did.created).toBe(0);

    // 2c. Head `team.yaml` omitting `coordinator:` and putting `leads: true` on the single
    //     `orchestrator` seat resolves `loaded.team.orchestrator === 'orchestrator'` and is admitted.
    writeFileSync(
      headFile,
      validHeadText
        .replace('coordinator: orchestrator\n', '')
        .replace('    name: orchestrator\n', '    name: orchestrator\n    leads: true\n'),
    );
    const singleLeadsHarness = makeHarness(fixture, { workerName: 'orchestrator' });
    const singleLeadsIo = testIo(fixture.root);
    singleLeadsIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    cwdTargetForReach(fixture, head, singleLeadsIo);
    expect(await runRestart(['orchestrator'], singleLeadsIo, singleLeadsHarness.sources), singleLeadsIo.err).toBe(0);
    expect(singleLeadsHarness.did.created).toBe(1);

    // 3. Restore valid head `team.yaml`, then corrupt `~/.config/team/teams.yaml`: unreadable registry fails closed.
    writeFileSync(headFile, validHeadText);
    const unreadableHarness = makeHarness(fixture, { workerName: 'orchestrator' });
    const unreadableIo = testIo(fixture.root);
    unreadableIo.callerSources = sharedFleetSources({ headPane: 'pane-main', headRoot: head.root, targetRoot: fixture.root });
    cwdTargetForReach(fixture, head, unreadableIo);
    writeFileSync(join(fixture.home, '.config', 'team', 'teams.yaml'), 'teams:\n  broken: [\n');
    expect(await runRestart(['orchestrator'], unreadableIo, unreadableHarness.sources)).toBe(1);
    expect(unreadableHarness.did.created).toBe(0);
  });

  // Dev mode folds the caller gate into a warning; it does not lift the sign-off. The refusal
  // still stands, and names the command that does work.
  test('a worker is still refused the stopped seat with dev mode on, naming `team restart`', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'seat', name: 'worker', pane: 'pane-old', session: 'acme' });
    io.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runRestart(['parked-seat'], io, sources)).toBe(1);
    expect(io.err).toContain('team restart: parked-seat is signed off; a `leads` seat of its own team clears it with `team restart parked-seat`\n');
    expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  // A team the registry holds is edited in its record; `--file` names the file a session was
  // launched from, not a second copy of the team. A record that cannot be read is the refusal
  // the plain read already gives, in the same words and at the same exit — before anything is
  // stopped or planned — never an exception out of the policy reader and never an answer read
  // from the stale file.
  test('a corrupt registry record refuses a `--file` restart plainly, before anything is stopped or planned', async () => {
    const fixture = makeFixture();
    intoRegistry(fixture.root, fixture.home);
    const record = corruptStoredTeam(fixture);
    await underRegistry(async () => {
      const { sources, did } = makeHarness(fixture);
      for (const extra of [[], ['--dry-run']]) {
        const io = testIo(fixture.root, { kind: 'owner' });
        expect(await runRestart(['worker', '--file', fixture.file, ...extra], io, sources), extra.join(' ')).toBe(2);
        expect(io.out).toBe('');
        expect(io.err).toContain("team restart: the registry's record of this team cannot be read: ");
        expect(io.err).toContain(record);
        // The refusal names the fault in fixed words: the parser's own message quotes the
        // record's text back, and a record may hold anything.
        expect(io.err).toContain('the record is not valid JSON');
      }
      expect(did.typed).toEqual([]);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
      // Nothing was rewritten: the file the session launched from and the unreadable record stand.
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);
      expect(readFileSync(record, 'utf8')).toBe(CORRUPT_RECORD);
    });
  });

  // The same refusal when the registry's folder cannot be read: it is not an empty registry, so
  // the restart neither falls back to the file beside it nor stops and plans a seat on an answer
  // the registry never gave.
  test('an unreadable registry folder refuses a `--file` restart plainly, before anything is stopped or planned', async () => {
    const fixture = makeFixture();
    intoRegistry(fixture.root, fixture.home);
    const id = teamIdOf(fixture.root);
    const registry = unreadableRegistryFolder(fixture.home);
    try {
      await underRegistry(async () => {
        const { sources, did } = makeHarness(fixture);
        for (const extra of [[], ['--dry-run']]) {
          const io = testIo(fixture.root, { kind: 'owner' });
          expect(await runRestart(['worker', '--file', fixture.file, ...extra], io, sources), extra.join(' ')).toBe(2);
          expect(io.out).toBe('');
          expect(io.err).toContain("team restart: the registry's record of this team cannot be read: ");
          expect(io.err).toContain(registry.path);
        }
        expect(did.typed).toEqual([]);
        expect(did.closed).toEqual([]);
        expect(did.created).toBe(0);
      });
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.yaml);
      // The record itself was never rewritten: the held copy still says the team it was imported from.
      expect(registry.heldRecord(id)).toContain('project: acme');
    } finally {
      registry.restore();
    }
  });

  // The stop is a session mutation, so a restart stands aside while another run mutates the
  // session rather than refusing at the first reading or, worse, beginning the stop anyway. It
  // waits in counted steps — the run's own sleep — up to its bound; when the bound runs out it
  // refuses with the holder named and the seat exactly as it was.
  test('waits for the session lock up to its bound, then refuses with the holder named and nothing stopped', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        id: 'seat_0123456789ab',
      };
    });
    const { sources, did } = makeHarness(fixture);
    const held = acquireRunLock(fixture.dir, 'acme');
    if ('held' in held) throw new Error('the scene could not take the session lock');
    // The refusal names the holder the token records: this process's pid and the start the
    // acquisition wrote beside its nonce.
    const recordedStart = Number(readFileSync(seatLockPath(fixture.dir, 'acme', '.run'), 'utf8').trim().split(' ')[2]);
    try {
      let steps = 0;
      sources.upLaunch.sleep = async () => {
        steps += 1;
      };
      const before = readState(fixture.dir);
      const io = testIo(fixture.root, { kind: 'owner' });

      expect(await runRestart(['worker'], io, sources)).toBe(1);
      // It stood aside first: the refusal is not the first reading's.
      expect(steps).toBeGreaterThan(0);
      expect(io.err).toBe(
        `team restart: another session-mutating run is holding session acme (pid ${process.pid}, started ${new Date(recordedStart).toISOString()}); try again when it is done\n`,
      );
      // Nothing was stopped, closed, typed into or launched, and the state is untouched.
      expect(did.typed).toEqual([]);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
      expect(readState(fixture.dir)).toEqual(before);
    } finally {
      held.release();
    }
  });

  test('takes the session lock when it is released inside the wait, and restarts the seat', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        id: 'seat_0123456789ab',
      };
    });
    const { sources, did } = makeHarness(fixture);
    const held = acquireRunLock(fixture.dir, 'acme');
    if ('held' in held) throw new Error('the scene could not take the session lock');
    let steps = 0;
    sources.upLaunch.sleep = async () => {
      steps += 1;
      if (steps === 3) held.release();
    };
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, sources)).toBe(0);
    // The restart waited for the holder to let go, then did the whole stop and relaunch.
    expect(steps).toBeGreaterThanOrEqual(3);
    expect(did.closed).toEqual(['ws-old']);
    expect(did.created).toBe(1);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.pane).toBe('pane-new');
  });

  // A live CLI whose box cannot be read may hold a person's text or a dialog: herdr's idle word
  // closes nothing (cross-lab review of 2026-11-29). Before, such a seat was closed unread.
  for (const [what, set] of [
    ['an unrecognised screen', { workerScreen: 'unknown' as const }],
    ['a screen that could not be captured', { workerText: '' }],
  ] as const) {
    for (const status of ['idle', 'done']) {
      test(`${what} on a live seat herdr calls ${status} is left as it is, and --abandon closes it`, async () => {
        const unreadFixture = makeFixture();
        updateState(unreadFixture.dir, (state) => {
          const session = (state.sessions.acme ??= emptySession());
          session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
          session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
        });
        const lead = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' } as const;
        const left = makeHarness(unreadFixture, { ...set, workerStatus: status });
        const io = testIo(unreadFixture.root, lead);
        expect(await runRestart(['worker'], io, left.sources)).toBe(1);
        expect(io.err).toContain('worker shows a screen the profile does not recognise; left as it is (run this again once its screen can be read, or team restart worker --abandon closes its workspace without typing)');
        expect(left.did.closed).toEqual([]);
        expect(left.did.signals).toEqual([]);
        const dryIo = testIo(unreadFixture.root, lead);
        expect(await runRestart(['worker', '--dry-run'], dryIo, left.sources)).toBe(1);

        const taken = makeHarness(unreadFixture, { ...set, workerStatus: status });
        const takenIo = testIo(unreadFixture.root, lead);
        expect(await runRestart(['worker', '--abandon'], takenIo, taken.sources), takenIo.err).toBe(0);
        expect(taken.did.typed).toEqual([]);
        expect(taken.did.closed).toEqual(['ws-old']);
        expect(takenIo.out).toContain('worker: input box: not read (the screen is not recognised)\n');
      });
    }
  }

  test('a scrolled-back live seat is left as it is, and one whose CLI exited is restarted', async () => {
    const scrolledFixture = makeFixture();
    const scrolled = makeHarness(scrolledFixture);
    scrolled.sources.screen = () => ({ kind: 'scroll back' });
    const io = testIo(scrolledFixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, scrolled.sources)).toBe(1);
    expect(scrolled.did.closed).toEqual([]);
    const goneFixture = makeFixture();
    const gone = makeHarness(goneFixture, { workerScreen: 'unknown' });
    gone.sources.foreground = () => ['zsh'];
    gone.sources.shellBack = () => true;
    gone.sources.launch!.stopIo = exitedStopIo(goneFixture.dir);
    gone.sources.upLaunch.processInfo = () => ({ shell: 100, foreground: [100] });
    const goneIo = testIo(goneFixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], goneIo, gone.sources), goneIo.err).toBe(0);
    expect(gone.did.created + gone.did.runs.length).toBeGreaterThan(0);
  });

  test('--json: a restarted seat is the team.restart document, its working lines collapsed to notes', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
    });
    const { sources } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--json'], io, sources)).toBe(0);
    expect(io.err).toBe('');
    const doc = assertMatchesOutputSchema<{
      schema: { name: string; version: number };
      format: number;
      dry_run: boolean;
      status: string;
      action_summary: string;
      project: string;
      session: string;
      seat: string;
      pane: string | null;
      notes: string[];
    }>(io.out, RESTART_OUTPUT_SCHEMA);
    expect(doc.schema).toEqual({ name: 'team.restart', version: 1 });
    expect(doc).toMatchObject({
      format: 1,
      dry_run: false,
      status: 'ready',
      action_summary: 'team restart: restarted worker; pane pane-old -> pane-new',
      project: 'acme',
      seat: 'worker',
      pane: 'pane-new',
    });
    expect(doc.notes).toContain('worker: input box: empty');
    expect(doc.notes).toContain('worker: turn: not working (free)');
    expect(io.out).not.toContain('worker: input box: empty\n');
  });

  test('--json --dry-run: the plan carries the stop then the launch, and nothing is run', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
    });
    const { sources, did } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--dry-run', '--json'], io, sources)).toBe(0);
    expect(io.err).toBe('');
    const doc = assertMatchesOutputSchema<{
      dry_run: boolean;
      status: string;
      action_summary: string;
      seat: string;
      plan: { step: string; detail: string; seat?: string; prefix?: string }[];
    }>(io.out, RESTART_OUTPUT_SCHEMA);
    expect(doc).toMatchObject({
      dry_run: true,
      status: 'dry-run',
      action_summary: 'dry run: nothing was run',
      seat: 'worker',
    });
    expect(doc.plan[0]).toEqual({
      step: 'stop',
      seat: 'worker',
      detail: 'stop worker in pane-old (free)',
      prefix: '+',
    });
    expect(doc.plan.some((step) => step.step === 'launch' && step.seat === 'worker')).toBe(true);
    expect(did.typed).toEqual([]);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  test('the same unread screen with herdr reporting a turn stays a refusal', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    const { sources, did } = makeHarness(fixture, { workerScreen: 'unknown', workerStatus: 'working' });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(io.err).toBe('team restart: worker shows a screen the profile does not recognise; left as it is (team restart worker --abandon closes its workspace without typing)\n');
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  test('--json: a dev-mode warning is a note, on the plan and on the real run, and stdout is the document alone', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
    });
    const { sources } = makeHarness(fixture);
    const warning = 'warning: only the owner or `leads` restarts a seat; this call is helper; dev mode continues';

    // The dry answer is the document: the warning rides in its notes, never in front of it.
    const dry = testIo(fixture.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' });
    dry.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runRestart(['worker', '--dry-run', '--json'], dry, sources)).toBe(0);
    expect(dry.err).toBe('');
    const dryDoc = JSON.parse(dry.out) as { status: string; notes: string[] };
    expect(dryDoc.status).toBe('dry-run');
    expect(dryDoc.notes).toContain(warning);
    expect(dry.out.startsWith('{')).toBe(true);

    // The real run's terminal line carried the command's name; the document's note does not.
    const real = testIo(fixture.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' });
    real.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runRestart(['worker', '--json'], real, sources)).toBe(0);
    expect(real.err).toBe('');
    const realDoc = JSON.parse(real.out) as { status: string; notes: string[] };
    expect(realDoc.status).toBe('ready');
    expect(realDoc.notes).toContain(warning);
    expect(realDoc.notes.some((note) => note.startsWith('team restart:'))).toBe(false);
  });

  test('--json: the owner-or-leads repair names the owner\'s command without this run\'s --json', async () => {
    const fixture = makeFixture();
    const { sources } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' });

    expect(await runRestart(['worker', '--json'], io, sources)).toBe(1);
    expect(io.err).toBe('');
    const doc = assertJsonErrorShape(io.out, { id: 'restart.caller', messageContains: 'only the owner or `leads` restarts a seat' });
    expect(doc.error.repair).toContain('`team restart worker`');
    expect(doc.error.repair).not.toContain('--json');

    // The dry answer's line is the same command, without the dry run's own flag.
    const dry = testIo(fixture.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' });
    expect(await runRestart(['worker', '--dry-run'], dry, sources)).toBe(1);
    expect(dry.out).toContain('! to unblock: a `leads` seat runs `team restart worker`');
    expect(dry.out).not.toContain('--dry-run`');
  });

  test('--json: a refusal is the team.error document and leaves stderr empty', async () => {
    const fixture = makeFixture();
    const { sources } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['no-such-seat', '--json'], io, sources)).toBe(1);
    expect(io.err).toBe('');
    assertJsonErrorShape(io.out, {
      id: 'restart.unknown',
      messageContains: 'no-such-seat is not a signed declared seat',
      repair: 'team seats lists the seats the file declares',
    });
  });

  test('--json: a bad invocation is the usage row, without the usage text in the document', async () => {
    const fixture = makeFixture();
    const { sources } = makeHarness(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['--json'], io, sources)).toBe(2);
    expect(io.err).toBe('');
    assertJsonErrorShape(io.out, { id: 'restart.usage', messageContains: 'a seat name is required' });
    expect(io.out).not.toContain('Usage:');
    expect(USAGE).toContain('Exits 0 when the seat is restarted');
  });
});

// ---- the seat's own recorded conversation ---------------------------------------------------
//
// The resume id comes from the two team-owned records agreeing — the agent registry's
// `reach.agent_session` and the seat state's own — bound to this team, seat, agent, CLI and
// herdr session. A record that does not agree is never resumed: the restart says why and
// launches fresh, exactly as it did before the records were read.
describe('team restart resumes the seat\'s own recorded session', () => {
  function seeded(opts: { registry?: string; state?: string; cli?: string; declaredCli?: 'claude-code' | 'codex'; workerSession?: string; launched?: boolean; launch?: string; yaml?: string; model?: string; version?: string; foregroundArgv0?: string; newPaneScreen?: string } = {}) {
    const fixture = makeFixture(opts.yaml ?? (opts.declaredCli === 'codex' ? CODEX_TEAM_YAML : TEAM_YAML));
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        id: 'seat_0123456789ab',
        ...(opts.launched ? { launched: { shell: 100, cli: [200] } } : {}),
        ...(opts.state === undefined ? {} : { agent_session: opts.state }),
      };
    });
    if (opts.cli === 'grok' || opts.cli === 'cursor') {
      const own = join(fixture.base, 'worker-tree'); mkdirSync(own);
      updateState(fixture.dir, state => {
        state.sessions.acme!.worktrees.worker = { path: own, branch: 'fix/worker', setup: 'ok' };
      });
    }
    let agentId: string | undefined;
    if (opts.registry !== undefined) {
      const parsed = validateTeamFile(fixture.yaml);
      if (!parsed.ok) throw new Error('the synthetic team declaration is invalid');
      const declared = parsed.team.seats.find(seat => seat.name === 'worker');
      if (declared === undefined) throw new Error('the synthetic team has no worker declaration');
      agentId = registerAgent(fixture.home, {
        name: 'worker',
        signing: {
          model: opts.model ?? (opts.declaredCli === 'codex' ? 'GPT Sol' : 'Claude Opus'),
          version: opts.version ?? (opts.declaredCli === 'codex' ? '6.1' : '5.5'),
          role: 'implementer',
        },
        lab: declared.vendor,
        cli: opts.cli ?? opts.declaredCli ?? 'claude-code',
        launcher: null,
        launch: opts.launch ?? (opts.declaredCli === 'codex' ? 'codex -m gpt-6.1-sol' : 'claude --model claude-opus-5-5'),
        reach: {
          team: teamIdOf(fixture.root),
          seat: 'worker',
          session: 'acme',
          pane: 'pane-old',
          address: null,
          agent_session: opts.registry,
        },
        seat_handle: 'seat_0123456789ab',
        mcp: [],
        skills: [],
        lifecycle: 'running',
        by: 'team up',
      }).id;
    }
    return {
      fixture,
      run: makeHarness(fixture, {
        workerSession: opts.workerSession,
        ...(opts.foregroundArgv0 === undefined ? {} : { foregroundArgv0: opts.foregroundArgv0 }),
        ...(opts.newPaneScreen === undefined ? {} : { newPaneScreen: opts.newPaneScreen }),
        ...(opts.declaredCli === 'codex' ? { foregroundArgv0: 'codex', newPaneScreen: CODEX_NEW_IDLE } : {}),
      }),
      agentId,
    };
  }

  test.each([
    ['claude-code', '--dangerously-skip-permissions'],
    ['claude-code', '--permission-mode default'],
    ['codex', '--sandbox read-only --ask-for-approval on-request'],
  ] as const)('permission restore measurement: recorded %s %s reaches the dry-run plan', async (cli, mode) => {
    const launch = `${cli === 'codex' ? 'codex -m gpt-6.1-sol' : 'claude --model claude-opus-5-5'} ${mode}`;
    const { fixture, run } = seeded({
      declaredCli: cli, registry: 'mode-restore-session', state: 'mode-restore-session',
      launch, yaml: withoutChannel('worker', cli === 'codex' ? CODEX_TEAM_YAML : TEAM_YAML),
    });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--dry-run', '--json'], io, run.sources), io.out + io.err).toBe(0);
    const doc = JSON.parse(io.out);
    if (process.env.PERMISSION_RESTORE_EVIDENCE) {
      writeFileSync(join(process.env.PERMISSION_RESTORE_EVIDENCE, `plan-${cli}-${mode.includes('default') ? 'manual' : mode.includes('read-only') ? 'restricted' : 'bypass'}.json`), io.out);
    }
    expect(JSON.stringify(doc.plan)).toContain(mode);
    expect(run.did.runs).toEqual([]);
    expect(run.did.typed).toEqual([]);
  });

  test.each([
    ['manual', false], ['manual', true], ['auto', false], ['auto', true],
    ['bypass', false], ['bypass', true], ['unread', false], ['unread', true],
  ] as const)('permission restore read-back reports captured %s after ready (json=%s)', async (mode, json) => {
    const capture = readFileSync(new URL(`./fixtures/claude-code/2.1.346/permission-${mode === 'unread' ? 'manual' : mode}.txt`, import.meta.url), 'utf8');
    const screen = mode === 'unread' ? capture.replace(/^  ⏸.*$/m, '  ? for shortcuts') : capture;
    const { fixture, run } = seeded({
      registry: 'mode-restore-session', state: 'mode-restore-session',
      launch: 'claude --model claude-opus-5-5 --dangerously-skip-permissions',
      yaml: withoutChannel('worker'), newPaneScreen: screen,
    });
    let newPaneReads = 0;
    const before = run.sources.screenText;
    run.sources.screenText = (session, pane, cli) => {
      if (pane === 'pane-new') { newPaneReads++; return screen; }
      return before(session, pane, cli);
    };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', ...(json ? ['--json'] : [])], io, run.sources), io.out + io.err).toBe(0);
    const text = json ? JSON.parse(io.out).notes.join('\n') : io.out;
    if (mode === 'manual' || mode === 'auto') {
      expect(text).toContain(`worker: permission mode ${mode}; recorded launch says bypass; restart did not restore it`);
      expect(readFileSync(join(fixture.dir, 'team.log'), 'utf8')).toContain(`permission mode ${mode}; recorded launch says bypass`);
    } else expect(text).not.toContain('permission mode');
    if (json) assertMatchesOutputSchema(io.out, RESTART_OUTPUT_SCHEMA);
    expect(newPaneReads).toBe(1);
    expect(run.did.runs).toHaveLength(1);
    expect(run.did.typed).toEqual([]);
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.launch).toContain('--dangerously-skip-permissions');
  });

  test('both records agreeing on one id resume it on the new declaration', async () => {
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep' });
    registerDefaultChannel(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.runs.join('\n')).toContain('claude --model claude-opus-5-5 --resume ses_keep');
    expect(run.did.runs.join('\n')).toContain(CHANNEL_FLAG);
    expect(io.err).toBe('');
    const log = readFileSync(join(fixture.dir, 'team.log'), 'utf8');
    expect(log).toContain('worker: resuming session ses_keep on the new declaration');
    // The relaunch's herdr reading carried no id here: the registry keeps the one it held rather
    // than clearing it, so the next restart can still bind the conversation.
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).toBe('ses_keep');
  });

  // The check and the command it prints, on one fixture: herdr still names the seat on its
  // recorded pane, in this session, and the process there is not the one the record's launch
  // started. The registry binds the conversation herdr reports for the seat, so the pane is
  // provably the seat's and the pane's process is the restored launch. `team register` refuses a
  // pane holding another process, and a restart would abandon a live restored session that
  // `team up` can adopt in place, so the check names neither: the repair is `team up`, whose own
  // plan writes the restored launch identity before its address pass reads the pane.
  test('check names team up for a replaced process it can prove restored, and never a restart', async () => {
    // The team file opts the worker in to the socket (`inbound: accept`): the launch's own accept
    // authorizes nothing alone.
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep', workerSession: 'ses_keep', launched: true, yaml: TEAM_YAML.replace('    name: worker\n', '    name: worker\n    inbound: accept\n') });
    // The registry record a plain-name send resolves: the check reads the seat's agent record
    // through it, and the restart's own binding reads the same one.
    upsertTeam(fixture.home, teamIdOf(fixture.root), {
      project: 'acme',
      session: 'acme',
      root: fixture.root,
      at: NOW.toISOString(),
    });
    // The pane's own reading: a process whose shell and CLI pids are not the recorded ones, and
    // the socket that process carries — the one every reader without a pane skips.
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const sockets = join(fixture.base, 'sockets');
    mkdirSync(sockets, { recursive: true });
    writeFileSync(join(sockets, '201.sock'), '');
    // The launch's generated settings declare accept, backdated so the socket stands newer, and the
    // team file's own word opts the seat in.
    const settings = cliHookSettingsPath(fixture.dir, 'acme', 'worker');
    if (settings === null) throw new Error('the fixture declares no settings path for worker');
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ crossSessionInbound: 'accept' }));
    const past = new Date(NOW.getTime() - 60_000);
    utimesSync(settings, past, past);

    const checkIo = testIo(fixture.root, { kind: 'owner' });
    const code = runTeamCheck({ file: '.agents/team.yaml' }, checkIo, {
      live: () => ({
        running: true,
        agents: [{ name: 'worker', agent: 'claude-code', pane: 'pane-old', workspace: 'ws-old', status: 'idle', cwd: fixture.root, session: 'ses_keep' }],
        workspaces: [{ id: 'ws-old', label: 'old' }],
        screens: { 'pane-old': CLAUDE_IDLE },
        processes: { 'pane-old': { shell: 101, foreground: [201] } },
      }),
      branch: () => 'main',
      standing: () => approvalStanding(fixture.root, fixture.home),
      now: () => NOW,
      home: fixture.home,
      sockets,
    });
    expect(code).toBe(1);
    // The line itself, whole: the honest reason, and the repair that runs — `team up` adopts the
    // restored process in place and records the address in one run. Never the `team register`
    // this record refuses, and never a restart of a live session the same run can adopt.
    expect(checkIo.out).toContain(
      "difference: worker: a reader without its pane sees pull-on-turn, not push: only the socket its pane's processes carry proves it, and its agent record holds no address this session can dial\n  repair: team up\n",
    );
    expect(checkIo.out).not.toContain('  repair: team restart worker');
  });

  // The incident's shape, on the CLI whose native route binds through the registry: the record
  // holds the stable handle of an earlier incarnation while the seat state names its own id. The
  // resume read refuses — correctly — and the relaunch starts fresh. The launch's own registry
  // write is the authority that repairs the record: the live seat id becomes its handle, so the
  // two records agree again and the native route binds (a send after the restart is native, not
  // a drop). An ordinary write, or a state mint alone, still never rewrites a handle.
  test('a relaunch repairs a record left with another incarnation\'s handle, and the native binding returns', async () => {
    const { fixture, run, agentId } = seeded({ registry: 'ses_keep', state: 'ses_keep', declaredCli: 'codex' });
    const OTHER = 'seat_fedcba987654';
    updateAgent(fixture.home, agentId!, { seat_handle: OTHER });
    expect(recordedSeatSession({
      home: fixture.home,
      root: fixture.root,
      herdrSession: 'acme',
      seat: { name: 'worker', cli: 'codex' },
      state: readState(fixture.dir).sessions.acme?.seats.worker,
    })).toEqual({ kind: 'refused', why: 'the record is another agent for this seat' });

    // The relaunched pane reports the conversation it actually started, as herdr does live.
    const agents = run.sources.upLaunch.agents;
    run.sources.upLaunch.agents = (session) => (agents(session) ?? []).map((agent) => (
      agent.pane.startsWith('pane-new') ? { ...agent, agent: 'codex', session: 'ses_new' } : agent
    ));
    run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
    // The old pane draws Codex's own screens around the one exit text the stop types.
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    expect(io.err).toContain('not resuming its recorded session (the record is another agent for this seat)');
    expect(run.did.runs.join('\n')).not.toMatch(/(^|\s)(--resume|-r|resume)(=|\s|$)/);
    const seat = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(seat?.id).toBe('seat_0123456789ab');
    expect(seat?.agent_session).toBe('ses_new');
    const record = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' });
    expect(record?.id).toBe(agentId);
    expect(record?.seat_handle).toBe('seat_0123456789ab');
    expect(record?.reach.agent_session).toBe('ses_new');
    // The read the Codex native route makes: the record and the state now bind this seat.
    expect(recordedSeatSession({
      home: fixture.home,
      root: fixture.root,
      herdrSession: 'acme',
      seat: { name: 'worker', cli: 'codex' },
      state: seat,
    }).kind).toBe('bound');
  });

  // The incident's other ending, and the live shape: the relaunched pane never reports the thread
  // it started, so the state ends naming no conversation while the managed launch has recorded a
  // fresh endpoint and a fresh presence incarnation for it. The endpoint's own thread read is made
  // and proves nothing (a socket that is not listening here), so the restart says exactly that
  // (pull-only), and the class a send prints must say the same: the runtime queue is addressed by
  // the conversation the records bind, and an endpoint alone never wakes anybody.
  test('a restart whose new pane and endpoint name no thread is no queue, and the class falls to its typed wake', async () => {
    const { fixture, run, agentId } = seeded({ registry: 'ses_old', declaredCli: 'codex' });
    updateAgent(fixture.home, agentId!, { seat_handle: 'seat_fedcba987654' });
    const BOUND = 'prs_fedcba987654';
    // What the real managed launch leaves: the endpoint, recorded under a fresh incarnation.
    run.sources.upLaunch.codexEndpoint = managedEndpoint(fixture, BOUND);
    // The endpoint read this run makes: the socket is gone, so no thread is proven.
    run.sources.codexThreads = async () => ({
      kind: 'unavailable',
      why: 'the Codex endpoint socket is not listening (ENOENT)',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
    // The old pane draws Codex's own screens around the one exit text the stop types; the new
    // pane draws the idle prompt, but herdr lists no session for it.
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    // The resume read refuses the record that is another agent's, and the relaunch starts fresh.
    expect(io.err).toContain('not resuming its recorded session (the record is another agent for this seat)');
    // The pull-only reason is the binder's own: the endpoint read it made proves no thread.
    expect(io.out).toContain('pull-only: the Codex endpoint socket is not listening (ENOENT)');
    // The managed launch did its part: endpoint and incarnation are recorded, bound to each other.
    const seat = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(seat?.presence_binding).toBe(BOUND);
    expect(seat?.codex_endpoint?.binding).toBe(BOUND);
    // The conversation did not come with them: the pane reported no thread, so the state names
    // none, and the record keeps the one it held before the restart. Nothing addresses the queue.
    expect(seat?.agent_session).toBeUndefined();
    const record = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' });
    expect(record?.seat_handle).toBe('seat_0123456789ab');
    expect(record?.reach.agent_session).toBe('ses_old');
    expect(recordedSeatSession({
      home: fixture.home,
      root: fixture.root,
      herdrSession: 'acme',
      seat: { name: 'worker', cli: 'codex' },
      state: seat,
    }).kind).toBe('none');

    // The class a send prints for this seat: the endpoint is there, but with no bound
    // conversation it is no wake, and the words say what will actually happen.
    const delivery = seatDeliveryClass({
      home: fixture.home,
      dir: fixture.dir,
      root: fixture.root,
      session: 'acme',
      seat: 'worker',
      declared: { cli: 'codex', launch: 'codex -m gpt-6.1-sol' },
      state: seat,
    });
    // No queue takes the message; the profile's typed wake is what reaches the seat.
    expect(delivery.class).toBe('typed-wake');
    expect(delivery.evidence.endpoint).toBe(false);
    expect(delivery.evidence.conversation).toBe(false);
    // The run says which read proved nothing, so a reader can tell an unreadable endpoint from a
    // pane that simply reported no thread.
    const log = readFileSync(join(fixture.dir, 'team.log'), 'utf8');
    expect(log).toContain('worker: no thread was bound from its Codex endpoint (the Codex endpoint socket is not listening (ENOENT))');
  });

  // The incident's live repair, on the preferred path: the relaunched pane reports no thread, but
  // the managed endpoint its launch started holds exactly one loaded thread, and that thread is
  // the conversation the seat's runtime queue is addressed by. The restart reads it from the
  // endpoint (never from the pane) and binds it to both records, so the seat ends reachable
  // through its queue rather than only at its next turn.
  test('a restart binds the one thread its Codex endpoint holds, and the class claims the wake', async () => {
    const { fixture, run, agentId } = seeded({ registry: 'ses_old', declaredCli: 'codex' });
    updateAgent(fixture.home, agentId!, { seat_handle: 'seat_fedcba987654' });
    const BINDING = 'prs_fedcba987654';
    const THREAD = '019a0000-aaaa-7bbb-8ccc-ddddeeeeffff';
    run.sources.upLaunch.codexEndpoint = managedEndpoint(fixture, BINDING);
    const asked: string[] = [];
    run.sources.codexThreads = async (endpoint) => {
      asked.push(endpoint);
      return { kind: 'read', ids: [THREAD] };
    };
    run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    // The read is addressed by the seat's own recorded endpoint, never a home-derived path.
    expect(asked).toEqual([ownedEndpointUrl(fixture, BINDING)]);
    expect(io.out).not.toContain('pull-only');
    // Both records now name the endpoint's thread, under the incarnation the launch wrote.
    const seat = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(seat?.presence_binding).toBe(BINDING);
    expect(seat?.agent_session).toBe(THREAD);
    const record = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' });
    expect(record?.seat_handle).toBe('seat_0123456789ab');
    expect(record?.reach.agent_session).toBe(THREAD);
    expect(recordedSeatSession({
      home: fixture.home,
      root: fixture.root,
      herdrSession: 'acme',
      seat: { name: 'worker', cli: 'codex' },
      state: seat,
    }).kind).toBe('bound');
    // The native route and the class read the same binding: this seat can be woken while idle.
    const delivery = seatDeliveryClass({
      home: fixture.home,
      dir: fixture.dir,
      root: fixture.root,
      session: 'acme',
      seat: 'worker',
      declared: { cli: 'codex', launch: 'codex -m gpt-6.1-sol' },
      state: seat,
    });
    expect(delivery.class).toBe('between-turns');
    expect(delivery.words).toBe('woken through its runtime queue');
    expect(delivery.evidence.endpoint).toBe(true);
    expect(delivery.evidence.conversation).toBe(true);
    const log = readFileSync(join(fixture.dir, 'team.log'), 'utf8');
    expect(log).toContain(`worker: its Codex endpoint holds thread ${THREAD}; bound as the seat's session`);
  });

  // A managed Codex seat whose endpoint could not start must not be stopped first: the preflight
  // is read before the stop, and a refusal leaves the old CLI running with nothing typed.
  test.each([false, true])('dry parity: a managed Codex endpoint refusal stops nothing (dry=%s)', async (dry) => {
    const { fixture, run, agentId } = seeded({ registry: 'ses_old', declaredCli: 'codex' });
    updateAgent(fixture.home, agentId!, { seat_handle: 'seat_fedcba987654' });
    const asked: string[] = [];
    run.sources.upLaunch.codexEndpoint = {
      ...managedEndpoint(fixture, 'prs_fedcba987654'),
      preflight: (input: { seat: string }) => { asked.push(input.seat); return 'no socket path this build can bind'; },
    } as unknown as NonNullable<Launch['codexEndpoint']>;
    run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const before = readState(fixture.dir).sessions.acme?.seats.worker;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', ...(dry ? ['--dry-run'] : [])], io, run.sources)).not.toBe(0);
    expect(asked).toEqual(['worker']);
    expect(run.did.typed).toEqual([]);
    expect(io.err).toContain('no socket path this build can bind; left running, nothing typed');
    expect(readState(fixture.dir).sessions.acme?.seats.worker).toEqual(before);
  });

  // The decision before the stop is the plan's own: a line that opts out of the endpoint plans no
  // managed launch, so its preflight is never asked and the restart goes on.
  test('a restart whose line plans no managed endpoint never asks the endpoint preflight', async () => {
    const line = 'codex -m gpt-6.1-sol --no-daemon';
    const { fixture, run, agentId } = seeded({
      registry: 'ses_old',
      declaredCli: 'codex',
      launch: line,
      yaml: CODEX_TEAM_YAML.replace('    launch: codex -m gpt-6.1-sol', `    launch: ${line}`),
    });
    updateAgent(fixture.home, agentId!, { seat_handle: 'seat_fedcba987654' });
    const asked: string[] = [];
    run.sources.upLaunch.codexEndpoint = {
      ...managedEndpoint(fixture, 'prs_fedcba987654'),
      preflight: (input: { seat: string }) => { asked.push(input.seat); return 'would refuse'; },
    } as unknown as NonNullable<Launch['codexEndpoint']>;
    run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    await runRestart(['worker'], io, run.sources);
    expect(asked).toEqual([]);
    expect(io.err).not.toContain('would refuse');
  });

  // A shipped launcher resolves its own line, which the plan attaches to the endpoint even when the
  // recorded line opted out: the preview reads the resolved launch, so the preflight is asked and
  // its refusal stops nothing.
  test('a shipped-launcher restart asks the preflight of the resolved launch and stops nothing on refusal', async () => {
    const line = 'codex -m gpt-6.1-sol --no-daemon';
    const { fixture, run, agentId } = seeded({
      registry: 'ses_old',
      declaredCli: 'codex',
      launch: line,
      yaml: CODEX_TEAM_YAML.replace('    launch: codex -m gpt-6.1-sol', `    launch: ${line}\n    launcher: codex\n    cwd: .`),
    });
    updateAgent(fixture.home, agentId!, { seat_handle: 'seat_fedcba987654' });
    const asked: string[] = [];
    run.sources.upLaunch.codexEndpoint = {
      ...managedEndpoint(fixture, 'prs_fedcba987654'),
      preflight: (input: { seat: string }) => { asked.push(input.seat); return 'the endpoint folder is not a plain directory'; },
    } as unknown as NonNullable<Launch['codexEndpoint']>;
    run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, run.sources);
    expect(io.err).toContain('the endpoint folder is not a plain directory; left running, nothing typed');
    expect(code).not.toBe(0);
    expect(asked).toEqual(['worker']);
    expect(run.did.typed).toEqual([]);
    expect(run.did.closed).toEqual([]);
  });

  // The ambiguous reading: the endpoint holds two threads, so neither is proven to be this seat's.
  // Nothing is bound, and the restart stays honest about what a send will do.
  test('a restart whose Codex endpoint holds more than one thread binds none and stays pull-only', async () => {
    const { fixture, run, agentId } = seeded({ registry: 'ses_old', declaredCli: 'codex' });
    updateAgent(fixture.home, agentId!, { seat_handle: 'seat_fedcba987654' });
    const BINDING = 'prs_fedcba987654';
    run.sources.upLaunch.codexEndpoint = managedEndpoint(fixture, BINDING);
    run.sources.codexThreads = async () => ({
      kind: 'read',
      ids: ['019a0000-aaaa-7bbb-8ccc-ddddeeeeffff', '019a0000-1111-7222-8333-444455556666'],
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 300, foreground: [301] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    // Several threads prove nothing; the summary says which reading refused it.
    expect(io.out).toContain("pull-only: its Codex endpoint holds 2 threads; none is proven to be this seat's");
    const seat = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(seat?.agent_session).toBeUndefined();
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).toBe('ses_old');
    const log = readFileSync(join(fixture.dir, 'team.log'), 'utf8');
    expect(log).toContain('worker: no thread was bound from its Codex endpoint (its Codex endpoint holds 2 threads; none is proven to be this seat\'s)');
  });

  test('a host-restored process on the recorded pane can be replaced when its registry session agrees', async () => {
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep', workerSession: 'ses_keep', launched: true });
    registerDefaultChannel(fixture);
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources), io.err + io.out).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.runs.join('\n')).toContain('claude --model claude-opus-5-5 --resume ses_keep');
    expect(run.did.runs.join('\n')).toContain(CHANNEL_FLAG);
    expect(io.err).toBe('');
  });

  test('a state-file session alone cannot prove a host-restored process when the registry disagrees', async () => {
    const { fixture, run } = seeded({ registry: 'ses_registry', state: 'ses_state', workerSession: 'ses_state', launched: true });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(io.err).toContain('has a process in its old pane that is not the signed seat; left as it is');
  });

  test('a restored Codex seat is proven by the registry binding and resumes that conversation through its launcher', async () => {
    // The state predates the id, and this profile resumes by subcommand, not by a flag: the
    // registry record is the only proof, the live agent's own session is what it is compared
    // against, and the relaunch carries the recorded id as a word after `resume`.
    const { fixture, run } = seeded({ registry: 'ses_codex', declaredCli: 'codex', workerSession: 'ses_codex', launched: true });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    // The old pane draws its exit text once the stop types it; the new pane draws the idle
    // prompt this declaration's model names.
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    // The recorded recipe, then Codex's own resume subcommand with the id the pane proved.
    expect(run.did.runs.join('\n')).toContain('codex -m gpt-6.1-sol resume ses_codex');
    // Not a flag: the id is a word after `resume`, as `codex resume --help` measures it.
    expect(run.did.runs.join('\n')).not.toContain('--resume');
    expect(io.err).toBe('');
  });

  test('a restored Antigravity seat is proven by the registry binding and resumes that conversation through its launcher', async () => {
    // The state predates the id. The registry record is the proof, the live agent's own session
    // is what it is compared against, and the relaunch appends the measured `--conversation=<id>`.
    const { fixture, run } = seeded({
      registry: AGY_CONVERSATION,
      cli: 'antigravity',
      model: 'Gemini Flash',
      version: '3.8',
      yaml: AGY_TEAM_YAML,
      launch: 'agy',
      workerSession: AGY_CONVERSATION,
      launched: true,
      foregroundArgv0: 'agy',
      newPaneScreen: AGY_IDLE,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.4.2' };
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? AGY_IDLE : AGY_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    // A typical `agy` seat: the profile's unattended flag follows the conversation the record named.
    expect(run.did.runs.join('\n')).toContain(
      `AGENT_UNATTENDED=1 agy --conversation=${AGY_CONVERSATION} --dangerously-skip-permissions`,
    );
    expect(io.err).toBe('');
  });

  test.each([[false, false], [true, false], [false, true], [true, true]] as const)('a guarded native same-pane restart records the launch before its exit hook (dev mode %s, interrupted %s)', async (dev, interrupted) => {
    const { fixture, run } = seeded({ registry: AGY_CONVERSATION, cli: 'antigravity',
      model: 'Gemini Flash', version: '3.8',
      yaml: AGY_TEAM_YAML.replace('    launch: agy', '    launch: agy\n    mode: shared\n    cwd: work')
        .replace('workspace:\n  mode: shared', 'workspace:\n  mode: shared\n  protected: []'),
      launch: 'agy', workerSession: AGY_CONVERSATION, launched: true,
      foregroundArgv0: 'agy', newPaneScreen: AGY_IDLE });
    const start = join(fixture.root, 'work'); mkdirSync(start);
    updateState(fixture.dir, state => {
      const worker = state.sessions.acme!.seats.worker!;
      worker.start_cwd = start;
      if (interrupted) {
        worker.stage = 'launched';
        delete worker.launched;
        worker.pane_shell = 100;
        worker.pane_shell_start = 1000;
      }
    });
    const stopped = () => interrupted || run.did.signals.length > 0;
    if (interrupted) {
      const agents = run.sources.agents;
      run.sources.agents = session => agents(session)?.filter(agent => run.did.runs.length > 0 || agent.pane !== 'pane-old') ?? null;
      run.sources.upLaunch.agents = run.sources.agents;
    }
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.4.2' };
    run.sources.screenText = () => AGY_IDLE;
    run.sources.upLaunch.processStartOf = pid => pid === 100 ? 1000 : 2000;
    run.sources.upLaunch.processInfo = () => stopped() && run.did.runs.length === 0
      ? { shell: 100, foreground: [100] } : { shell: 100, foreground: [200] };
    run.sources.upLaunch.paneText = () => stopped() && run.did.runs.length === 0 ? '~/synthetic\n❯ ' : AGY_IDLE;
    run.sources.upLaunch.workspacePanes = (_session, workspace) => workspace === 'ws-old' ? ['pane-old'] : [];
    const original = run.sources.upLaunch.paneRun;
    run.sources.upLaunch.seatLaunch = (session, pane, command, _expected, beforeSend) => {
      const current = readState(fixture.dir).sessions.acme!.seats.worker;
      expect(current?.pane).toBe('pane-old');
      expect(current?.exit_watch?.episode).toMatch(/^exit_/);
      const why = beforeSend(100, 1000);
      if (typeof why === 'string') return { sent: false, why, retry: false };
      return original(session, pane, command) ? { sent: true } : { sent: false, why: 'synthetic refusal', retry: false };
    };
    const io = testIo(fixture.root, { kind: 'owner' });
    if (dev) io.env.TEAMCLI_DEV_MODE = '1';
    expect(await runRestart(['worker'], io, run.sources), io.out + io.err).toBe(0);
    expect(run.did.runs).toHaveLength(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    if (interrupted) expect(run.did.signals).toEqual([]);
    expect(readState(fixture.dir).sessions.acme!.seats.worker).toMatchObject({
      pane: 'pane-old', workspace: 'ws-old', stage: 'ready', id: 'seat_0123456789ab', start_cwd: start,
    });
  });

  test('a restored Antigravity wrapper keeps --conversation=<id> on the forwarded launch line', async () => {
    const neonIdle = AGY_IDLE.replaceAll('Gemini 3.8 Flash', 'Gemini 4 Neon').replace('(High)', '(Medium)').replace('· high', '· medium');
    const launch = 'zsh /home/owner/as-floor.sh agy --model gemini-4-neon-medium';
    const { fixture, run } = seeded({
      registry: AGY_CONVERSATION,
      cli: 'antigravity',
      model: 'Gemini Neon',
      version: '4',
      yaml: AGY_TEAM_YAML.replace('Gemini Flash', 'Gemini Neon').replace('3.8', '4').replace('    launch: agy', `    launch: ${launch}`),
      launch,
      workerSession: AGY_CONVERSATION,
      launched: true,
      foregroundArgv0: 'agy',
      newPaneScreen: neonIdle,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.4.2' };
    run.sources.screenText = () => neonIdle;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources), io.err + io.out).toBe(0);
    expect(run.did.runs.join('\n')).toContain(
      `AGENT_UNATTENDED=1 ${launch} --conversation=${AGY_CONVERSATION} --dangerously-skip-permissions`,
    );
  });

  test('a restored Antigravity wrapper on retired Flash refuses before closing its pane', async () => {
    const launch = 'zsh /home/owner/as-floor.sh agy --model gemini-3.8-flash';
    const { fixture, run } = seeded({
      registry: AGY_CONVERSATION,
      cli: 'antigravity',
      model: 'Gemini Flash',
      version: '3.8',
      yaml: AGY_TEAM_YAML.replace('    launch: agy', `    launch: ${launch}`),
      launch,
      workerSession: AGY_CONVERSATION,
      launched: true,
      foregroundArgv0: 'agy',
      newPaneScreen: AGY_IDLE,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.4.2' };
    run.sources.screenText = () => AGY_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(io.err + io.out).toContain('Gemini 3.8 Flash is retired');
    expect(run.did.closed).not.toContain('ws-old');
    expect(run.did.runs).toEqual([]);
  });

  test.each([false, true])('dry parity: a signed-out replacement leaves the live Grok untouched (dry=%s)', async (dry) => {
    const { fixture, run } = seeded({
      registry: GROK_SESSION, cli: 'grok', model: 'Grok', version: '4.7', yaml: GROK_TEAM_YAML,
      launch: 'grok', workerSession: GROK_SESSION, launched: true, foregroundArgv0: 'grok', newPaneScreen: GROK_IDLE,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.0.52' };
    run.sources.screenText = () => GROK_IDLE;
    const calls: string[][] = [];
    run.sources.authCommand = (binary, args) => {
      calls.push([binary, ...args]);
      return { status: 0, stdout: 'Error: Not authenticated. Please run grok login.\n', stderr: '' };
    };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--json', ...(dry ? ['--dry-run'] : [])], io, run.sources)).toBe(1);
    expect(io.out).toContain('signed out: the relaunch would stop at sign-in; owner signs in first');
    expect(calls).toEqual([['grok', 'models']]);
    expect(run.did.closed).toEqual([]);
    expect(run.did.signals).toEqual([]);
    expect(run.did.typed).toEqual([]);
    expect(run.did.runs).toEqual([]);
  });

  test('dry parity: live restart rechecks login before its first effect', async () => {
    const { fixture, run } = seeded({
      registry: GROK_SESSION, cli: 'grok', model: 'Grok', version: '4.7', yaml: GROK_TEAM_YAML,
      launch: 'grok', workerSession: GROK_SESSION, launched: true, foregroundArgv0: 'grok', newPaneScreen: GROK_IDLE,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.0.52' };
    run.sources.screenText = () => GROK_IDLE;
    const calls: string[][] = [];
    run.sources.authCommand = (binary, args) => {
      calls.push([binary, ...args]);
      return { status: 0, stdout: calls.length === 1 ? 'Authenticated' : 'Not authenticated', stderr: '' };
    };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--json'], io, run.sources)).toBe(1);
    expect(io.out).toContain('signed out: the relaunch would stop at sign-in; owner signs in first');
    expect(calls).toEqual([['grok', 'models'], ['grok', 'models']]);
    expect(run.did.closed).toEqual([]);
    expect(run.did.signals).toEqual([]);
    expect(run.did.typed).toEqual([]);
    expect(run.did.runs).toEqual([]);
  });

  test('a restored Grok seat is proven by the registry binding and resumes that conversation through its launcher', async () => {
    // The state predates the id. The registry record is the proof, and the relaunch appends
    // the measured `-r <id>` before the profile's unattended flag.
    const { fixture, run } = seeded({
      registry: GROK_SESSION,
      cli: 'grok',
      model: 'Grok',
      version: '4.7',
      yaml: GROK_TEAM_YAML,
      launch: 'grok',
      workerSession: GROK_SESSION,
      launched: true,
      foregroundArgv0: 'grok',
      newPaneScreen: GROK_IDLE,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.0.52' };
    run.sources.authCommand = () => ({ status: 1, stdout: '', stderr: 'Provider request timed out' });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? GROK_IDLE : GROK_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.runs.join('\n')).toContain(
      `AGENT_UNATTENDED=1 grok -r ${GROK_SESSION} --trust --permission-mode auto --allow 'Bash(bun *)' --allow 'Bash(team *)' --allow 'Bash(git *)' --sandbox team-seat-acme-worker`,
    );
    expect(io.err).toBe('');
  });

  test('a restarted seat that declares a relative folder records it absolute, against the team root', async () => {
    // A Cursor seat's own folder, written relative to the project: the start check returns it as
    // written, and the record must still hold the absolute folder (a relative one made every
    // client key's placement check refuse).
    const yaml = CURSOR_TEAM_YAML
      .replace('    launch: cursor-agent --model cursor-model', '    launch: cursor-agent --model cursor-model\n    cwd: web')
      .replace('workspace:\n  mode: shared\n', 'workspace:\n  mode: shared\n  protected: []\n');
    const { fixture, run } = seeded({
      registry: 'ses_keep',
      state: 'ses_keep',
      cli: 'cursor',
      model: 'Grok',
      version: '4.7',
      yaml,
      launch: 'cursor-agent --model cursor-model',
      foregroundArgv0: 'cursor-agent',
      newPaneScreen: CURSOR_IDLE,
      launched: true,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    mkdirSync(join(fixture.root, 'web'), { recursive: true });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--abandon'], io, run.sources), io.err).toBe(0);
    const recorded = readState(fixture.dir).sessions.acme?.seats.worker?.start_cwd;
    expect(recorded).toBe(join(fixture.root, 'web'));
    expect(isAbsolute(recorded!)).toBe(true);
  });

  for (const prior of [{ label: 'an older absolute folder', value: '/elsewhere/old-seat-folder' }, { label: 'a malformed value', value: 42 }]) {
    test(`a replacement workspace records its own folder over ${prior.label}`, async () => {
      // The prior record named another folder (or no path at all); the restart makes a new
      // workspace, and that workspace's folder is the one recorded, without a crash.
      const yaml = CURSOR_TEAM_YAML
        .replace('    launch: cursor-agent --model cursor-model', '    launch: cursor-agent --model cursor-model\n    cwd: web')
        .replace('workspace:\n  mode: shared\n', 'workspace:\n  mode: shared\n  protected: []\n');
      const { fixture, run } = seeded({
        registry: 'ses_keep', state: 'ses_keep', cli: 'cursor', model: 'Grok', version: '4.7', yaml,
        launch: 'cursor-agent --model cursor-model', foregroundArgv0: 'cursor-agent', newPaneScreen: CURSOR_IDLE, launched: true,
      });
      updateState(fixture.dir, (state) => {
        (state.sessions.acme!.seats.worker as { start_cwd?: unknown }).start_cwd = prior.value;
      });
      run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
      mkdirSync(join(fixture.root, 'web'), { recursive: true });
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker', '--abandon'], io, run.sources), io.err).toBe(0);
      expect(readState(fixture.dir).sessions.acme?.seats.worker?.start_cwd).toBe(join(fixture.root, 'web'));
      // The folder carried while the record was dropped is gone once the record holds it again.
      expect((readState(fixture.dir).sessions.acme as { retained_start_cwd?: unknown }).retained_start_cwd).toBeUndefined();
    });
  }

  test('a seat whose own folder its sandbox refuses is not stopped: its record and folder stay as they are', async () => {
    // A Grok seat whose own folder its sandbox refuses. Before 2026-11-15 the old pane was closed,
    // the relaunch left out, and the record dropped; the relaunch plan is now read before the stop.
    const yaml = GROK_TEAM_YAML
      .replace('    launch: grok', '    launch: grok\n    cwd: web')
      .replace('workspace:\n  mode: shared\n', 'workspace:\n  mode: shared\n  protected: []\n');
    const { fixture, run } = seeded({
      registry: GROK_SESSION, cli: 'grok', model: 'Grok', version: '4.7', yaml, launch: 'grok',
      workerSession: GROK_SESSION, launched: true, foregroundArgv0: 'grok', newPaneScreen: GROK_IDLE,
    });
    updateState(fixture.dir, (state) => {
      const worker = state.sessions.acme!.seats.worker!;
      delete (worker as { id?: string }).id;
      worker.start_cwd = '/elsewhere/where-it-ran';
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.0.52' };
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? GROK_IDLE : GROK_IDLE;
    mkdirSync(join(fixture.root, 'web'), { recursive: true });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(io.err).toContain('left as it is');
    expect(run.did.closed).toEqual([]);
    const session = readState(fixture.dir).sessions.acme as { seats: Record<string, { start_cwd?: string }>; retained_start_cwd?: Record<string, unknown> };
    expect(session.seats.worker?.start_cwd).toBe('/elsewhere/where-it-ran');
    expect(session.retained_start_cwd).toBeUndefined();
  });

  test('a pane recorded in another folder than today\'s plan is not reused: the seat starts in a fresh workspace', async () => {
    const yaml = CURSOR_TEAM_YAML
      .replace('    launch: cursor-agent --model cursor-model', '    launch: cursor-agent --model cursor-model\n    cwd: web')
      .replace('workspace:\n  mode: shared\n', 'workspace:\n  mode: shared\n  protected: []\n');
    const { fixture, run } = seeded({
      registry: 'ses_keep', state: 'ses_keep', cli: 'cursor', model: 'Grok', version: '4.7', yaml,
      launch: 'cursor-agent --model cursor-model', foregroundArgv0: 'cursor-agent', newPaneScreen: CURSOR_IDLE, launched: true,
    });
    mkdirSync(join(fixture.root, 'web'), { recursive: true });
    mkdirSync(join(fixture.root, 'old'), { recursive: true });
    updateState(fixture.dir, (state) => { state.sessions.acme!.seats.worker!.start_cwd = join(fixture.root, 'old'); });
    // The old pane returns to its shell after the exit: in the same folder it would be reused.
    run.sources.upLaunch.processInfo = (_session, pane) => (pane === 'pane-old' ? { shell: 100, foreground: [100] } : { shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--abandon'], io, run.sources), io.err).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.created).toBeGreaterThan(0);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.start_cwd).toBe(join(fixture.root, 'web'));
  });

  /** The Grok seat at pane-old, its CLI (200) in front until it is signalled; then the pane stands
   *  at its shell (100) until a relaunch runs there and draws Grok's idle prompt. */
  function grokKeptPane(yaml: string, startCwd: (fixture: Fixture) => string) {
    const scene = seeded({
      registry: GROK_SESSION, cli: 'grok', model: 'Grok', version: '4.7', yaml, launch: 'grok',
      workerSession: GROK_SESSION, launched: true, foregroundArgv0: 'grok', newPaneScreen: GROK_IDLE,
    });
    const { fixture, run } = scene;
    updateState(fixture.dir, (state) => { state.sessions.acme!.seats.worker!.start_cwd = startCwd(fixture); });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.0.52' };
    // The stop types nothing: the worker's CLI has exited once it was signalled.
    const exited = () => run.did.signals.length > 0;
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? GROK_IDLE : GROK_IDLE;
    run.sources.upLaunch.processInfo = (_session, pane) =>
      (pane === 'pane-old' && exited() && run.did.runs.length === 0 ? { shell: 100, foreground: [100] } : { shell: 100, foreground: [200] });
    const paneText = run.sources.upLaunch.paneText;
    run.sources.upLaunch.paneText = (session, pane) => (pane !== 'pane-old' ? paneText(session, pane) : run.did.runs.length > 0 ? GROK_IDLE : exited() ? '~/acme\n❯ ' : paneText(session, pane));
    run.sources.upLaunch.workspacePanes = (_session, workspace) => (workspace === 'ws-old' ? ['pane-old'] : []);
    return scene;
  }

  test('a Grok pane kept at its shell in its own folder is relaunched there, not stopped and refused', async () => {
    // 2026-11-14: a restart stopped a Grok seat, kept its pane at the shell, and then refused the
    // in-place launch ("its reused pane has no recorded start folder"), leaving the seat stopped.
    const { fixture, run } = grokKeptPane(GROK_TEAM_YAML, (f) => join(f.base, 'worker-tree'));
    const io = testIo(fixture.root, { kind: 'owner' });
    const code = await runRestart(['worker'], io, run.sources);
    expect(io.err).not.toContain('no recorded start folder');
    expect(code, io.err).toBe(0);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.stage).toBe('ready');
  });

  test('a launch the plan refuses is refused before the seat is stopped: the running seat keeps running', async () => {
    // The seat's folder is outside its Grok sandbox grants: the relaunch would be refused, so the
    // restart refuses first, and nothing is typed or closed.
    const yaml = GROK_TEAM_YAML
      .replace('    launch: grok', '    launch: grok\n    cwd: web')
      .replace('workspace:\n  mode: shared\n', 'workspace:\n  mode: shared\n  protected: []\n');
    const { fixture, run } = grokKeptPane(yaml, (f) => join(f.root, 'web'));
    mkdirSync(join(fixture.root, 'web'), { recursive: true });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(io.err).toContain('left as it is');
    expect(run.did.typed).toEqual([]);
    expect(run.did.closed).toEqual([]);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.pane).toBe('pane-old');
  });

  test('a restored Grok wrapper keeps -r <id> on the forwarded launch line', async () => {
    const launch = 'zsh /home/owner/as-floor.sh grok --model grok-4.7';
    const { fixture, run } = seeded({
      registry: GROK_SESSION,
      cli: 'grok',
      model: 'Grok',
      version: '4.7',
      yaml: GROK_TEAM_YAML.replace('    launch: grok', `    launch: ${launch}`),
      launch,
      workerSession: GROK_SESSION,
      launched: true,
      foregroundArgv0: 'grok',
      newPaneScreen: GROK_IDLE,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.doctor = { ...run.sources.doctor, version: () => '1.0.52' };
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? GROK_IDLE : GROK_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.runs.join('\n')).toContain(
      `AGENT_UNATTENDED=1 ${launch} -r ${GROK_SESSION} --trust --permission-mode auto --allow 'Bash(bun *)' --allow 'Bash(team *)' --allow 'Bash(git *)' --sandbox team-seat-acme-worker`,
    );
  });

  test('a restored Claude Code wrapper resumes inside its quoted script and says so before the close', async () => {
    // The launch line runs the CLI inside a quoted script: a word after the closing quote never
    // reaches `claude`, so the resume and the profile's options go inside it, and the pre-close
    // line quotes the line the run launches rather than the bare declaration.
    // This scene proves resume/profile placement; opt out of the unrelated default channel.
    const launch = 'zsh -lc "claude --model claude-opus-5-5"';
    const worker = `  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5`;
    const { fixture, run } = seeded({
      registry: 'ses_keep',
      state: 'ses_keep',
      workerSession: 'ses_keep',
      launched: true,
      launch,
      yaml: TEAM_YAML.replace(worker, worker.replace('launch: claude --model claude-opus-5-5', `channel: off\n    launch: ${launch}`)),
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    const resumed = 'zsh -lc "claude --model claude-opus-5-5 --resume ses_keep"';
    const settings = join(fixture.root, '.agents/hooks/acme/worker.json');
    const ran = run.did.runs.find((line) => line.includes('zsh -lc'));
    expect(ran).toBeDefined();
    // The resume and every profile option sit inside the quoted script, where the CLI reads
    // them; the settings file is the last word before the closing quote.
    expect(ran).toStartWith('TMPDIR=');
    expect(ran).toContain(' AGENT_UNATTENDED=1 zsh -lc "claude --model claude-opus-5-5 --resume ses_keep --dangerously-skip-permissions --name worker --append-system-prompt ');
    expect(ran?.endsWith(`--settings ${settings}"`)).toBe(true);
    expect(io.out).toContain(
      `worker: context: relaunch runs "${resumed}" in its own pane once the CLI exits (a new workspace if the pane does not return to its shell) and resumes the recorded conversation ses_keep\n`,
    );
    // The recipe the launch records is the declared line, with the resume it carried.
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.launch).toBe(resumed);
  });

  test('a wrapper chain hands the carried resume to the CLI as an argument', async () => {
    // The field's shape: a shell starts a wrapper that execs the command it is given, which starts
    // a second wrapper that handles some words itself and collects the rest for the CLI. Running
    // the line the restart plans proves which words reach the CLI, and in what order.
    const launch = '/bin/sh as-floor.sh /bin/bash claude-kimi.sh';
    const worker = `  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5`;
    const { fixture, run } = seeded({
      registry: 'ses_keep',
      state: 'ses_keep',
      workerSession: 'ses_keep',
      launched: true,
      launch,
      yaml: TEAM_YAML.replace(worker, worker.replace('launch: claude --model claude-opus-5-5', `launch: ${launch}`)),
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });

    // A stub CLI on PATH records the argv it is handed. The wrappers sit in the seat's folder,
    // where its launch line runs.
    const bin = join(fixture.base, 'bin');
    mkdirSync(bin, { recursive: true });
    const argvFile = join(fixture.base, 'argv.txt');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\0' "$@" > '${argvFile}'\n`, { mode: 0o755 });
    writeFileSync(join(fixture.root, 'as-floor.sh'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(
      join(fixture.root, 'claude-kimi.sh'),
      [
        '#!/bin/bash',
        'args=()',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    --model) model="$2"; shift 2 ;;',
        '    *) args+=("$1"); shift ;;',
        '  esac',
        'done',
        'exec claude --model "${model:-kimi-k2}" "${args[@]}"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    const command = run.did.runs.find((line) => line.includes('claude-kimi.sh'));
    expect(command).toBeDefined();
    execFileSync('/bin/sh', ['-c', command ?? ''], {
      cwd: fixture.root,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: fixture.home },
    });

    // The exact words the CLI receives, in order: the wrapper's own model, then the carried resume,
    // then the profile's unattended, naming, rules and hook options — and no positional prompt.
    // The stub terminates each word with NUL, so the multi-line rules text stays one word.
    const argv = readFileSync(argvFile, 'utf8').split('\0').filter((word) => word !== '');
    expect(argv).toHaveLength(13);
    expect(argv.filter((word) => word !== '--dangerously-load-development-channels' && word !== 'server:team-inbox').slice(0, 7)).toEqual([
      '--model',
      'kimi-k2',
      '--resume',
      'ses_keep',
      '--dangerously-skip-permissions',
      '--name',
      'worker',
    ]);
    expect(argv.slice(4, 6)).toEqual(['--dangerously-load-development-channels', 'server:team-inbox']);
    expect(argv[9]).toBe('--append-system-prompt');
    expect(argv[10]).toContain('Rules for this session');
    expect(argv[11]).toBe('--settings');
    expect(argv[12]).toMatch(/worker\.json$/);
  });

  test("a shell's own -c is not read as Claude Code's continue, so the line resumes", async () => {
    // `<shell> -c "<script>"` is the common quoted-script shape: the shell's -c is the shell's
    // option, not the CLI's continue. Both lines carry the recorded conversation, and the
    // profile's options go inside the script with it. The line is planned and recorded here;
    // the next scene runs one.
    // This scene proves resume/profile placement; opt out of the unrelated default channel.
    for (const launch of ['/bin/sh -c "claude --model claude-opus-5-5"', 'zsh -c "claude --model claude-opus-5-5"']) {
      const worker = `  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5`;
      const { fixture, run } = seeded({
        registry: 'ses_keep',
        state: 'ses_keep',
        workerSession: 'ses_keep',
        launched: true,
        launch,
        yaml: TEAM_YAML.replace(worker, worker.replace('launch: claude --model claude-opus-5-5', `channel: off\n    launch: ${launch}`)),
      });
      run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
      const io = testIo(fixture.root, { kind: 'owner' });

      expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
      const ran = run.did.runs.find((line) => line.includes('--resume ses_keep'));
      expect(ran).toBeDefined();
      const settings = join(fixture.root, '.agents/hooks/acme/worker.json');
      expect(ran).toStartWith('TMPDIR=');
      expect(ran).toContain(
        ` AGENT_UNATTENDED=1 ${launch.slice(0, -1)} --resume ses_keep --dangerously-skip-permissions --name worker --append-system-prompt `,
      );
      expect(ran?.endsWith(`--settings ${settings}"`)).toBe(true);
      expect(io.out).toContain('resumes the recorded conversation ses_keep');
    }
  });

  test('a quoted script hands the profile options to the CLI as arguments', async () => {
    // The field's shape: a launch line whose last word is a quoted script running the CLI. A word
    // after the closing quote never reaches the CLI, so the profile's options must go inside it.
    // Running the planned line with a stub CLI on PATH proves which words the CLI is handed — the
    // containment check on the line cannot see the difference. The shell's own -c is not Claude
    // Code's --continue: only the words inside the script are the CLI's.
    const launch = '/bin/sh -c "claude --model claude-opus-5-5"';
    const worker = `  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5`;
    const { fixture, run } = seeded({
      registry: 'ses_keep',
      state: 'ses_keep',
      workerSession: 'ses_keep',
      launched: true,
      launch,
      yaml: TEAM_YAML.replace(worker, worker.replace('launch: claude --model claude-opus-5-5', `launch: ${launch}`)),
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });

    const bin = join(fixture.base, 'bin');
    mkdirSync(bin, { recursive: true });
    const argvFile = join(fixture.base, 'argv.txt');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\0' "$@" > '${argvFile}'\n`, { mode: 0o755 });

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    const command = run.did.runs.find((line) => line.includes('/bin/sh -c'));
    expect(command).toBeDefined();
    execFileSync('/bin/sh', ['-c', command ?? ''], {
      cwd: fixture.root,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: fixture.home },
    });

    // Every word the CLI receives, in order: the line's own model, the carried resume, then the
    // profile's unattended, naming, rules and hook options — none of them after the closing quote.
    const argv = readFileSync(argvFile, 'utf8').split('\0').filter((word) => word !== '');
    expect(argv).toHaveLength(13);
    expect(argv.filter((word) => word !== '--dangerously-load-development-channels' && word !== 'server:team-inbox').slice(0, 7)).toEqual([
      '--model',
      'claude-opus-5-5',
      '--resume',
      'ses_keep',
      '--dangerously-skip-permissions',
      '--name',
      'worker',
    ]);
    expect(argv.slice(4, 6)).toEqual(['--dangerously-load-development-channels', 'server:team-inbox']);
    expect(argv[9]).toBe('--append-system-prompt');
    expect(argv[10]).toContain('Rules for this session');
    expect(argv[11]).toBe('--settings');
    expect(argv[12]).toMatch(/worker\.json$/);
  });

  test.each(['plain', 'quoted script', 'shipped launcher', 'directory already set'] as const)('a Codex restart makes its resume directory explicit (%s)', async (form) => {
    const recipe = 'codex -m gpt-6.1-sol';
    const launch = form === 'quoted script' ? `zsh -c '${recipe}'`
      : form === 'directory already set' ? `${recipe} -C./explicit` : recipe;
    const launcher = form === 'shipped launcher' ? '    launcher: codex\n' : '';
    const yaml = CODEX_TEAM_YAML.replace('  mode: shared\n', '  mode: shared\n  protected: []\n')
      .replace('    launch: codex -m gpt-6.1-sol', `${launcher}    cwd: "new work"\n    launch: ${JSON.stringify(launch)}`);
    const { fixture, run } = seeded({ registry: 'ses_codex', declaredCli: 'codex', workerSession: 'ses_codex', launched: true, yaml, launch });
    const cwd = join(fixture.root, 'new work');
    mkdirSync(cwd);
    const old = join(fixture.root, 'old work');
    mkdirSync(old);
    updateState(fixture.dir, (state) => { state.sessions.acme!.seats.worker!.start_cwd = old; });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.screenText = (_session, pane) => pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;

    const preview = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--dry-run'], preview, run.sources), preview.err).toBe(0);
    expect(preview.out).toContain(form === 'directory already set' ? '-C./explicit' : '--cd');
    expect(run.did.runs).toEqual([]);
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    const words = cliWordList('codex', run.did.runs.at(-1)!)!;
    const resume = words.indexOf('resume');
    expect(words[resume + 1]).toBe('ses_codex');
    const options = words.filter((word) => word === '--cd' || word.startsWith('--cd=') || word.startsWith('-C'));
    expect(options).toEqual(form === 'directory already set' ? ['-C./explicit'] : ['--cd']);
    if (form !== 'directory already set') {
      expect(words[words.indexOf('--cd') + 1]).toBe(cwd);
      const saved = readState(fixture.dir).sessions.acme!.seats.worker!;
      expect(saved.launch_line).toBeDefined();
      expect(saved.launch_line).not.toContain('--cd');
    }
  });

  test('a restored Codex wrapper keeps resume <id> after the flags the seat already names', async () => {
    const launch = 'zsh /home/owner/as-floor.sh codex -m gpt-6.1-sol -c model_reasoning_effort=high';
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      yaml: CODEX_TEAM_YAML.replace('    launch: codex -m gpt-6.1-sol', `    launch: ${launch}`),
      launch,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.runs.join('\n')).toContain(
      `AGENT_UNATTENDED=1 ${launch} resume ses_codex`,
    );
    expect(run.did.runs.join('\n')).not.toContain('--resume');
  });

  // Synthetic rows quoted in the corrected restart report: 134 spaces separate the hints.
  // Unicode/spaced controls retain their existing readings; no abbreviation is product chrome.
  test.each([' '.repeat(134), '…', '    '])('a resume warning footer keeps its endpoint conversation (%s)', async (gap) => {
    const THREAD = '019a0000-aaaa-7bbb-8ccc-ddddeeeeffff';
    const BINDING = 'prs_fedcba987654';
    const { fixture, run } = seeded({
      registry: THREAD, state: THREAD, declaredCli: 'codex', workerSession: THREAD, launched: true,
    });
    updateAgent(fixture.home, findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })!.id, { lab: 'openai' });
    const frame = `\n› Ask Codex to do anything\n\n  GPT-6.1-Sol high · main · Context 54% left · weekly 26% left\n  ← for agents · ? for shortcuts ${gap} ⚠ 1 warning · f2 to view\n`;
    run.sources.upLaunch.codexEndpoint = managedEndpoint(fixture, BINDING);
    run.sources.codexThreads = async () => ({ kind: 'read', ids: [THREAD] });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.upLaunch.paneText = (_session, pane) => pane === 'pane-old' ? CODEX_OLD_IDLE : frame;
    run.sources.screenText = (_session, pane) => pane === 'pane-old' ? CODEX_OLD_IDLE : frame;
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, run.sources);
    expect({ code, output: io.out, error: io.err }).toMatchObject({ code: 0 });
    expect(readScreen('codex', frame).kind).toBe('idle');
    expect(run.did.runs.join('\n')).toContain(`resume ${THREAD}`);
    const state = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(state?.stage).toBe('ready');
    expect(state?.agent_session).toBe(THREAD);
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).toBe(THREAD);
    expect(recordedSeatSession({ home: fixture.home, root: fixture.root, herdrSession: 'acme',
      seat: { name: 'worker', cli: 'codex' }, state }).kind).toBe('bound');
    const delivery = seatDeliveryClass({ home: fixture.home, root: fixture.root, dir: fixture.dir,
      session: 'acme', seat: 'worker', declared: { cli: 'codex', launch: 'codex -m gpt-6.1-sol' }, state });
    expect(delivery.class).toBe('between-turns');
    expect(delivery.evidence.conversation).toBe(true);
    expect(io.out + io.err).not.toContain('timeout');
  });

  test('a warning footer does not make a draft, working turn, choice or unknown tail idle', () => {
    const bottom = `  GPT-6.1-Sol high · main · Context 54% left · weekly 26% left\n  ← for agents · ? for shortcuts${' '.repeat(134)}⚠ 1 warning · f2 to view\n`;
    expect(readScreen('codex', `\n› keep this draft\n\n${bottom}`).kind).toBe('unsent');
    expect(readScreen('codex', `• Working (1s • esc to interrupt)\n\n› Ask Codex to do anything\n\n${bottom}`).kind).toBe('working');
    expect(readScreen('codex', `\n› Ask Codex to do anything\n\n${bottom}  1. Accept this change\n`).kind).toBe('unknown');
    expect(readScreen('codex', `› Ask Codex to do anything\n\n${bottom.replace('⚠', 'unknown ⚠')}`).kind).toBe('unknown');
    const question = readFileSync(new URL('./fixtures/codex/0.161.0/question.txt', import.meta.url), 'utf8');
    expect(readScreen('codex', question).kind).toBe('question');
  });

  test.each(['proven', 'unreadable birth', 'unproven anchor', 'foreign foreground', 'replaced shell'])('an unread resume keeps its endpoint binding and only proven process identity (%s)', async (evidence) => {
    const THREAD = '019a0000-aaaa-7bbb-8ccc-ddddeeeeffff';
    const { fixture, run, agentId } = seeded({
      registry: THREAD, state: THREAD, declaredCli: 'codex', workerSession: THREAD, launched: true,
    });
    updateAgent(fixture.home, agentId!, { lab: 'openai' });
    const BINDING = 'prs_fedcba987654';
    run.sources.upLaunch.codexEndpoint = managedEndpoint(fixture, BINDING);
    const asked: string[] = [];
    run.sources.codexThreads = async (endpoint) => { asked.push(endpoint); return { kind: 'read', ids: [THREAD] }; };
    let submitted = false;
    const paneRun = run.sources.upLaunch.paneRun;
    run.sources.upLaunch.paneRun = (session, pane, command) => {
      const sent = paneRun(session, pane, command);
      if (sent) submitted = true;
      return sent;
    };
    run.sources.upLaunch.processInfo = () => ({ shell: submitted && evidence === 'replaced shell' ? 102 : 101, foreground: [201] });
    run.sources.upLaunch.processStartOf = pid => evidence === 'unreadable birth' && pid === 201 ? null : pid === 101 ? 1000 : 2000;
    run.sources.upLaunch.readProcess = pid => pid === 201 && evidence !== 'unproven anchor' ? { name: 'codex', ppid: 101 } : null;
    const foreground = run.sources.upLaunch.foreground;
    run.sources.upLaunch.foreground = (session, pane) => submitted && evidence === 'foreign foreground' ? ['editor'] : foreground(session, pane);
    const agents = run.sources.upLaunch.agents;
    run.sources.agents = run.sources.upLaunch.agents = session => (agents(session) ?? []).map(agent =>
      agent.pane.startsWith('pane-new') ? { ...agent, agent: 'codex' } : agent);
    run.sources.upLaunch.paneText = (_session, pane) => pane === 'pane-old' ? CODEX_OLD_IDLE : 'synthetic unread startup frame';
    run.sources.screenText = (_session, pane) => pane === 'pane-old' ? CODEX_OLD_IDLE : 'synthetic unread startup frame';
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(io.out + io.err).toContain('timeout');
    const line = io.err.split('\n').find(row => row.includes('idle-wait diagnostic: '));
    expect(line).toBeDefined();
    const diagnostic = JSON.parse(line!.split('idle-wait diagnostic: ')[1]!);
    expect(diagnostic).toMatchObject({ cli: 'codex', lastDuringWait: 'unknown', reading: 'unknown',
      composer: 'unknown', reason: 'no status row with accepted trailing chrome', rows: ['synthetic unread startup frame'] });
    expect(run.did.runs.join('\n')).toContain(`resume ${THREAD}`);
    expect(asked).toEqual([ownedEndpointUrl(fixture, BINDING)]);
    const state = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(state?.stage).toBe('launched');
    if (evidence === 'proven') {
      expect(state?.launched).toEqual({ shell: 101, cli: [201], cli_start: [2000], cli_anchor: 201 });
      expect(state?.pane_shell_start).toBe(1000);
      // The next restart reads the recovered idle pane using those exact recorded births.
      run.sources.screenText = () => CODEX_NEW_IDLE;
      run.sources.upLaunch.paneText = () => CODEX_NEW_IDLE;
      run.sources.upLaunch.workspacePanes = () => ['pane-new'];
      run.sources.upLaunch.paneCwd = () => state?.start_cwd ?? fixture.root;
      const loaded = loadTeamFile(fixture.root, { home: fixture.home });
      if (!loaded.ok) throw new Error('synthetic team does not load');
      const target = loaded.team.seats.find(seat => seat.name === 'worker')!;
      const inspected = inspectSeat(fixture.root, 'acme', 'worker', target, state, run.sources.agents('acme') ?? [],
        false, false, run.sources, false, true, undefined, readState(fixture.dir).sessions.acme?.seats);
      expect(inspected).toMatchObject({ kind: 'ok' });
    } else expect(state?.launched).toBeUndefined();
    expect(state?.agent_session).toBe(THREAD);
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).toBe(THREAD);
    expect(recordedSeatSession({ home: fixture.home, root: fixture.root, herdrSession: 'acme',
      seat: { name: 'worker', cli: 'codex' }, state }).kind).toBe('bound');
  });

  test('a restarted Codex seat resumes its recorded thread on an endpoint carrying its permissions', async () => {
    const launch = 'zsh /home/owner/as-floor.sh codex -m gpt-6.1-sol';
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      yaml: CODEX_TEAM_YAML.replace('    launch: codex -m gpt-6.1-sol', `    launch: ${launch}`),
      launch,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    // The successor reports the thread its command actually selected. A fresh command
    // cannot pass by leaving the old id in the state or registry.
    const agents = run.sources.upLaunch.agents;
    run.sources.upLaunch.agents = (session) => (agents(session) ?? []).map((agent) => ({
      ...agent,
      ...(agent.pane.startsWith('pane-new') ? {
        agent: 'codex',
        session: /(?:^|\s)resume\s+(\S+)/.exec(run.did.runs.at(-1) ?? '')?.[1] ?? 'ses_fresh',
      } : {}),
    }));
    const endpointConfigs: (string[] | undefined)[] = [];
    run.sources.upLaunch.codexEndpoint = {
      managed: async (endpoint: { config?: string[] }) => {
        endpointConfigs.push(endpoint.config);
        return { kind: 'up', url: 'unix:///tmp/worker.sock', started: true };
      },
      stop: () => ({ stopped: true }),
    } as unknown as NonNullable<Launch['codexEndpoint']>;
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    const command = run.did.runs.join('\n');
    expect(command).toContain(`AGENT_UNATTENDED=1 ${launch} resume ses_codex`);
    expect(command.match(/(?:^|\s)resume(?=\s|$)/g)).toHaveLength(1);
    expect(command).not.toMatch(/(?:^|\s)(?:-a|-s)(?=\s|$)/);
    expect(command).toContain('--no-alt-screen');
    expect(command).toContain(' --remote unix:///tmp/worker.sock');
    const words = cliWordList('codex', command)!;
    expect(words[words.indexOf('--cd') + 1]).toBe(join(fixture.home, '.config', 'team', 'lobby'));
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.agent_session).toBe('ses_codex');
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).toBe('ses_codex');
    expect(io.err).not.toContain('starts a fresh Codex thread');
    // The endpoint carries what the attached line shed: its turns run under the endpoint's config.
    expect(endpointConfigs).toHaveLength(1);
    expect(endpointConfigs[0]).toEqual(expect.arrayContaining(['approval_policy="never"', 'sandbox_mode="danger-full-access"']));
    expect(endpointConfigs[0]!.some((word) => word.startsWith('mcp_servers.team_inbox.args='))).toBe(true);
  });

  test.each([
    { cli: 'codex', live: 'ses_other', why: 'its live agent session is not the recorded one' },
    { cli: 'claude-code', live: 'ses_codex', why: 'the record ran claude-code, the seat now declares codex' },
  ])('a managed Codex restart refuses an unbound conversation: $why', async ({ cli, live, why }) => {
    const { fixture, run } = seeded({
      registry: 'ses_codex', state: 'ses_codex', declaredCli: 'codex',
      workerSession: live, launched: true, cli,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    let endpointStarts = 0;
    run.sources.upLaunch.codexEndpoint = {
      managed: async () => {
        endpointStarts++;
        return { kind: 'up', url: 'unix:///tmp/worker.sock', started: true };
      },
      stop: () => ({ stopped: true }),
    } as unknown as NonNullable<Launch['codexEndpoint']>;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(io.err).toContain(`not resuming its recorded session (${why})`);
    expect(run.did.runs).toEqual([]);
    expect(run.did.closed).toEqual([]);
    expect(run.did.typed).toEqual([]);
    expect(endpointStarts).toBe(0);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.agent_session).toBe('ses_codex');
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).toBe('ses_codex');
  });

  test('a recorded launcher that selects another conversation is refused before the stop', async () => {
    // The registry binds ses_codex, and the recorded launcher itself names ses_other. Running
    // that line would resume a conversation nothing proved and destroy this one: the stop is
    // not made, and the fresh start stays the caller's explicit --abandon.
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      launch: 'codex -m gpt-6.1-sol resume ses_other',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(run.did.runs.join('\n')).not.toContain('resume ses_other');
    expect(io.err).toContain('worker: its recorded launcher does not select the recorded conversation; left as it is (its launch line names a conversation of its own: clear that selection from its launch line for a fresh start)');
  });

  test('a recorded launcher that resumes --last is refused before the stop', async () => {
    // A selection that names no id cannot be told from the bound one. It is not run.
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      launch: 'codex -m gpt-6.1-sol resume --last',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.runs.join('\n')).not.toContain('--last');
    expect(io.err).toContain('worker: its recorded launcher does not select the recorded conversation; left as it is (its launch line names a conversation of its own: clear that selection from its launch line for a fresh start)');
  });

  test('a CLI with no resume form is refused before the stop, its conversation unresumable', async () => {
    // Cursor has no measured resume form: a recorded conversation has no launch line to carry it.
    // Stopping the seat would destroy it, so the stop is not made and --abandon is named.
    const { fixture, run } = seeded({
      registry: 'ses_keep',
      state: 'ses_keep',
      cli: 'cursor',
      model: 'Grok',
      version: '4.7',
      yaml: CURSOR_TEAM_YAML,
      launch: 'cursor-agent --model cursor-model',
      launched: true,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(run.did.runs).toEqual([]);
    expect(io.err).toContain('worker: its recorded conversation cannot be resumed (its launch line has no measured resume form); left as it is (team restart worker --abandon for a fresh start)');
  });

  test('a CLI with no resume form starts fresh once the caller abandons the conversation', async () => {
    const { fixture, run } = seeded({
      registry: 'ses_keep',
      state: 'ses_keep',
      cli: 'cursor',
      model: 'Grok',
      version: '4.7',
      yaml: CURSOR_TEAM_YAML,
      launch: 'cursor-agent --model cursor-model',
      foregroundArgv0: 'cursor-agent',
      newPaneScreen: CURSOR_IDLE,
      launched: true,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--abandon'], io, run.sources), io.err).toBe(0);
    // The stop is made and the record's own line runs, with no resume word on it.
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.runs.join('\n')).toContain('cursor-agent --model cursor-model');
    expect(run.did.runs.join('\n')).not.toContain('--resume');
    expect(io.err).toContain('worker: not resuming its recorded session (its launch line has no measured resume form)');
  });

  test('a launch line that names its own conversation is said as a resume, never as a fresh start', async () => {
    // Seen live: the record carried no conversation, the line ran `codex … resume <id>`, and the
    // context line said "without passing the old transcript". The line says what it runs.
    const { fixture, run } = seeded({
      declaredCli: 'codex',
      launched: true,
      yaml: CODEX_TEAM_YAML.replace('launch: codex -m gpt-6.1-sol', 'launch: codex -m gpt-6.1-sol resume ses_pinned'),
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 100, foreground: [200] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    expect(run.did.runs.join('\n')).toContain('resume ses_pinned');
    expect(io.out).toContain('and resumes conversation ses_pinned, named in its launch line');
    expect(io.out).not.toContain('without passing the old transcript');
  });

  test('a recorded launcher that already names the bound id resumes it unchanged', async () => {
    // No second resume word: the line's own selection is the one the record binds.
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      launch: 'codex -m gpt-6.1-sol resume ses_codex',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    const runs = run.did.runs.join('\n');
    expect(runs).toContain('codex -m gpt-6.1-sol resume ses_codex');
    expect(runs.split('resume ses_codex').length - 1).toBe(1);
    expect(io.err).toBe('');
  });

  test('--abandon refuses a launch line that itself names another conversation, before the stop', async () => {
    // The recorded launcher pins a conversation of its own. `--abandon` is the caller's fresh
    // start, and a fresh start cannot run that line: the stop is not made and nothing is typed.
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      launch: 'codex -m gpt-6.1-sol resume ses_other',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart(['worker', '--abandon'], io, run.sources);
    // The argv assertion leads: a red run quotes the line the flag would have run.
    expect(run.did.runs).toEqual([]);
    expect(code).toBe(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(run.did.typed).toEqual([]);
    expect(io.err).toContain("worker: the agent record's recorded launch pins a conversation, so --abandon cannot start a fresh one; left as it is (try team restart worker --abandon --fresh; if the resume selection cannot be stripped, correct the agent record's recorded launch)");
  });

  test('--abandon refuses a launch line that itself names the recorded conversation, before the stop', async () => {
    // Fresh means fresh: a line the caller's flag cannot make conversation-free is not run, even
    // when the id it names is the recorded one.
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      launch: 'codex -m gpt-6.1-sol resume ses_codex',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart(['worker', '--abandon'], io, run.sources);
    expect(run.did.runs).toEqual([]);
    expect(code).toBe(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(io.err).toContain("worker: the agent record's recorded launch pins a conversation, so --abandon cannot start a fresh one; left as it is (try team restart worker --abandon --fresh; if the resume selection cannot be stripped, correct the agent record's recorded launch)");
  });

  test('--abandon on a plain launch line starts the seat fresh: no recorded id is added', async () => {
    // The id the records bind is not put on a line the caller abandons. The recorded launcher
    // runs as it is, which starts a fresh conversation.
    const { fixture, run } = seeded({ registry: 'ses_codex', declaredCli: 'codex', workerSession: 'ses_codex', launched: true });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--abandon'], io, run.sources), io.err).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.runs.join('\n')).not.toMatch(/(?:^|\s)resume(?=\s|$)/);
    expect(run.did.runs.join('\n')).toContain('codex -m gpt-6.1-sol');
    // The caller's own flag is the reason: the context line does not present it as none recorded.
    expect(io.out).toContain(
      'worker: context: relaunch runs "codex -m gpt-6.1-sol" in its own pane once the CLI exits (a new workspace if the pane does not return to its shell) without passing the old transcript; abandoned by the caller\n',
    );
  });

  test('--fresh launches a new conversation and records the id the new pane reports', async () => {
    // The recorded conversation is not put on the line: the successor reports the conversation
    // its command actually started, and both records take that id.
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      state: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const agents = run.sources.upLaunch.agents;
    run.sources.upLaunch.agents = (session) => (agents(session) ?? []).map((agent) => ({
      ...agent,
      ...(agent.pane.startsWith('pane-new') ? { agent: 'codex', session: 'ses_fresh' } : {}),
    }));
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--fresh'], io, run.sources)).toBe(0);
    const command = run.did.runs.join('\n');
    expect(command).toContain('codex -m gpt-6.1-sol');
    expect(command).not.toMatch(/(?:^|\s)resume(?=\s|$)/);
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.agent_session).toBe('ses_fresh');
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).toBe('ses_fresh');
    // The caller chose the new conversation: the context line says so, and no refusal was said.
    expect(io.out).toContain('started fresh by the caller');
    expect(io.err).toBe('');
  });

  test('--fresh strips a codex launch line that names another conversation, and starts fresh', async () => {
    const { fixture, run, agentId } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      launch: 'codex -m gpt-6.1-sol resume ses_other',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.screenText = (_session, pane) =>
      pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE;
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--fresh'], io, run.sources), io.err + io.out).toBe(0);
    const record = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' });
    expect(record?.launch ?? '').not.toMatch(/(^|\s)(--resume|-r|resume)(=|\s|$)/);
    expect(readFileSync(join(agentsDir(fixture.home), `${agentId}.yaml`), 'utf8')).toContain('agent_session: null');
    expect(run.did.runs).toHaveLength(1);
    expect(run.did.runs[0] ?? '').not.toMatch(/(^|\s)(--resume|-r|resume)(=|\s|$)/);
  });

  test('--fresh refuses a bare codex resume line it cannot prove, and changes nothing', async () => {
    const { fixture, run, agentId } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      launch: 'codex resume',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const path = join(agentsDir(fixture.home), `${agentId}.yaml`);
    const before = readFileSync(path, 'utf8');
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart(['worker', '--fresh'], io, run.sources);
    expect(code, io.err + io.out).toBe(1);
    expect(io.err).toContain("worker: the agent record's recorded launch pins a conversation, so --fresh cannot start a new one; left as it is (try team restart worker --abandon --fresh; if the resume selection cannot be stripped, correct the agent record's recorded launch)");
    expect(run.did.runs).toEqual([]);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(run.did.typed).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  test('without --fresh a codex launch line that names another conversation is still refused', async () => {
    const { fixture, run } = seeded({
      registry: 'ses_codex',
      declaredCli: 'codex',
      workerSession: 'ses_codex',
      launched: true,
      launch: 'codex -m gpt-6.1-sol resume ses_other',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const before = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' });
    const io = testIo(fixture.root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, run.sources);
    expect(code, io.err + io.out).toBe(1);
    expect(io.err).toContain('worker: its recorded launcher does not select the recorded conversation; left as it is (its launch line names a conversation of its own: clear that selection from its launch line for a fresh start)');
    expect(run.did.runs).toEqual([]);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(run.did.typed).toEqual([]);
    const after = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' });
    expect(after?.launch).toBe(before?.launch);
    expect(after?.reach.agent_session).toBe('ses_codex');
  });

  test('--fresh starts fresh when the launch line itself sets a new session id', async () => {
    // A resume form exists, but the recorded line already names a new conversation of its own, so
    // a plain restart refuses to guess. The caller's --fresh runs the declared line as the profile
    // wrote it, and the conversation the launch mints is the one the seat records.
    const { fixture, run } = seeded({
      registry: 'ses_keep',
      state: 'ses_keep',
      launch: 'claude --model claude-opus-5-5 --session-id ses_new',
    });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--fresh'], io, run.sources), io.err).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.runs.join('\n')).toContain('claude --model claude-opus-5-5');
    expect(run.did.runs.join('\n')).not.toContain('--resume ses_keep');
    expect(io.err).toContain('worker: not resuming its recorded session (its launch line already sets a new session id)');
    const recorded = readState(fixture.dir).sessions.acme?.seats.worker?.agent_session;
    expect(recorded).toBeDefined();
    expect(recorded).not.toBe('ses_keep');
  });

  test('--fresh on a working seat is refused like any restart: no pane is taken', async () => {
    // --fresh decides the conversation, never the pane: a seat mid-turn is left alone, exactly as
    // a plain restart leaves it, and a lead gets the plain refusal.
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        id: 'seat_0123456789ab',
        agent_session: 'ses_keep',
      };
    });
    const run = makeHarness(fixture, { workerScreen: 'working', workerStatus: 'working' });
    const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });

    expect(await runRestart(['worker', '--fresh'], io, run.sources)).toBe(1);
    expect(io.err).toContain('worker is working; left as it is');
    expect(run.did.typed).toEqual([]);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
  });

  test('a team lead runs --fresh on a declared seat', async () => {
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep' });
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    });
    const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });

    expect(await runRestart(['worker', '--fresh'], io, run.sources)).toBe(0);
    expect(run.did.runs.join('\n')).toContain('claude --model claude-opus-5-5');
    expect(run.did.runs.join('\n')).not.toContain('--resume ses_keep');
    expect(io.out).toContain('started fresh by the caller');
  });

  test('a restored Codex seat running another conversation is still left as it is', async () => {
    const { fixture, run } = seeded({ registry: 'ses_codex', declaredCli: 'codex', workerSession: 'ses_other', launched: true });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(io.err).toContain('has a process in its old pane that is not the signed seat; left as it is');
  });

  test('--abandon replaces a doubt pane herdr names on the recorded pane, without typing', async () => {
    // The live reviewer shape: herdr names the seat on its recorded pane, the pids are not the
    // launched ones, and no recorded session can prove what came back. The caller's own
    // `--abandon` takes the pane: it is closed without a key, and the launcher starts a fresh one.
    const { fixture, run } = seeded({ registry: 'ses_codex', declaredCli: 'codex', workerSession: 'ses_other', launched: true });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.screenText = (_session, pane) => (pane === 'pane-old' ? CODEX_OLD_IDLE : CODEX_NEW_IDLE);
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--abandon'], io, run.sources), io.err).toBe(0);
    expect(run.did.typed).toEqual([]);
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.runs.join('\n')).toContain('codex -m gpt-6.1-sol');
    // The live pane runs another conversation, so that id is not resumed; the run says so and
    // the flag's fresh start goes ahead.
    expect(run.did.runs.join('\n')).not.toContain('resume ses_');
    expect(io.err).toContain('worker: not resuming its recorded session (its live agent session is not the recorded one)');
  });

  test('--abandon still leaves a doubt pane herdr does not name as this seat', async () => {
    // The process on the recorded pane is not tied to the seat by herdr, so even the explicit
    // flag has nothing to take: closing it could end a stranger's turn.
    const { fixture, run } = seeded({ registry: 'ses_codex', declaredCli: 'codex', workerSession: 'ses_other', launched: true });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    run.sources.agents = () => [{
      name: 'worker', agent: 'codex', pane: 'pane-else', workspace: 'ws-else', status: 'idle', cwd: fixture.root, session: 'ses_other',
    }];
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--abandon'], io, run.sources)).toBe(1);
    expect(run.did.closed).toEqual([]);
    expect(run.did.created).toBe(0);
    expect(io.err).toContain('has a process in its old pane that is not the signed seat; left as it is');
  });

  test('the plain refusal names --abandon when herdr names the seat on the recorded pane', async () => {
    const { fixture, run } = seeded({ registry: 'ses_codex', declaredCli: 'codex', workerSession: 'ses_other', launched: true });
    run.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--json'], io, run.sources)).toBe(1);
    const doc = JSON.parse(io.out) as { error: { id: string; repair: string | null } };
    expect(doc.error.id).toBe('restart.replaced');
    expect(doc.error.repair).toBe('team restart worker --abandon');
  });

  test('a state naming another session is never resumed, and the run says why', async () => {
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_other' });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.runs.join('\n')).not.toContain('--resume');
    expect(io.err).toContain('team restart: worker: not resuming its recorded session (the seat state and the agent record name different sessions)');
    const log = readFileSync(join(fixture.dir, 'team.log'), 'utf8');
    expect(log).toContain('worker: not resuming its recorded session (the seat state and the agent record name different sessions)');
  });

  test('a record written by another CLI is not resumed', async () => {
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep', cli: 'codex' });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(run.did.runs.join('\n')).not.toContain('--resume');
    expect(io.err).toContain('worker: not resuming its recorded session (the record ran codex, the seat now declares claude-code)');
  });

  // Before the cross-lab review of 2026-11-29 the seat was closed and started fresh: the pane was
  // not the recorded seat's conversation, and it was stopped as if it were.
  test('a live pane running another conversation is left as it is, whatever process is in front; --abandon takes it', async () => {
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep', launched: true });
    run.sources.upLaunch.processInfo = () => ({ shell: 100, foreground: [200] });
    const listed = run.sources.agents;
    run.sources.agents = (session) => (listed(session) ?? []).map((agent) => (
      agent.name === 'worker' && agent.pane === 'pane-old' ? { ...agent, session: 'ses_live' } : agent
    ));
    for (const argv of [['worker'], ['worker', '--fresh']]) {
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(argv, io, run.sources)).toBe(1);
      expect(io.err).toContain('worker: its pane runs conversation ses_live, and its record names ses_keep; left as it is (resume conversation ses_keep in the seat\'s own CLI, then run this again; team restart worker --abandon closes it instead)');
      expect(run.did.closed).toEqual([]);
      expect(run.did.signals).toEqual([]);
    }
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--abandon'], io, run.sources), io.err).toBe(0);
    expect(run.did.closed).toContain('ws-old');
    expect(run.did.runs.join('\n')).not.toContain('--resume');
    expect(run.did.runs.join('\n')).not.toContain('ses_live');
    expect(run.did.runs.join('\n')).not.toContain('ses_keep');
  });

  for (const [name, launch, declared, ends] of [
    ['TeamCLI\'s own selection on the recorded line', 'claude --model claude-opus-5-5 --resume ses_keep', undefined, true],
    ['an older selection on the recorded line', 'claude --model claude-opus-5-5 --resume ses_older', undefined, true],
    ['a person\'s own selection in the declared line', 'claude --model claude-opus-5-5 --resume ses_pinned', 'claude --model claude-opus-5-5 --resume ses_pinned', false],
  ] as const) {
    test(`a cleared seat with ${name}: rebind names it and records the new conversation, and ${ends ? 'the restart after it resumes that one' : 'says what the restart needs'}`, async () => {
      const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep', launched: true, launch, ...(declared === undefined ? {} : { yaml: TEAM_YAML.replace(/(name: worker[\s\S]*?launch: ).*/, `$1${declared}`) }) });
      registerDefaultChannel(fixture);
      updateState(fixture.dir, (state) => { Object.assign(state.sessions.acme!.seats.worker!, { launched: { shell: 100, cli: [200], cli_start: [1] }, pane_shell: 100, pane_shell_start: 1, launch_line: launch }); });
      run.sources.sockets = join(fixture.base, 'no-socks');
      let exited = false;
      const stopIo = run.sources.launch!.stopIo!;
      run.sources.launch!.stopIo = (session, pane, seat) => {
        const io = stopIo(session, pane, seat);
        return { ...io, signal: (pid, sent) => { exited = true; return io.signal(pid, sent); } };
      };
      run.sources.upLaunch.processInfo = (_session, pane) => (pane === 'pane-old' ? { shell: 100, foreground: [exited ? 100 : 200] } : { shell: 700, foreground: [701] });
      run.sources.upLaunch.processStartOf = () => 1;
      run.sources.upLaunch.readProcess = (pid) => (pid === 200 ? { ppid: 100, name: 'claude' } : { ppid: 1, name: 'zsh' });
      const given: { name: string | null } = { name: null };
      const rename = run.sources.upLaunch.renameAgent;
      run.sources.upLaunch.renameAgent = (session, pane, to) => { if (pane === 'pane-old') { given.name = to; return true; } return rename(session, pane, to); };
      for (const host of [run.sources, run.sources.upLaunch]) {
        const listed = host.agents.bind(host);
        host.agents = (session: string) => (listed(session) ?? []).map((one) => (one.pane === 'pane-old' ? { ...one, name: given.name, session: 'ses_live' } : one));
      }
      const refused = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], refused, run.sources)).toBe(1);
      expect(run.did.created).toBe(0);
      const up = testIo(fixture.root, { kind: 'owner' });
      expect(await runUp(['--rebind', 'worker'], up, { ...run.sources, launch: run.sources.upLaunch } as never), up.err).toBe(0);
      expect(up.out).toContain('rebound to the live conversation');
      expect(given.name).toBe('worker');
      const record = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })!;
      expect(record.reach.agent_session).toBe('ses_live');
      expect(readState(fixture.dir).sessions.acme?.seats.worker?.agent_session).toBe('ses_live');
      const io = testIo(fixture.root, { kind: 'owner' });
      if (ends) {
        expect(record.launch).not.toContain('--resume');
        expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
        expect(run.did.runs.join('\n')).toContain('--resume ses_live');
        expect(run.did.signals).toEqual(['200:SIGTERM']);
      } else {
        expect(up.out).toContain('its declared launch line names a conversation of its own');
        expect(record.launch).toBe(launch);
        expect(await runRestart(['worker'], io, run.sources)).toBe(1);
        expect(run.did.signals).toEqual([]);
      }
    });
  }

  test('an in-place conversation change names the rebind exactly when its proof holds, and the restart after it resumes the live one', async () => {
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep', launched: true });
    registerDefaultChannel(fixture);
    const sockets = join(fixture.base, 'socks');
    mkdirSync(sockets);
    run.sources.sockets = sockets;
    run.sources.upLaunch.processInfo = () => ({ shell: 100, foreground: [200] });
    for (const host of [run.sources, run.sources.upLaunch]) {
      const listed = host.agents.bind(host);
      host.agents = (session: string) => (listed(session) ?? []).map((agent) => (agent.pane === 'pane-old' ? { ...agent, session: 'ses_live' } : agent));
    }
    const refusal = async (): Promise<string> => {
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, run.sources)).toBe(1);
      expect(run.did.signals).toEqual([]);
      expect(run.did.closed).toEqual([]);
      return io.err;
    };
    const rebind = 'left as it is (team up --rebind worker records the conversation it runs now, then run this again)';
    // No socket: the rebind is not proven, and is not named.
    expect(await refusal()).not.toContain('--rebind');
    writeFileSync(join(sockets, '200.sock'), '');
    expect(await refusal()).toContain(rebind);
    // A pid that is not the launch's in front, and a conversation another pane reports too.
    run.sources.upLaunch.processInfo = () => ({ shell: 100, foreground: [200, 201] });
    writeFileSync(join(sockets, '200.sock'), '');
    const upAgents = run.sources.upLaunch.agents.bind(run.sources.upLaunch);
    run.sources.upLaunch.agents = (session) => (upAgents(session) ?? []).map((agent) => (agent.name === 'ops' ? { ...agent, session: 'ses_live' } : agent));
    expect(await refusal()).not.toContain('--rebind');
    run.sources.upLaunch.agents = upAgents;
    run.sources.upLaunch.processInfo = () => ({ shell: 100, foreground: [200] });
    const up = testIo(fixture.root, { kind: 'owner' });
    expect(await runUp(['--rebind', 'worker'], up, { ...run.sources, launch: run.sources.upLaunch } as never), up.err).toBe(0);
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
    expect(run.did.runs.join('\n')).toContain('--resume ses_live');
  });

  test('a record that changes between the caller\'s read and the run lock is not resumed', async () => {
    const { fixture, run, agentId } = seeded({ registry: 'ses_keep', state: 'ses_keep' });
    // A concurrent writer lands a new conversation after the caller's own read: the state and the
    // registry now agree on another id. The run lock serializes the restart, and the binding is
    // read again under it, so what launches is the fresh conversation the records now name — never
    // the id the caller saw a moment before. The writer lands on the run's second listing, after
    // the caller's read and before the run lock's own.
    const listed = run.sources.agents;
    let calls = 0;
    let moved = false;
    run.sources.agents = (session) => {
      calls += 1;
      if (calls === 2) {
        moved = true;
        updateState(fixture.dir, (state) => {
          const seat = state.sessions.acme?.seats.worker;
          if (seat) seat.agent_session = 'ses_new';
        });
        recordAgentSession(fixture.home, agentId!, 'ses_new');
      }
      return listed(session);
    };
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, run.sources)).toBe(0);
    expect(moved).toBe(true);
    expect(run.did.runs.join('\n')).not.toContain('--resume');
    expect(io.err).toContain('worker: not resuming its recorded session (the seat record changed before the launch)');
    // The carried resume was dropped under the run lock: the context line says so, with the why.
    expect(io.out).toContain(
      'worker: context: relaunch runs "claude --model claude-opus-5-5" in its own pane once the CLI exits (a new workspace if the pane does not return to its shell) without passing the old transcript; its recorded conversation was dropped before the launch (the seat record changed before the launch)\n',
    );
  });

  test('a dry run prints the resume the launch would use, and writes no log line', async () => {
    const { fixture, run } = seeded({ registry: 'ses_keep', state: 'ses_keep' });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker', '--dry-run'], io, run.sources)).toBe(0);
    expect(io.out).toContain('--resume ses_keep');
    expect(io.out).toContain('dry run: nothing was run');
    const logged = existsSync(join(fixture.dir, 'team.log')) ? readFileSync(join(fixture.dir, 'team.log'), 'utf8') : '';
    expect(logged).not.toContain('resuming session');
    expect(run.did.created).toBe(0);
  });
});

describe('team restart machine atomicity', () => {
  test('a machine refusal under the run lock leaves the running seat and its pane untouched', async () => {
    const fixture = makeFixture(MACHINE_YAML);
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    // The live shape: the preflight reading passes, and by the time the run holds the lock
    // the OS reports critical memory pressure. The refusal must land before the stop, so the
    // seat keeps its pane and nothing is typed, closed or created.
    const readings = [ROOMY, TIGHT];
    let calls = 0;
    const { sources, did } = makeHarness(fixture, {
      machine: () => readings[Math.min(calls++, readings.length - 1)]!,
    });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(io.err).toBe('team restart: memory pressure is critical\n');
    expect(calls).toBe(2);
    expect(did.typed).toEqual([]);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
    expect(did.runs).toEqual([]);
    const after = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(after?.stage).toBe('ready');
    expect(after?.pane).toBe('pane-old');
  });

  test('a reading that goes bad after the stop is never taken, so the stopped seat is not stranded', async () => {
    const fixture = makeFixture(MACHINE_YAML);
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    // The reading is honest up to the stop and bad after it: the old workspace is closed and the
    // OS now reports critical memory pressure. The launch takes no reading after the stop, so the
    // decision made before it stands and the seat comes back up.
    const reads: number[] = [];
    const { sources, did } = makeHarness(fixture, {
      machine: () => {
        reads.push(did.closed.length);
        return did.closed.length === 0 ? ROOMY : TIGHT;
      },
    });
    const io = testIo(fixture.root, { kind: 'owner' });

    expect(await runRestart(['worker'], io, sources), io.err).toBe(0);
    // Both readings were taken while the old workspace was still open; none after the close.
    expect(reads).toEqual([0, 0]);
    expect(did.closed).toEqual(['ws-old']);
    expect(did.created).toBe(1);
    expect(did.runs.join('\n')).toContain('claude --model claude-opus-5-5');
    const after = readState(fixture.dir).sessions.acme?.seats.worker;
    expect(after?.stage).toBe('ready');
    expect(after?.pane).toBe('pane-new');
  });
});

// Independent checks of the --fresh flag, written for the independent test lane against the
// flag's own claims rather than the author's scenes: the dry A/B in one world (a plain restart
// still resumes; --fresh does not put the recorded id on the line), a real --fresh leaving the
// old conversation's transcript bytes on disk while both records take the session the new pane
// reports, and a signed-off seat revived by --fresh the way any restart revives it.
describe('independent checks: restart --fresh', () => {
  test('a dry plan in one world: plain restart resumes the recorded id, --fresh does not', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        id: 'seat_0123456789ab',
        agent_session: 'ses_keep',
      };
    });
    registerAgent(fixture.home, {
      name: 'worker',
      signing: { model: 'Claude Opus', version: '5.5', role: 'implementer' },
      lab: 'anthropic',
      cli: 'claude-code',
      launcher: null,
      launch: 'claude --model claude-opus-5-5',
      reach: {
        team: teamIdOf(fixture.root),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-old',
        address: null,
        agent_session: 'ses_keep',
      },
      seat_handle: 'seat_0123456789ab',
      mcp: [],
      skills: [],
      lifecycle: 'running',
      by: 'team up',
    });
    const { sources, did } = makeHarness(fixture, { workerSession: 'ses_keep' });

    const plain = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--dry-run'], plain, sources)).toBe(0);
    expect(plain.err).toBe('');
    expect(plain.out).toContain('--resume ses_keep');

    const fresh = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--fresh', '--dry-run'], fresh, sources)).toBe(0);
    expect(fresh.err).toBe('');
    // The fresh dry plan is the same plan without the recorded id: no resume anywhere, and the
    // dry answer still decides nothing. (The fresh note itself is a real-run context line —
    // the real-run test below asserts it there.)
    expect(fresh.out).not.toMatch(/resume/);
    expect(fresh.out).toContain('claude --model claude-opus-5-5');
    expect(fresh.out).toContain('dry run: nothing was run');

    expect(did.typed).toEqual([]);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
  });

  test('--fresh leaves the old conversation file on disk and both records take the new pane session', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        id: 'seat_0123456789ab',
        agent_session: 'ses_keep',
      };
    });
    registerAgent(fixture.home, {
      name: 'worker',
      signing: { model: 'Claude Opus', version: '5.5', role: 'implementer' },
      lab: 'anthropic',
      cli: 'claude-code',
      launcher: null,
      launch: 'claude --model claude-opus-5-5',
      reach: {
        team: teamIdOf(fixture.root),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-old',
        address: null,
        agent_session: 'ses_keep',
      },
      seat_handle: 'seat_0123456789ab',
      mcp: [],
      skills: [],
      lifecycle: 'running',
      by: 'team up',
    });
    registerDefaultChannel(fixture);
    // The old conversation's own file, where a CLI keeps it: the run may start a new
    // conversation, and nothing it does may touch this file's bytes.
    const sessionsDir = join(fixture.home, '.claude', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const transcript = join(sessionsDir, 'ses_keep.jsonl');
    const bytes = 'line one of the old conversation\nline two\n';
    writeFileSync(transcript, bytes);
    const { sources, did } = makeHarness(fixture, { workerSession: 'ses_keep' });
    sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const agents = sources.upLaunch.agents;
    sources.upLaunch.agents = (session) => (agents(session) ?? []).map((agent) => (
      agent.pane.startsWith('pane-new') ? { ...agent, agent: 'claude-code', session: 'ses_minted' } : agent
    ));

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--fresh'], io, sources)).toBe(0);
    expect(io.err).toBe('');
    expect(readFileSync(transcript, 'utf8')).toBe(bytes);
    expect(did.runs.join('\n')).toContain('claude --model claude-opus-5-5');
    expect(did.runs.join('\n')).toContain(CHANNEL_FLAG);
    expect(did.runs.join('\n')).not.toMatch(/(?:^|\s)resume(?=\s|$)/);
    // The new conversation's id is whatever the new pane reported — not the recorded one — and
    // both records carry the SAME new id.
    const minted = readState(fixture.dir).sessions.acme?.seats.worker?.agent_session;
    expect(minted).toBeDefined();
    expect(minted).not.toBe('ses_keep');
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).toBe(minted);
    expect(io.out).toContain('started fresh by the caller');
  });

  test('--fresh as the placed lead clears a pinned resume from the agent record and starts without it', async () => {
    const fixture = makeFixture();
    const pin = 'ses_pin';
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      session.seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        id: 'seat_0123456789ab',
        agent_session: pin,
      };
    });
    const recorded = registerAgent(fixture.home, {
      name: 'worker',
      signing: { model: 'Claude Opus', version: '5.5', role: 'implementer' },
      lab: 'anthropic',
      cli: 'claude-code',
      launcher: null,
      launch: `claude --model claude-opus-5-5 -r ${pin}`,
      reach: {
        team: teamIdOf(fixture.root),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-old',
        address: null,
        agent_session: pin,
      },
      seat_handle: 'seat_0123456789ab',
      mcp: [],
      skills: [],
      lifecycle: 'running',
      settings: { voice: { tone: 'quiet' } },
      by: 'team up',
    });
    const agentPath = join(agentsDir(fixture.home), `${recorded.id}.yaml`);
    const before = readFileSync(agentPath, 'utf8');
    const signingOf = (text: string) => text.slice(text.indexOf('signing:\n'), text.indexOf('lab:'));
    const settingsOf = (text: string) => text.slice(text.indexOf('settings:\n'));
    // A refused restart changes no record: a seat mid-turn, one running another conversation, and
    // a text typed between the decision and the stop.
    for (const refuse of [
      { workerSession: pin, workerStatus: 'working', workerScreen: 'working' as const },
      { workerSession: 'ses_other' },
      { workerSession: pin, late: true },
    ]) {
      const left = makeHarness(fixture, refuse);
      left.sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
      if ('late' in refuse) {
        let reads = 0;
        left.sources.machine = () => {
          reads += 1;
          if (reads === 2) left.sources.screenText = () => claudeBox('my words');
          return ROOMY;
        };
      }
      const refused = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
      expect(await runRestart(['worker', '--fresh'], refused, left.sources)).toBe(1);
      expect(left.did.signals).toEqual([]);
      expect(readFileSync(agentPath, 'utf8')).toBe(before);
    }
    const { sources, did } = makeHarness(fixture, { workerSession: pin });
    sources.upLaunch.processInfo = () => ({ shell: 101, foreground: [201] });
    const agents = sources.upLaunch.agents;
    sources.upLaunch.agents = (session) => (agents(session) ?? []).map((agent) => (
      agent.pane.startsWith('pane-new') ? { ...agent, agent: 'claude-code', session: 'ses_minted' } : agent
    ));
    const io = testIo(fixture.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' });
    expect(await runRestart(['worker', '--fresh'], io, sources)).toBe(0);
    const ran = did.runs.join('\n');
    expect(ran).toContain('claude --model claude-opus-5-5');
    expect(ran).not.toContain(pin);
    expect(ran).not.toMatch(/(?:^|\s)-r(?:\s|$)/);
    const after = readFileSync(agentPath, 'utf8');
    expect(after).not.toContain(pin);
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.reach.agent_session).not.toBe(pin);
    expect(readFileSync(join(fixture.dir, LOG_FILE), 'utf8')).toContain('[lead]');
    expect(signingOf(after)).toBe(signingOf(before));
    expect(settingsOf(after)).toBe(settingsOf(before));
  });

  test('--fresh revives a signed-off seat the way a plain restart does', async () => {
    const fixture = makeFixture();
    intoRegistry(fixture.root, fixture.home);
    const stored = storedTeam(fixture.root, fixture.home);
    if (stored === null) throw new Error('the fixture team is not in the registry');
    await underRegistry(async () => {
      expect(writeTeamText(fixture.file, markStopped(readTeamText(fixture.file, { home: fixture.home }), 'worker'), { home: fixture.home, command: 'remove' }))
        .toEqual({ ok: true, target: 'registry' });
      const { sources, did } = makeHarness(fixture);
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker', '--fresh'], io, sources), io.err).toBe(0);
      expect(io.out).toContain('team restart: restarted worker; pane pane-old -> pane-new\n');
      expect(seatIsStopped(storedTeam(fixture.root, fixture.home)?.text ?? '', 'worker')).toBe(false);
      expect(did.closed).toEqual(['ws-old']);
      expect(did.created).toBe(1);
      expect(did.runs.join('\n')).not.toMatch(/resume/);
    });
  });
});

describe('independent checks: a restart stops its seat without typing', () => {
  // From 2026-11-22 the stop typed the CLI's exit text, and under Codex's slash popup the Enter
  // never sent it: the seat was left "not back at its shell" with `/exit` in its box. The stop now
  // signals the verified CLI process; nothing goes into the pane.
  const readyWorker = (fixture: Fixture, launched?: { shell: number; cli: number[] }): void => {
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        id: 'seat_0123456789ab',
        ...(launched === undefined ? {} : { launched }),
      };
    });
  };
  /** The harness's stop io with some signals the scripted CLI survives, or a pane whose shell is
   *  not the one the record names. */
  const scripted = (sources: RestartSources, did: { signals: string[] }, options: { ignores?: string[]; shell?: number }): void => {
    const stopIo = sources.launch!.stopIo!;
    sources.launch!.stopIo = (session, pane, seat) => {
      const io = stopIo(session, pane, seat);
      return {
        ...io,
        ...(options.shell === undefined ? {} : {
          processes: () => {
            const read = io.processes();
            return read === null ? null : { shell: options.shell!, foreground: read.foreground.map((pid) => (pid === read.shell ? options.shell! : pid)) };
          },
        }),
        signal: (pid, signal) => {
          if (!(options.ignores ?? []).includes(signal)) return io.signal(pid, signal);
          did.signals.push(`${pid}:${signal}`);
          return true;
        },
      };
    };
  };

  /** The stop proves the exit on its own reading; every later one, at the close, reads `at`. */
  const after = (sources: RestartSources, at: Partial<StopIo>): void => {
    const stopIo = sources.launch!.stopIo!;
    let exited = false;
    sources.launch!.stopIo = (session, pane, seat) => {
      const io = stopIo(session, pane, seat);
      if (exited) return { ...io, ...at };
      return { ...io, signal: (pid, signal) => { exited = true; return io.signal(pid, signal); } };
    };
  };

  test('a pane whose Enter is refused or swallowed (Codex\'s slash popup) still ends at its shell: no text, no Enter, no key', async () => {
    for (const mode of ['refused', 'swallowed'] as const) {
      const fixture = makeFixture();
      readyWorker(fixture);
      const { sources, did } = makeHarness(fixture);
      const keysSent: string[] = [];
      let enterCalls = 0;
      sources.launch!.pressEnter = () => {
        enterCalls += 1;
        return mode === 'swallowed';
      };
      sources.launch!.sendKey = (_session, _pane, key) => {
        keysSent.push(key);
        return true;
      };
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources), `${mode}: ${io.err}`).toBe(0);
      expect(did.typed, mode).toEqual([]);
      expect(enterCalls, mode).toBe(0);
      expect(keysSent, mode).toEqual([]);
      expect(did.signals, mode).toEqual(['11:SIGTERM']);
      expect(io.out, mode).toContain('team restart: restarted worker');
    }
  });

  test('a CLI that survives SIGTERM gets one SIGKILL, to the same verified pid', async () => {
    const fixture = makeFixture();
    readyWorker(fixture, { shell: 300, cli: [301] });
    const { sources, did } = makeHarness(fixture);
    scripted(sources, did, { ignores: ['SIGTERM'] });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources), io.err).toBe(0);
    expect(did.typed).toEqual([]);
    expect(did.signals).toEqual(['301:SIGTERM', '301:SIGKILL']);
  });

  // Second cross-lab review of 2026-11-29: the screen read before a signal takes time, and the
  // process that was proven before it may not be the one in front after it.
  for (const [name, stays] of [['leaves the front', { shell: 300, foreground: [300, 302] }], ['is under another shell', { shell: 305, foreground: [305, 301] }], ['cannot be read', null]] as const) {
    test(`a target that ${name} during the last screen read is not signalled`, async () => {
      const fixture = makeFixture();
      readyWorker(fixture, { shell: 300, cli: [301] });
      const { sources, did } = makeHarness(fixture);
      let moved = false;
      let stopping = false;
      const stopIo = sources.launch!.stopIo!;
      sources.launch!.stopIo = (session, pane, seat) => {
        const io = stopIo(session, pane, seat);
        return { ...io, processes: () => { stopping = true; return moved ? (stays === null ? null : { ...stays, foreground: [...stays.foreground] }) : io.processes(); } };
      };
      const screenText = sources.screenText;
      sources.screenText = (...args) => { if (stopping) moved = true; return screenText(...args); };
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources)).toBe(1);
      expect(moved).toBe(true);
      expect(did.signals).toEqual([]);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
    });
  }

  for (const [kind, frame] of [['a draft', claudeBox('my words')], ['nothing', ''], ['a permission dialog', readFileSync(new URL('./fixtures/claude-code/2.1.289/permission-create-ansi.txt', import.meta.url), 'utf8')]] as const) {
    test(`a screen that shows ${kind} after SIGTERM is not killed`, async () => {
      const fixture = makeFixture();
      readyWorker(fixture, { shell: 300, cli: [301] });
      const { sources, did } = makeHarness(fixture);
      scripted(sources, did, { ignores: ['SIGTERM'] });
      const screenText = sources.screenText;
      sources.screenText = (...args) => (did.signals.length > 0 ? frame : screenText(...args));
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources)).toBe(1);
      expect(did.signals).toEqual(['301:SIGTERM']);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
    });
  }

  // The close that follows the exit (another start folder, or a shell that was not read) is made
  // on readings of its own.
  for (const [name, why, change] of [
    ['a process in front of the shell', 'its pane is not its idle shell any more', (s: RestartSources) => after(s, { processes: () => ({ shell: 300, foreground: [300, 400] }) })],
    ['a shell read that fails', 'its pane is not its idle shell any more', (s: RestartSources) => after(s, { processes: () => null })],
    ['a sibling pane', 'its workspace holds another pane', (s: RestartSources) => after(s, { panesOf: () => ['pane-old', 'pane-mine'] })],
    ['a pane list that cannot be read', 'the panes of its workspace cannot be read', (s: RestartSources) => after(s, { panesOf: () => null })],
    ['a new shell draft', 'its shell is not at a proven empty prompt', (s: RestartSources) => after(s, { shellText: () => '~/acme\n❯ git status' })],
  ] as const) {
    test(`an exited seat's workspace with ${name} is left open and named; the record stays`, async () => {
      const fixture = makeFixture();
      readyWorker(fixture, { shell: 300, cli: [301] });
      const { sources, did } = makeHarness(fixture);
      change(sources);
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources)).toBe(1);
      expect(did.signals).toEqual(['301:SIGTERM']);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
      expect(io.err).toContain(`its workspace ws-old is left open (${why}); nothing launched`);
      expect(readState(fixture.dir).sessions.acme?.seats.worker).toMatchObject({ pane: 'pane-old', id: 'seat_0123456789ab' });
    });
  }

  // A record of another pane yields only to the launch's own process, its exited CLI in the recorded
  // shell, or its conversation on this pane alone: the host's title is not that proof.
  const CONFLICT = { pane: 'pane-elsewhere', workspace: 'ws-elsewhere' };
  for (const [name, scene] of [
    ['nothing else', {}],
    ['another conversation', { record: { agent_session: 'ses_keep' }, session: undefined }],
    ['its conversation, and another seat\'s record of the pane', { record: { agent_session: 'ses_keep' }, session: 'ses_keep', other: true }],
    ['its conversation, reported by another pane too', { record: { agent_session: 'ses_keep' }, session: 'ses_keep', twice: true }],
    ['its launch\'s pids at another birth', { record: { launched: { shell: 300, cli: [301], cli_start: [7] }, pane_shell: 300, pane_shell_start: 7 }, birth: 8 }],
  ] as const) {
    test(`a record of another pane, with ${name}: refused, nothing signalled or closed, and the way on named`, async () => {
      const fixture = makeFixture();
      const s = scene as { record?: object; session?: string; other?: boolean; twice?: boolean; birth?: number };
      updateState(fixture.dir, (state) => {
        const seats = (state.sessions.acme ??= emptySession()).seats;
        seats.worker = { stage: 'ready', id: 'seat_0123456789ab', ...CONFLICT, ...s.record };
        if (s.other === true) seats.ops = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
      });
      const { sources, did } = makeHarness(fixture, s.session === undefined ? {} : { workerSession: s.session });
      if (s.birth !== undefined) sources.upLaunch.processInfo = (_session, pane) => (pane === 'pane-elsewhere' ? null : { shell: 300, foreground: [301] });
      const stopIo = sources.launch!.stopIo!;
      sources.launch!.stopIo = (session, pane, seat) => ({ ...stopIo(session, pane, seat), ...(s.birth === undefined ? {} : { startOf: () => s.birth! }) });
      if (s.twice === true) {
        const listed = sources.agents;
        sources.agents = (session) => (listed(session) ?? []).map((one) => (one.name === 'ops' ? { ...one, session: 'ses_keep' } : one));
      }
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources)).toBe(1);
      expect(io.err).toContain('its record names pane pane-elsewhere, and nothing proves pane-old is its');
      expect(io.err).toContain('team restart worker --abandon');
      expect(did.signals).toEqual([]);
      expect(did.closed).toEqual([]);
      expect(did.created).toBe(0);
    });
  }
  test('a record of another pane yields to its conversation, or its launch\'s own process, on this one', async () => {
    for (const by of ['conversation', 'process'] as const) {
      const fixture = makeFixture();
      updateState(fixture.dir, (state) => {
        (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', id: 'seat_0123456789ab', ...CONFLICT, agent_session: 'ses_keep', launched: by === 'process' ? { shell: 300, cli: [301] } : { shell: 40, cli: [41] } };
      });
      const { sources, did } = makeHarness(fixture, by === 'conversation' ? { workerSession: 'ses_keep' } : {});
      // The recorded pane is gone from the host; its reading names nothing.
      sources.upLaunch.processInfo = (_session, pane) => (pane === 'pane-elsewhere' ? null : { shell: 300, foreground: [301] });
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources), `${by}: ${io.err}${io.out}`).toBe(0);
      expect(did.signals).toEqual(['301:SIGTERM']);
      expect(did.closed).toEqual(['ws-old']);
    }
  });

  test('a saved draft whose workspace holds a sibling pane closes nothing, and its copy is named', async () => {
    const fixture = makeFixture();
    readyWorker(fixture, { shell: 300, cli: [301] });
    const { sources, did } = makeHarness(fixture, { workerScreen: 'unsent', workerDraft: 'my own draft' });
    after(sources, { panesOf: () => ['pane-old', 'pane-mine'] });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(did.signals).toEqual(['301:SIGTERM']);
    expect(did.closed).toEqual([]);
    expect(io.err).toContain('its workspace holds another pane');
    const copy = join(fixture.dir, 'restart-drafts', 'acme', 'worker.draft');
    expect(io.err).toContain(copy);
    expect(readFileSync(copy, 'utf8')).toContain('my own draft');
  });

  test('a draft that changes after it was saved is not signalled', async () => {
    const fixture = makeFixture();
    readyWorker(fixture, { shell: 300, cli: [301] });
    const { sources, did } = makeHarness(fixture, { workerScreen: 'unsent', workerDraft: 'my own draft' });
    let reads = 0;
    sources.machine = () => { reads += 1; if (reads === 2) sources.screenText = () => claudeBox('my own draft, longer'); return ROOMY; };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(reads).toBe(2);
    expect(did.signals).toEqual([]);
    expect(did.closed).toEqual([]);
  });

  test('a pane that switches from the bound conversation after preflight is not signalled', async () => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab', launched: { shell: 300, cli: [301] }, agent_session: 'ses_keep' };
    });
    // The host reports no conversation until the switch: only the record binds one.
    const { sources, did } = makeHarness(fixture);
    const listed = sources.agents;
    let reads = 0;
    sources.machine = () => {
      reads += 1;
      if (reads === 2) sources.agents = (at) => (listed(at) ?? []).map((one) => (one.name === 'worker' ? { ...one, session: 'ses_other' } : one));
      return ROOMY;
    };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(reads).toBe(2);
    expect(did.signals).toEqual([]);
    expect(did.closed).toEqual([]);
    expect(io.out).toContain('its pane runs another conversation than its record names; nothing was signalled');
  });

  // After `/clear` the host drops the seat's name and reports a new conversation; pane, shell and
  // process are the record's (2026-11-29).
  const cleared = (over: { session?: string; birth?: number; listed?: boolean; workspace?: string; agent?: string; legacy?: boolean; beside?: number } = {}) => {
    const fixture = makeFixture();
    updateState(fixture.dir, (state) => {
      (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab', launched: { shell: 300, cli: [301], ...(over.legacy === true ? {} : { cli_start: [1] }) }, pane_shell: 300, pane_shell_start: 1, agent_session: 'ses_keep' };
    });
    const run = makeHarness(fixture);
    let exited = false;
    const stopIo = run.sources.launch!.stopIo!;
    run.sources.launch!.stopIo = (session, pane, seat) => {
      const io = stopIo(session, pane, seat);
      return { ...io, signal: (pid, sent) => { exited = true; return io.signal(pid, sent); } };
    };
    run.sources.upLaunch.processInfo = (_session, pane) => (pane === 'pane-old' ? { shell: 300, foreground: exited ? [300] : [301, ...(over.beside === undefined ? [] : [over.beside])] } : { shell: 700, foreground: [701] });
    run.sources.upLaunch.processStartOf = () => over.birth ?? 1;
    run.sources.upLaunch.readProcess = (pid) => (pid === 301 ? { ppid: 300, name: 'claude' } : pid === 302 ? { ppid: 300, name: 'claude' } : { ppid: 1, name: 'zsh' });
    for (const host of [run.sources, run.sources.upLaunch]) {
      const listed = host.agents.bind(host);
      host.agents = (session: string) => (listed(session) ?? []).flatMap((one) => (one.pane !== 'pane-old' ? [one] : over.listed === false ? []
        : [{ ...one, name: null, ...(over.workspace === undefined ? {} : { workspace: over.workspace }), ...(over.agent === undefined ? {} : { agent: over.agent }), ...(over.session === undefined ? {} : { session: over.session }) }]));
    }
    return { fixture, run };
  };

  test('an unnamed agent over the seat\'s own live process is the seat: it is stopped through the guard, and no copy is made beside it', async () => {
    for (const session of [undefined, 'ses_keep']) {
      const { fixture, run } = cleared(session === undefined ? {} : { session });
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, run.sources), io.err).toBe(0);
      expect(run.did.signals).toEqual(['301:SIGTERM']);
      expect(run.did.closed).toEqual(['ws-old']);
      expect(run.did.created).toBe(1);
    }
  });

  for (const [name, over, said] of [
    ['in another conversation', { session: 'ses_new' }, 'its pane runs conversation ses_new, and its record names ses_keep'],
    ['of another birth', { birth: 2 }, 'is not proven its launch\'s'],
    ['listed in another workspace', { workspace: 'ws-else' }, 'is not proven its launch\'s'],
    ['listed as another CLI', { agent: 'codex' }, 'is not proven its launch\'s'],
    ['the host lists as no agent', { listed: false }, 'is not proven its launch\'s'],
    ['whose record holds no births', { legacy: true }, 'is not proven its launch\'s'],
    ['beside another CLI', { beside: 302 }, 'is not proven its launch\'s'],
  ] as const) {
    test(`a live recorded process ${name}: refused with the way on, and nothing is launched beside it`, async () => {
      const { fixture, run } = cleared(over);
      const dry = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker', '--dry-run'], dry, run.sources)).toBe(1);
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, run.sources)).toBe(1);
      expect(io.err).toContain(said);
      if (!('session' in over)) {
        expect(io.err).toContain('listed' in over && over.listed === false
          ? 'look at the pane: close it by hand'
          : "after verifying this pane is the seat's, run herdr --session acme agent rename pane-old worker, then team restart worker; otherwise leave it alone or have the owner close it");
      }
      expect(run.did.signals).toEqual([]);
      expect(run.did.closed).toEqual([]);
      expect(run.did.created).toBe(0);
      expect(run.did.runs).toEqual([]);
    });
  }

  for (const [name, over, way] of [
    ['its launch proven', {}, 'team up --rebind worker'], ['its launch proven, in another conversation', { session: 'ses_new' }, 'team up --rebind worker'],
    ['another birth', { birth: 2 }, 'herdr --session acme agent rename pane-old worker'], ['no recorded births', { legacy: true }, 'herdr --session acme agent rename pane-old worker'],
    ['another CLI beside it', { beside: 302 }, 'herdr --session acme agent rename pane-old worker'],
    ['its launch proven, listed as no agent', { listed: false }, 'close it by hand'], ['another birth, listed as no agent', { birth: 2, listed: false }, 'close it by hand'],
  ] as const) {
    test(`--abandon never closes an unnamed pane with ${name}, and names the way on`, async () => {
      const { fixture, run } = cleared(over);
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker', '--abandon'], io, run.sources)).toBe(1);
      expect(run.did.closed).toEqual([]);
      expect(run.did.signals).toEqual([]);
      expect(run.did.created).toBe(0);
      expect(io.err).toContain('--abandon never closes a pane the host lists under no name');
      expect(io.err).toContain(way);
    });
  }

  test('a proof that fails after the decision stops the signal and the close', async () => {
    {
      const { fixture, run } = cleared();
      let reads = 0;
      run.sources.machine = () => {
        reads += 1;
        if (reads === 2) run.sources.upLaunch.processStartOf = () => 2;
        return ROOMY;
      };
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, run.sources)).toBe(1);
      expect(reads).toBe(2);
      expect(run.did.signals).toEqual([]);
      expect(run.did.closed).toEqual([]);
      expect(run.did.created).toBe(0);
    }
  });

  test.each(['proved', 'named', 'vibe not listed', 'vibe permission', 'vibe launched permission', 'vibe launched first turn', 'vibe launched stale working', 'vibe launched foreign rules', 'claude launched', 'vibe foreign rules', 'vibe foreign folder', 'shared', 'claimed', 'foreign folder', 'draft', 'changed process', 'without abandon'] as const)(
    '--abandon retires a restored workspace with fresh seat placement proof (%s)', async (evidence) => {
      const vibe = evidence.startsWith('vibe ');
      const normalVibe = vibe && evidence !== 'vibe not listed';
      const unfinished = evidence.includes('launched');
      const foreignRules = evidence.endsWith('foreign rules');
      const working = evidence === 'vibe launched first turn' || evidence === 'vibe launched stale working';
      const shellBack = evidence === 'vibe launched stale working';
      const yaml = vibe ? TEAM_YAML.replace(
        /(name: worker\n    label: worker\n)    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude --model claude-opus-5-5/,
        '$1    cli: vibe\n    vendor: mistral\n    model: Mistral Large\n    version: "4"\n    launch: vibe\n    launcher: vibe\n    cwd: ../home/.config/team/lobby/worker',
      ) : TEAM_YAML;
      const fixture = makeFixture(yaml);
      const cwd = vibe ? join(fixture.home, '.config', 'team', 'lobby', 'worker') : join(fixture.root, 'worker-tree');
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      updateState(fixture.dir, (state) => {
        const { seats } = (state.sessions.acme ??= emptySession());
        seats.worker = { stage: unfinished ? 'launched' : 'ready', pane: 'pane-old', workspace: 'ws-old',
          launched: { shell: 300, cli: [301], cli_start: [2] },
          pane_shell: 300, pane_shell_start: 1, start_cwd: cwd };
        if (evidence === 'claimed') seats.observer = { stage: 'ready', workspace: 'ws-old' };
      });
      const vibeFrame = readFileSync(new URL('./fixtures/vibe/3.1.4/idle.txt', import.meta.url), 'utf8');
      const permission = readFileSync(new URL('./fixtures/vibe/3.1.4/permission.txt', import.meta.url), 'utf8');
      const replacement = working
        ? readFileSync(new URL('./fixtures/vibe/3.1.4/working.txt', import.meta.url), 'utf8')
        : vibeFrame;
      const { sources, did } = makeHarness(fixture, vibe
        ? { foregroundArgv0: 'vibe-rs', workerText: normalVibe ? permission : vibeFrame, newPaneScreen: replacement }
        : evidence === 'draft' ? { workerScreen: 'unsent', workerDraft: 'unsent draft' } : {});
      for (const host of [sources, sources.upLaunch]) {
        const agents = host.agents.bind(host);
        host.agents = (session: string) => (agents(session) ?? []).flatMap((one) => one.pane !== 'pane-old' ? [one]
          : evidence === 'named' ? [{ ...one, name: null, cwd }] : []);
      }
      let closing = false;
      if (shellBack) sources.upLaunch.shellBack = (_session, pane) => pane === 'pane-new';
      sources.upLaunch.workspacePanes = (_session, ws) => ws === 'ws-old'
        ? ['pane-old', ...(evidence === 'shared' ? ['other-pane'] : [])] : ['pane-new'];
      sources.upLaunch.processInfo = (_session, pane) => pane === 'pane-old'
        ? { shell: 400, foreground: [closing ? 402 : 401] } : { shell: 700, foreground: [701] };
      sources.upLaunch.processStartOf = (pid) => pid;
      sources.upLaunch.readProcess = (pid) => pid === 400 ? { ppid: 1, name: 'zsh' } : { ppid: 400, name: vibe ? 'vibe-rs' : 'claude' };
      sources.foregroundCwd = () => evidence.endsWith('foreign folder') ? fixture.home : cwd;
      if (vibe) sources.commandOf = (pid) => pid !== 401 ? null :
        `vibe-rs Read rules at ${rulesFilePath('acme', fixture.root, fixture.home, foreignRules ? 'observer' : 'worker')}`;

      const machine = sources.machine;
      let machineReads = 0;
      if (evidence === 'changed process') sources.machine = (root) => {
        if (++machineReads === 2) closing = true;
        return machine?.(root) ?? ROOMY;
      };
      const allowed = evidence === 'proved' || evidence === 'named' || (vibe && !foreignRules && !evidence.endsWith('foreign folder'));
      if (evidence === 'vibe launched permission') {
        const dry = testIo(fixture.root, { kind: 'owner' });
        expect(await runRestart(['worker', '--dry-run'], dry, sources), dry.err).toBe(0);
        expect(did.closed).toEqual([]);
        expect(did.created).toBe(0);
      }
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(evidence === 'without abandon' || normalVibe ? ['worker', '--json'] : ['worker', '--abandon'], io, sources), io.err || io.out).toBe(allowed && !shellBack ? 0 : 1);
      if (working) {
        const seat = readState(fixture.dir).sessions.acme?.seats.worker;
        if (shellBack) {
          expect(seat?.stage).not.toBe('ready');
        } else {
          expect(seat).toMatchObject({ stage: 'ready', pane: 'pane-new', launched: { shell: 700, cli: [701] } });
          const agent = findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' });
          expect(agent).toMatchObject({ lifecycle: 'running', reach: { pane: 'pane-new' } });
        }
      }
      if (evidence === 'without abandon') {
        const doc = JSON.parse(io.out) as { error: { repair: string | null } };
        expect(doc.error.repair).toBe('team restart worker --abandon');
      }
      expect(did.closed).toEqual(allowed ? ['ws-old'] : []);
      expect(did.created).toBe(allowed ? 1 : 0);
      expect(did.signals).toEqual([]);
      expect(did.typed).toEqual([]);
      if (vibe && allowed) expect(did.runs.join('\n')).toContain('--auto-approve');
    },
  );

  test('--abandon starts such a seat again, and closes its workspace only while its pane is still listed as the seat', async () => {
    for (const listed of [true, false]) {
      const fixture = makeFixture();
      readyWorker(fixture, { shell: 300, cli: [301] });
      const { sources, did } = makeHarness(fixture);
      after(sources, { processes: () => ({ shell: 300, foreground: [300, 400] }) });
      expect(await runRestart(['worker'], testIo(fixture.root, { kind: 'owner' }), sources)).toBe(1);
      expect(did.closed).toEqual([]);
      for (const host of [sources, sources.upLaunch]) {
        const agents = host.agents.bind(host);
        host.agents = (session: string) => (agents(session) ?? []).filter((one) => listed || one.pane !== 'pane-old');
      }
      const again = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker', '--abandon'], again, sources), again.err).toBe(0);
      expect(did.closed.includes('ws-old')).toBe(listed);
      expect(did.created).toBe(1);
    }
  });

  test('a CLI that survives both signals is left as it is, with nothing typed', async () => {
    const fixture = makeFixture();
    readyWorker(fixture, { shell: 300, cli: [301] });
    const { sources, did } = makeHarness(fixture);
    scripted(sources, did, { ignores: ['SIGTERM', 'SIGKILL'] });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(did.typed).toEqual([]);
    expect(did.signals).toEqual(['301:SIGTERM', '301:SIGKILL']);
    expect(did.closed).toEqual([]);
    expect(did.created).toBe(0);
    expect(io.err).toBe('team restart: worker could not be stopped; left as it is\n');
  });

  test('a pane whose shell is not the recorded one is refused: no pid is signalled', async () => {
    const fixture = makeFixture();
    readyWorker(fixture, { shell: 300, cli: [301] });
    const { sources, did } = makeHarness(fixture);
    scripted(sources, did, { shell: 999 });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(did.signals).toEqual([]);
    expect(did.typed).toEqual([]);
    expect(did.closed).toEqual([]);
    expect(io.out).toContain('the pane shell is not the recorded shell; nothing was signalled');
  });

  test('a person\'s draft in the box is never cleared or typed over: one row is carried over, more rows refuse the stop', async () => {
    for (const draft of ['my own draft', '/exit now']) {
      const fixture = makeFixture();
      readyWorker(fixture);
      const { sources, did } = makeHarness(fixture, { workerScreen: 'unsent', workerDraft: draft });
      const keysSent: string[] = [];
      sources.launch!.sendKey = (_session, _pane, key) => {
        keysSent.push(key);
        return true;
      };
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker'], io, sources), `${draft}: ${io.err}`).toBe(0);
      expect(did.typed, draft).toEqual([]);
      expect(keysSent, draft).toEqual([]);
      expect(did.pasted, draft).toEqual([`\x1b[200~${draft}\x1b[201~`]);
    }
    const fixture = makeFixture();
    readyWorker(fixture);
    const { sources, did } = makeHarness(fixture, { workerScreen: 'unsent', workerDraft: '/exit\n  second row' });
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources)).toBe(1);
    expect(did.typed).toEqual([]);
    expect(did.signals).toEqual([]);
    expect(did.closed).toEqual([]);
  });
});

const SIGNATURE_WHY = 'the record does not carry a valid signature: it was changed after approval, or written without the key';

/** A signed approval in the fixture home, then one flipped signature byte. The stored file is
 *  what the sentence names. The bytes returned are the record after that flip. */
function plantUnverifiedApproval(fixture: Fixture): { approval: string; bytes: string; file: string; root: string; generation: number } {
  const loaded = loadTeamFile(fixture.root, { home: fixture.home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const store = storePath(loaded.team.project, loaded.root, fixture.home);
  writeApproval(
    store,
    { approval: approvalOf(loaded.team, loaded.root, NOW), file: fixture.yaml },
    loaded.team.seats,
    fixture.home,
    NOW,
  );
  const approval = join(store, 'approval.json');
  const parsed = JSON.parse(readFileSync(approval, 'utf8')) as { signature?: string; file?: string };
  if (typeof parsed.signature !== 'string' || parsed.signature.length === 0 || typeof parsed.file !== 'string') {
    throw new Error('the planted approval has no signature');
  }
  const at = parsed.signature.length - 1;
  const last = parsed.signature[at] === 'a' ? 'b' : 'a';
  parsed.signature = `${parsed.signature.slice(0, at)}${last}`;
  const bytes = `${JSON.stringify(parsed, null, 2)}\n`;
  writeFileSync(approval, bytes);
  const standing = approvalStanding(loaded.root, fixture.home);
  if (standing.kind !== 'refused' || standing.why !== SIGNATURE_WHY) {
    throw new Error(`planted standing ${JSON.stringify(standing)}`);
  }
  const generation = recordedGeneration(loaded.root, fixture.home)?.generation;
  if (generation === undefined) throw new Error('the planted approval has no generation');
  return { approval, bytes, file: parsed.file, root: loaded.root, generation };
}

describe('a stored approval that does not verify', () => {
  test('the sentence names the record, the first lines, and the re-sign command', () => {
    const file = 'format: 1\nproject: acme\ncoordinator: lead\n';
    expect(unverifiedRecordSentence("acme's approval record", file)).toBe(
      'acme\'s approval record does not verify: 3 unverified lines ("format: 1"; "project: acme"; "coordinator: lead"); standing cannot be renewed in this build, and the owner is to be told',
    );
    expect(unverifiedRecordSentence('the approval record', 'rules: read this\n')).toBe(
      'the approval record does not verify: 1 unverified line ("rules: read this"); standing cannot be renewed in this build, and the owner is to be told',
    );
  });

  function ready(fixture: Fixture): RestartSources {
    updateState(fixture.dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab' };
    });
    return makeHarness(fixture).sources;
  }

  test('dev mode says the record and the re-sign command, and continues without signing', async () => {
    const fixture = makeFixture(withoutChannel('worker'));
    const planted = plantUnverifiedApproval(fixture);
    const sources = ready(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });
    io.env = { TEAMCLI_DEV_MODE: '1' };
    const sentence = unverifiedRecordSentence(`${fixture.yaml.match(/^project: (\S+)/m)?.[1] ?? 'acme'}'s approval record`, planted.file);
    expect(await runRestart(['worker'], io, sources), io.err).toBe(0);
    expect(io.err).toBe(`team restart: ${sentence}\n`);
    expect(io.out).toContain('restarted worker');
    expect(readFileSync(planted.approval, 'utf8')).toBe(planted.bytes);
    expect(recordedGeneration(planted.root, fixture.home)?.generation).toBe(planted.generation);
  });

  test('dev mode keeps the sentence on the document and leaves stdout as that document', async () => {
    const fixture = makeFixture();
    const planted = plantUnverifiedApproval(fixture);
    const sources = ready(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });
    io.env = { TEAMCLI_DEV_MODE: '1' };
    const sentence = unverifiedRecordSentence("acme's approval record", planted.file);
    expect(await runRestart(['worker', '--json'], io, sources), io.err).toBe(0);
    expect(io.err).toBe('');
    expect(io.out.startsWith('{')).toBe(true);
    const doc = JSON.parse(io.out) as { notes?: string[] };
    expect(doc.notes).toContain(sentence);
    expect(readFileSync(planted.approval, 'utf8')).toBe(planted.bytes);
    expect(recordedGeneration(planted.root, fixture.home)?.generation).toBe(planted.generation);
  });

  test('outside dev mode the refusal stays the signature sentence and nothing restarts', async () => {
    const fixture = makeFixture();
    const planted = plantUnverifiedApproval(fixture);
    const sources = ready(fixture);
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker'], io, sources), io.err).toBe(1);
    expect(io.err).toBe(`team restart: ${SIGNATURE_WHY}\n`);
    expect(io.out).toBe('');
    expect(readState(fixture.dir).sessions.acme?.seats.worker?.pane).toBe('pane-old');
    expect(readFileSync(planted.approval, 'utf8')).toBe(planted.bytes);
    expect(recordedGeneration(planted.root, fixture.home)?.generation).toBe(planted.generation);
  });
});



describe('review: restart honors recorded own and peer folders', () => {
  for (const cli of ['grok', 'cursor']) for (const occupied of [false, true]) {
    test(`${cli} recorded worktree, occupied=${occupied}`, async () => {
      const fixture = makeFixture(cli === 'grok' ? GROK_TEAM_YAML : CURSOR_TEAM_YAML);
      const own = join(fixture.base, 'own'); mkdirSync(own);
      updateState(fixture.dir, state => {
        const session = state.sessions.acme ??= emptySession();
        session.worktrees.task = { seat: 'worker', path: own, branch: 'fix/own', setup: 'ok' };
        if (occupied) session.worktrees.peer = { seat: 'lead', path: own, branch: 'fix/peer', setup: 'ok' };
      });
      const run = makeHarness(fixture, { initialRunning: false, foregroundArgv0: cli === 'grok' ? 'grok' : 'cursor-agent' });
      const io = testIo(fixture.root, { kind: 'owner' });
      expect(await runRestart(['worker', '--dry-run'], io, run.sources), io.err).toBe(occupied ? 1 : 0);
      if (occupied) expect(io.err).toContain('overlaps seat lead');
      else expect(io.out).toContain(own);
      expect(run.did.closed).toEqual([]);
      expect(run.did.created).toBe(0);
    });
  }
});

test('the relaunch login probe reads the launch words through the launch readers', () => {
  // A line the readers cannot prove (an operator, a computed word) identifies no default login,
  // so nothing is probed; a plain direct line is probed with the profile's own check only.
  const probe = (launch: string): string[][] => {
    const parsed = validateTeamFile(GROK_TEAM_YAML.replace('    launch: grok', `    launch: ${launch}`));
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
    const seat = parsed.team.seats.find((one) => one.name === 'worker')!;
    const calls: string[][] = [];
    relaunchLoginProblem({ seat, team: parsed.team, root: '/synthetic/root', home: '/synthetic/home' }, (binary, args) => {
      calls.push([binary, ...args]);
      return { status: 0, stdout: 'Error: Not authenticated.\n', stderr: '' };
    });
    return calls;
  };
  expect(probe('grok')).toEqual([['grok', 'models']]);
  expect(probe("'grok; echo signed-in'")).toEqual([]);
  expect(probe('grok $GROK_FLAGS')).toEqual([]);
  expect(probe('grok --api-key=k')).toEqual([]);
});

test.each([false, true])('dry parity: a foreign channel approval leaves the seat untouched (dry=%s)', async (dry) => {
  const fixture = makeFixture();
  const cwd = join(fixture.home, '.config/team/lobby/worker');
  mkdirSync(join(cwd, '.claude'), { recursive: true, mode: 0o700 });
  writeFileSync(join(cwd, '.claude/settings.local.json'), '{"hooks":{"Stop":[]}}');
  updateState(fixture.dir, (state) => {
    (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old',
      id: 'seat_0123456789ab', launched: { shell: 300, cli: [301] } };
  });
  const { sources, did } = makeHarness(fixture);
  const io = testIo(fixture.root, { kind: 'owner' });
  expect(await runRestart(['worker', ...(dry ? ['--dry-run'] : [])], io, sources)).toBe(1);
  expect(did.signals).toEqual([]);
  expect(did.runs).toEqual([]);
  expect(did.created).toBe(0);
  expect(io.err).toContain('channel could not be prepared');
  expect(io.err).not.toContain('did not reach a ready prompt');
  expect(io.err.trim().split('\n')).toHaveLength(1);
});

test.each([
  { file: 'mcp-project-approval.txt', name: 'MCP server approval (team-inbox)' },
  { file: 'folder-trust-repository.txt', name: 'folder trust for /workspace/project/reviewer' },
  { file: null, name: 'development channels' },
])('restart preserves the named $name cause in its refusal', async ({ file, name }) => {
  const fixture = makeFixture();
  // The development frame is synthetic: the supplied live capture ends at folder trust.
  const frame = file === null
    ? 'WARNING: Loading development channels\nChannels: server:foreign\n❯ 1. I am using this for local development\n  2. Exit\nEnter to confirm · Esc to cancel\n'
    : readFileSync(new URL(`./fixtures/claude-code/2.1.346/${file}`, import.meta.url), 'utf8');
  updateState(fixture.dir, (state) => {
    (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old',
      id: 'seat_0123456789ab', launched: { shell: 300, cli: [301] } };
  });
  const { sources } = makeHarness(fixture, { newPaneScreen: frame });
  const io = testIo(fixture.root, { kind: 'owner' });
  expect(await runRestart(['worker'], io, sources)).toBe(1);
  expect(io.err).toContain(name);
  expect(io.err).not.toContain('did not reach a ready prompt');
});

test.each(['--settings', '--mcp-config'])('a foreign %s source refuses before restart stops the seat', async (flag) => {
  const fixture = makeFixture(TEAM_YAML.replace(/(name: worker[\s\S]*?launch: )[^\n]*/, `$1claude --model claude-opus-5-5 ${flag} /unread/foreign.json`));
  updateState(fixture.dir, (state) => {
    (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old',
      id: 'seat_0123456789ab', launched: { shell: 300, cli: [301] } };
  });
  const { sources, did } = makeHarness(fixture);
  const io = testIo(fixture.root, { kind: 'owner' });
  expect(await runRestart(['worker'], io, sources)).toBe(1);
  expect(did.signals).toEqual([]);
  expect(did.runs).toEqual([]);
  expect(io.err).toContain('channel could not be prepared');
});


test.each([false, true])('dry parity: a refused launch plan leaves the seat untouched (dry=%s)', async (dry) => {
  const yaml = TEAM_YAML.replace(/(name: worker[\s\S]*?launch:) claude --model claude-opus-5-5/, '$1 claude --model {secret:synthetic-missing}');
  const fixture = makeFixture(yaml);
  updateState(fixture.dir, state => {
    (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old',
      launched: { shell: 300, cli: [301] } };
  });
  const { sources, did } = makeHarness(fixture);
  sources.upLaunch.secretStore = null;
  const io = testIo(fixture.root, { kind: 'owner' });
  expect(await runRestart(['worker', '--json', ...(dry ? ['--dry-run'] : [])], io, sources), io.out + io.err).toBe(1);
  expect(io.out).toContain('only a leading variable may hold one');
  expect(did.signals).toEqual([]);
  expect(did.typed).toEqual([]);
  expect(did.runs).toEqual([]);
  expect(did.created).toBe(0);
});


test.each([false, true])('dry parity: a reusable shell in another planned start folder is refused (dry=%s)', async (dry) => {
  const fixture = makeFixture();
  updateState(fixture.dir, state => {
    (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'launched', pane: 'fixture-shell-pane', workspace: 'fixture-shell-space',
      pane_shell: 400, pane_shell_start: 7, start_cwd: fixture.root };
  });
  const { sources, did } = makeHarness(fixture);
  sources.agents = () => [];
  sources.upLaunch.agents = sources.agents;
  sources.upLaunch.workspacePanes = () => ['fixture-shell-pane'];
  sources.upLaunch.processInfo = () => ({ shell: 400, foreground: [400] });
  sources.upLaunch.processStartOf = () => 7;
  sources.upLaunch.paneCwd = () => fixture.root;
  sources.upLaunch.paneText = () => '~/acme\n❯ ';
  const io = testIo(fixture.root, { kind: 'owner' });
  expect(await runRestart(['worker', '--json', ...(dry ? ['--dry-run'] : [])], io, sources), io.out + io.err).toBe(1);
  expect(io.out).toContain('its empty launch shell is in another start folder');
  expect(did.signals).toEqual([]);
  expect(did.runs).toEqual([]);
  expect(did.created).toBe(0);
});

test.each([false, true])('dry parity: an unproven pane differing from the record is refused (dry=%s)', async (dry) => {
  const fixture = makeFixture();
  updateState(fixture.dir, state => {
    (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'fixture-other-pane', workspace: 'fixture-other-space' };
  });
  const { sources, did } = makeHarness(fixture);
  const io = testIo(fixture.root, { kind: 'owner' });
  expect(await runRestart(['worker', '--json', ...(dry ? ['--dry-run'] : [])], io, sources), io.out + io.err).toBe(1);
  expect(io.out).toContain('nothing proves');
  expect(did.signals).toEqual([]);
  expect(did.typed).toEqual([]);
  expect(did.runs).toEqual([]);
  expect(did.created).toBe(0);
});


test.each([false, true])('dry parity: a non-directory seat lobby is refused (dry=%s)', async (dry) => {
  const fixture = makeFixture();
  const cwd = join(fixture.home, '.config/team/lobby/worker');
  writeFileSync(cwd, 'not a directory');
  updateState(fixture.dir, state => {
    (state.sessions.acme ??= emptySession()).seats.worker = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old',
      launched: { shell: 300, cli: [301] } };
  });
  const { sources, did } = makeHarness(fixture);
  const io = testIo(fixture.root, { kind: 'owner' });
  expect(await runRestart(['worker', '--json', ...(dry ? ['--dry-run'] : [])], io, sources), io.out + io.err).toBe(1);
  expect(io.out).toContain('lobby folder is not a real directory');
  expect(did.signals).toEqual([]);
  expect(did.typed).toEqual([]);
  expect(did.runs).toEqual([]);
  expect(did.created).toBe(0);
});

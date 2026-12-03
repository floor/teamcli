// Item 7: a seat launched through a wrapper (an alternate endpoint chosen by the launcher) that
// a terminal-host restore brings back as the bare CLI. Every turn then fails on the wrapper's
// missing endpoint settings, so the pane is never adopted in place: `team up` exits the bare CLI
// in its own pane, in its recorded workspace — no workspace is closed and none is made — and
// launches the seat again there through its own launch line plus `--resume <the recorded
// conversation>`. The scenes also pin the boundaries: a bare CLI seat is still adopted, a line
// that cannot carry the conversation types nothing, a working or unsent pane is left where it
// stands before any key is typed, and a drifted model on a pane whose name the restore cleared
// keeps the conversation the records name. All of it is synthetic: no live host, no CLI.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { runUp, type Launch, type UpSources } from '../src/commands/up.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { loadTeamFile } from '../src/file/load.ts';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { findAgent, registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { CLAUDE_IDLE, claudeBox, gitEnv, recordRenames, testIo, noProcessBirth } from './helpers.ts';

const NOW = new Date('2026-11-05T02:10:00Z');
const SESSION = 'acme';
const SEAT = 'worker';
// Neutral place ids: a restore keeps the pane and the workspace, never a name.
const PANE = 'pane-restored';
const WORKSPACE = 'ws-restored';
// The record a launch wrote before the host restore: the pane, the workspace and the pids then.
const RECORD = { stage: 'ready' as const, pane: PANE, workspace: WORKSPACE, launched: { shell: 100, cli: [200] } };
// The pids the pane holds now: the host restored the process, so they are not the launched ones.
const RESTORED: PaneProcesses = { shell: 101, foreground: [201] };
const SESSION_ID = 'ses_claude';
// The wrapper's own banner id, naming another model than the file declares. A provider wrapper's
// Claude Code screen prints the CLI's default family whatever the launcher selected, so this is
// the one screen reading that proves the seat runs another model.
const DRIFTED = CLAUDE_IDLE.replace('Opus 5.5 · Acme billing', 'deepseek-v3 · API Usage Billing');

/** The launch the file and the record agree on, and the signed model that goes with it. */
type Spec = { launch: string; vendor: string; model: string; version: string };
const WRAPPER: Spec = { launch: 'team-deepseek', vendor: 'deepseek', model: 'DeepSeek Flash', version: 'V4.1' };
const BARE: Spec = { launch: 'claude --model claude-opus-5-5', vendor: 'anthropic', model: 'Claude Opus', version: '5.5' };
const CHANNEL: Spec = {
  launch: 'claude --model claude-opus-5-5 --dangerously-load-development-channels server:team-inbox',
  vendor: 'anthropic',
  model: 'Claude Opus',
  version: '5.5',
};

/** The captured restore record, with this scene's pane and launch written over the placeholders. */
function capturedReady(): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(new URL('./fixtures/restore-real-state/real-session-shape.json', import.meta.url), 'utf8')) as {
    sessions: Record<string, { seats: Record<string, Record<string, unknown>> }>;
  };
  const session = Object.values(parsed.sessions)[0];
  const ready = session === undefined ? undefined : Object.values(session.seats).find((seat) => seat.stage === 'ready');
  if (ready === undefined) throw new Error('the captured session has no ready seat');
  return structuredClone(ready);
}

let base: string;
let root: string;
let dir: string;
let home: string;
let lobby: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv(),
  });
}

/** One launchable seat, alone in its team: the only seat every run can touch. The lead is a
 *  human pane, so the seat under test is never a lead: a lead's drift is refused, never cycled. */
function teamText(spec: Spec): string {
  return `format: 1
project: acme
coordinator: lead
operator: lead
session: ${SESSION}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    label: lead
    cli: codex
    vendor: test
    model: Test
    version: "1"
    launch: codex
    human: true
  - role: implementer
    name: ${SEAT}
    # This fixture pins authority or the recorded recipe, independently of the channel.
    channel: off
    label: ${SEAT}
    cli: claude-code
    vendor: ${spec.vendor}
    model: ${spec.model}
    version: "${spec.version}"
    launch: ${spec.launch}
`;
}

/** The state record and the registry binding, written together. `record` is the seat state,
 *  `registry` what the agent record says the launch ran. */
function record(
  spec: Spec,
  seatRecord: Record<string, unknown>,
  registry: { session?: string | null } = {},
): void {
  updateState(dir, (state) => {
    const session = (state.sessions[SESSION] ??= emptySession());
    session.seats[SEAT] = seatRecord as never;
  });
  registerAgent(home, {
    name: SEAT,
    signing: { model: spec.model, version: spec.version, role: 'implementer' },
    lab: spec.vendor,
    cli: 'claude-code',
    launcher: null,
    launch: spec.launch,
    reach: {
      team: teamIdOf(root),
      seat: SEAT,
      session: SESSION,
      pane: PANE,
      address: null,
      ...(registry.session === null ? {} : { agent_session: registry.session ?? SESSION_ID }),
    },
    seat_handle: 'seat_0123456789ab',
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'team up',
  });
}

function setup(spec: Spec, registered = false): void {
  const text = registered
    ? teamText(spec).replace(`session: ${SESSION}\n`, `session: ${SESSION}\nlobby: ${lobby}\n`)
    : teamText(spec);
  writeFileSync(join(dir, 'team.yaml'), text);
  const loaded = loadTeamFile(root, { file: join(dir, 'team.yaml'), home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  writeApproval(
    storePath(loaded.team.project, loaded.root, home),
    { approval: approvalOf(loaded.team, loaded.root, NOW), file: text },
    loaded.team.seats,
    home,
  );
  if (!registered) return;
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  chmodSync(lobby, 0o700);
  upsertTeam(home, teamIdOf(root), {
    root,
    project: 'acme',
    session: SESSION,
    lobby,
    roster: [{ agent: 'agt_000000000001', seat: SEAT, role: 'implementer' }],
  });
}

/** A current brief claim, so a channel launch has the epoch its config prepare requires. */
function claimBrief(): void {
  updateState(dir, (state) => {
    const session = (state.sessions[SESSION] ??= emptySession());
    session.briefs = {
      [SEAT]: {
        id: '01234567-0000-4000-8000-000000000001',
        incarnation: 'inc_0123456789ab',
        epoch: 'run_0123456789ab',
        at: '2026-01-01T00:00:00Z',
        sha256: 'a'.repeat(64),
        stage: 'ready',
      },
    };
  });
}

type Trace = {
  created: string[];
  closed: string[];
  typed: string[];
  /** Every stop signal, as `pid:SIGNAL`. */
  signals: string[];
  runs: { pane: string; command: string }[];
  renamed: { pane: string; name: string }[];
};

type Scene = {
  /** The entry's name: null (the restore cleared it) unless a scene says otherwise. */
  name?: string | null;
  status?: string;
  /** The session the entry reports; null omits it as the host does when it reports none. */
  session?: string | null;
  foreground?: string[] | null;
  /** The recorded pane's process reading; the restored one unless a scene says otherwise. */
  process?: PaneProcesses;
  /** The recorded pane's screen; the idle capture unless a scene says otherwise. */
  screen?: string;
  /** The seat's own launch line does not run in the pane: the run's launch attempt fails. */
  failLaunch?: boolean;
};

/** The readings one run takes: the host's list with the seat's pane unnamed, and a pane whose
 *  process is the restored one. */
function sources(scene: Scene = {}): { sources: UpSources; trace: Trace } {
  const trace: Trace = { created: [], closed: [], typed: [], runs: [], renamed: [], signals: [] };
  const made = new Map<string, string>();
  const madeSpaces = new Map<string, string[]>();
  // The bare CLI the restore left was exited by the run's own typing: the pane is its shell
  // alone from then until the seat's launch command runs in it.
  let exited = false;
  const agents = (): HerdrAgent[] | null => [{
    name: scene.name === undefined ? null : scene.name,
    agent: 'claude',
    pane: PANE,
    workspace: WORKSPACE,
    status: scene.status ?? 'idle',
    cwd: root,
    ...(scene.session === null ? {} : { session: scene.session ?? SESSION_ID }),
  }];
  const launch: Launch = {
    processStartOf: noProcessBirth,
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace(_session, _cwd, label) {
      const pane = `made-${trace.created.length + 1}`;
      const workspace = `ws-${trace.created.length + 1}`;
      trace.created.push(label);
      made.set(pane, CLAUDE_IDLE);
      madeSpaces.set(workspace, [pane]);
      return { pane, workspace };
    },
    paneRun(_session, pane, command) {
      trace.runs.push({ pane, command });
      // A failed launch is the pane refusing the line: the exit stands and nothing ran there.
      if (scene.failLaunch === true && command.includes('team-deepseek')) return false;
      made.set(pane, CLAUDE_IDLE);
      exited = false;
      return true;
    },
    typeText(_session, pane, text) {
      trace.typed.push(text);
      if (pane === PANE && text === '/exit') exited = true;
      return true;
    },
    pressEnter: () => true,
    renameWorkspace: () => true,
    renameAgent(_session, pane, name) {
      trace.renamed.push({ pane, name });
      return true;
    },
    closeWorkspace(_session, workspace) {
      trace.closed.push(workspace);
      return true;
    },
    agentPanes: () => [PANE, ...made.keys()],
    agents,
    workspacePanes(_session, workspace) {
      if (workspace === WORKSPACE) return [PANE];
      return madeSpaces.get(workspace) ?? null;
    },
    // Its CLI gone, the pane is its shell at an empty prompt until a line runs there.
    paneText: (_session, pane) => (pane === PANE && exited ? '~/acme\n❯ ' : pane === PANE && scene.screen !== undefined ? scene.screen : made.get(pane) ?? CLAUDE_IDLE),
    foreground: () => (scene.foreground === undefined ? ['claude'] : scene.foreground),
    processInfo: (_session, pane) => {
      if (pane === PANE && scene.process !== undefined) return scene.process;
      if (pane === PANE && exited) return { shell: RESTORED.shell, foreground: [RESTORED.shell] };
      return RESTORED;
    },
    // The stop types nothing: it signals the restored pane's own CLI pid (the pane's reading,
    // never the record's pre-restore pids), and the pane is then its shell alone.
    stopIo: (session, pane) => {
      let at = 0;
      return {
        processes: () => launch.processInfo!(session, pane),
        startOf: () => null,
        readProcess: (pid) => ({ ppid: launch.processInfo!(session, pane)?.shell ?? 0, name: pid === RESTORED.shell ? 'zsh' : 'claude' }),
        namedHere: () => (agents() ?? []).some((agent) => agent.pane === pane && agent.name === SEAT),
        signal(pid, signal) {
          trace.signals.push(`${pid}:${signal}`);
          if (pane === PANE && scene.process === undefined) exited = true;
          return true;
        },
        sleep: async (ms) => { at += ms; },
        now: () => at,
      };
    },
    sleep: async () => {},
    now: () => NOW,
  };
  recordRenames(launch);
  const doctor: DoctorSources = {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now: () => NOW,
    home,
  };
  return {
    sources: {
      sessionRunning: () => true,
      sessionState: () => 'running',
      agents,
      workspaces: () => [{ id: WORKSPACE, label: SEAT }],
      home,
      doctor,
      launch,
      now: () => NOW,
    },
    trace,
  };
}

/** What the run left in the seat's record. */
const seatState = () => readState(dir).sessions[SESSION]?.seats[SEAT];

/** Effects on the seat alone: a run also starts the team's watch, in a workspace of its own. */
const seatCreated = (trace: Trace): string[] => trace.created.filter((label) => label === SEAT);
/** The commands run in a pane other than the team's own watch or bus. */
const seatRuns = (trace: Trace): Trace['runs'] =>
  trace.runs.filter((run) => !/\/src\/cli\.ts (watch|bus)\b/.test(run.command));
/** A launch line's first word, after any environment assignments the launcher prefixes. */
const firstWord = (command: string): string => command.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*/, '').split(/\s/)[0] ?? '';

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'up-own-line-')));
  root = join(base, 'acme');
  dir = join(root, '.agents');
  home = join(base, 'home');
  lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), 'acme\n');
  git(root, 'add', 'README.md');
  git(root, 'commit', '-q', '-m', 'first');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

test('a wrapper seat restored to its bare CLI is relaunched in place, with the recorded conversation', async () => {
  setup(WRAPPER);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  // The plan exits the bare CLI in its recorded pane and launches the seat again there: no
  // workspace is closed, none is made, and the pane is renamed back once the launch is up.
  const dry = testIo(root, { kind: 'owner' });
  expect(await runUp(['--dry-run'], dry, sources().sources)).toBe(0);
  expect(dry.out).not.toContain(`workspace close ${WORKSPACE}`);
  expect(dry.out).not.toContain(`--label ${SEAT}`);
  expect(dry.out).toContain(`kill -TERM '<${SEAT} CLI pid>'`);
  expect(dry.out).not.toContain(`pane run ${PANE} /exit`);
  expect(dry.out).toContain('its pane holds the bare restored CLI, not its launch line; its CLI is ended in place, nothing typed, and launched again here');
  expect(dry.out).toContain(`team-deepseek --resume ${SESSION_ID}`);
  expect(dry.out).toContain(`agent rename ${PANE} ${SEAT}`);
  expect(seatState()?.launched).toEqual(RECORD.launched);

  const made = sources();
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(0);
  // The recorded pane is kept: nothing is typed, its restored CLI (pid 201) is signalled, and the seat's line runs in it.
  expect(made.trace.closed).toEqual([]);
  expect(seatCreated(made.trace)).toEqual([]);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  // Exactly one launch, and it is the seat's own line carrying the conversation, never `claude`.
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.pane).toBe(PANE);
  expect(firstWord(seatRuns(made.trace)[0]?.command ?? '')).toBe('team-deepseek');
  expect(seatRuns(made.trace)[0]?.command).toContain(`--resume ${SESSION_ID}`);
  expect(made.trace.renamed).toEqual([{ pane: PANE, name: SEAT }]);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.workspace).toBe(WORKSPACE);
});

test('an exit the pane never acknowledges leaves the record exactly as it was', async () => {
  setup(WRAPPER);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  // The CLI is signalled, but the process reading never comes back as the shell alone: the wait runs
  // out, nothing is launched in the pane, and the record the next run reads is the one it wrote.
  const made = sources({ process: RESTORED });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(1);
  // Nothing is typed: the CLI gets SIGTERM, then one SIGKILL to the same pid, and is left.
  expect(io.err).toContain('the pane was not back at its shell after SIGTERM and SIGKILL to pid 201; left as it is');
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM', '201:SIGKILL']);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(seatCreated(made.trace)).toEqual([]);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.workspace).toBe(WORKSPACE);
  expect(seatState()?.launched).toEqual(RECORD.launched);
  expect(seatState()?.agent_session).toBe(SESSION_ID);
});

test('a draft that appears at the last reading before the stop is never signalled', async () => {
  setup(WRAPPER);
  // How many times a clean relaunch reads the seat's pane before its one stop.
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  const counting = (draftAt: number) => {
    const made = sources();
    const launch = made.sources.launch!;
    const text = launch.paneText;
    let reads = 0;
    let atStop = 0;
    launch.paneText = (session, pane) => {
      if (pane !== PANE) return text(session, pane);
      reads += 1;
      return reads >= draftAt ? claudeBox('half a thought') : text(session, pane);
    };
    const stopIo = launch.stopIo!;
    launch.stopIo = (...at) => {
      if (atStop === 0) atStop = reads;
      return stopIo(...at);
    };
    return { made, atStop: () => atStop };
  };
  const clean = counting(Number.POSITIVE_INFINITY);
  expect(await runUp([], testIo(root, { kind: 'owner' }), clean.made.sources)).toBe(0);
  expect(clean.made.trace.signals).toEqual(['201:SIGTERM']);
  expect(clean.atStop()).toBeGreaterThan(1);

  // The same run, with a person's text on the pane at that last reading alone.
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  const drafted = counting(clean.atStop());
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, drafted.made.sources)).toBe(1);
  expect(drafted.made.trace.signals).toEqual([]);
  expect(drafted.made.trace.typed).toEqual([]);
  expect(seatRuns(drafted.made.trace)).toEqual([]);
  expect(io.out + io.err).toContain('is not at an idle prompt; nothing was signalled');
});

describe('the stop of a relaunch asks the host again', () => {
  /** A run in which the host's answer changes once the stop has begun (`at: 'stop'`), or once the
   *  SIGTERM has gone out to a CLI that ignores it (`at: 'term'`). */
  async function moved(at: 'stop' | 'term', change: (entry: HerdrAgent) => HerdrAgent | null | 'unreadable') {
    setup(WRAPPER);
    record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
    const made = sources(at === 'term' ? { process: RESTORED } : {});
    const launch = made.sources.launch!;
    let on = false;
    const agents = launch.agents!;
    launch.agents = (session) => {
      const list = agents(session);
      if (!on || list === null) return list;
      const changed = list.map(change);
      return changed.includes('unreadable') ? null : changed.filter((one): one is HerdrAgent => one !== null && one !== 'unreadable');
    };
    const stopIo = launch.stopIo!;
    launch.stopIo = (...args) => {
      if (at === 'stop') on = true;
      const io = stopIo(...args);
      return { ...io, signal: (pid, signal) => { const sent = io.signal(pid, signal); if (at === 'term') on = true; return sent; } };
    };
    const io = testIo(root, { kind: 'owner' });
    const code = await runUp([], io, made.sources);
    return { code, trace: made.trace, out: io.out + io.err };
  }
  const changes: [string, (entry: HerdrAgent) => HerdrAgent | null | 'unreadable'][] = [
    ['a turn started', (entry) => ({ ...entry, status: 'working' })],
    ['it is blocked', (entry) => ({ ...entry, status: 'blocked' })],
    ['it runs another conversation', (entry) => ({ ...entry, session: 'another-conversation' })],
    ['its pane is named for another seat', (entry) => ({ ...entry, name: 'stranger' })],
    ['its pane is gone', () => null],
    ['the list cannot be read', () => 'unreadable'],
  ];
  for (const [label, change] of changes) {
    test(`${label}: nothing is signalled`, async () => {
      const run = await moved('stop', change);
      expect(run.code).toBe(1);
      expect(run.trace.signals).toEqual([]);
      expect(run.trace.closed).toEqual([]);
      expect(seatRuns(run.trace)).toEqual([]);
    });
    test(`${label} after the SIGTERM: no SIGKILL`, async () => {
      const run = await moved('term', change);
      expect(run.code).toBe(1);
      expect(run.trace.signals).toEqual(['201:SIGTERM']);
      expect(run.trace.closed).toEqual([]);
      expect(seatRuns(run.trace)).toEqual([]);
    });
  }
});

test('a launch that does not run after the exit keeps the seat on its pane, not a closed record', async () => {
  setup(WRAPPER);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  // The bare CLI is exited in its recorded pane and the seat's own line is attempted there, but
  // the pane refuses it. The pane is still open, so the record must say where the seat stands —
  // no workspace closed, nothing dropped, and the registry still naming a running seat.
  const made = sources({ failLaunch: true });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(1);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.pane).toBe(PANE);
  expect(firstWord(seatRuns(made.trace)[0]?.command ?? '')).toBe('team-deepseek');
  expect(made.trace.closed).toEqual([]);
  expect(seatCreated(made.trace)).toEqual([]);
  expect(seatState()?.stage).toBe('launched');
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.workspace).toBe(WORKSPACE);
  expect(seatState()?.launched).toEqual(RECORD.launched);
  expect(seatState()?.agent_session).toBe(SESSION_ID);
  expect(findAgent(home, { team: teamIdOf(root), seat: SEAT })?.lifecycle).toBe('running');
  // The run ended the CLI and could not launch it again: said loudly, with the way back, in the
  // run's output and in the team log, never as an ordinary skip.
  const loud = `its CLI was ended for the relaunch, and the relaunch did not run:`;
  expect(io.out + io.err).toContain(loud);
  expect(io.out + io.err).toContain(`the seat is not running — restart it: team restart ${SEAT}`);
  expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain(loud);
});

test('a seat whose launch line is the CLI itself is still adopted in place', async () => {
  setup(BARE);
  record(BARE, { ...RECORD, agent_session: SESSION_ID });
  const made = sources();
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(0);
  expect(made.trace.renamed).toEqual([{ pane: PANE, name: SEAT }]);
  expect(made.trace.closed).toEqual([]);
  expect(seatCreated(made.trace)).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.typed).toEqual([]);
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.launched).toEqual({ shell: RESTORED.shell, cli: RESTORED.foreground });
  expect(seatState()?.agent_session).toBe(SESSION_ID);
});

test('a wrapper line that resumes another conversation types nothing and holds the seat', async () => {
  const other: Spec = { ...WRAPPER, launch: 'team-deepseek --resume ses_other' };
  setup(other);
  record(other, { ...RECORD, agent_session: SESSION_ID });
  const made = sources();
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(1);
  expect(io.err).toContain(
    '  its recorded conversation cannot be resumed: its launch line resumes a different conversation; left as it is (its launch line names a conversation of its own: clear that selection from its launch line for a fresh start)\n',
  );
  expect(made.trace.closed).toEqual([]);
  expect(seatCreated(made.trace)).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.renamed).toEqual([]);
  expect(seatState()?.launched).toEqual(RECORD.launched);
});

test('a wrapper pane that is working or holds unsent text is left as it is, before any key is typed', async () => {
  setup(WRAPPER);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  // herdr reports the pane working: the plan holds it and the run does not fail on it.
  const working = sources({ status: 'working' });
  const dry = testIo(root, { kind: 'owner' });
  expect(await runUp(['--dry-run'], dry, working.sources)).toBe(0);
  expect(dry.out).toContain('the process in its pane is working; nothing closed');
  expect(dry.out).not.toContain(`kill -TERM '<${SEAT} CLI pid>'`);
  expect(dry.out).not.toContain(`pane run ${PANE} /exit`);
  expect(dry.out).not.toContain('--resume');

  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, working.sources)).toBe(0);
  expect(working.trace.typed).toEqual([]);
  expect(working.trace.closed).toEqual([]);
  expect(seatCreated(working.trace)).toEqual([]);
  expect(seatRuns(working.trace)).toEqual([]);
  expect(seatState()?.launched).toEqual(RECORD.launched);
  expect(seatState()?.pane).toBe(PANE);

  // An unsent box is a refusal: the run exits 1 and nothing is typed into it either. (A box
  // holding only TeamCLI's own `/exit` is not unsent text: src/watch/own-box.ts.)
  const unsent = sources({ screen: claudeBox('a draft of mine') });
  const denied = testIo(root, { kind: 'owner' });
  expect(await runUp([], denied, unsent.sources)).toBe(1);
  expect(denied.err).toContain(
    `  the process in its pane holds unsent text; nothing closed (send or clear it there, or run team remove ${SEAT})\n`,
  );
  expect(unsent.trace.typed).toEqual([]);
  expect(unsent.trace.closed).toEqual([]);
  expect(seatCreated(unsent.trace)).toEqual([]);
  expect(seatRuns(unsent.trace)).toEqual([]);
  expect(seatState()?.launched).toEqual(RECORD.launched);
});

test('an unnamed drifted pane keeps the conversation the records name', async () => {
  setup(WRAPPER);
  // The state names the conversation; the registry's reach holds none, and the restored pane
  // kept it without a name. The drift cycle must still resume the conversation it holds.
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID }, { session: null });
  const made = sources({ process: { shell: RECORD.launched.shell, foreground: RECORD.launched.cli }, screen: DRIFTED });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(0);
  expect(made.trace.closed).toEqual([WORKSPACE]);
  expect(seatCreated(made.trace)).toEqual([SEAT]);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(firstWord(seatRuns(made.trace)[0]?.command ?? '')).toBe('team-deepseek');
  expect(seatRuns(made.trace)[0]?.command).toContain(`--resume ${SESSION_ID}`);
});

test('a drifted model on a pane whose name the restore cleared is seen and relaunched', async () => {
  setup(WRAPPER);
  // No conversation on either side: the drift alone decides, and the relaunch starts fresh.
  record(WRAPPER, RECORD, { session: null });
  const made = sources({ process: { shell: RECORD.launched.shell, foreground: RECORD.launched.cli }, session: null, screen: DRIFTED });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(0);
  expect(made.trace.closed).toEqual([WORKSPACE]);
  expect(seatCreated(made.trace)).toEqual([SEAT]);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(firstWord(seatRuns(made.trace)[0]?.command ?? '')).toBe('team-deepseek');
  expect(seatRuns(made.trace)[0]?.command).not.toContain('--resume');
  expect(made.trace.renamed).toEqual([{ pane: 'made-1', name: SEAT }]);
  expect(seatState()?.pane).toBe('made-1');
});

test('a restored seat whose model is not the record is relaunched in place from the captured record', async () => {
  setup(BARE);
  record(BARE, {
    ...capturedReady(),
    ...RECORD,
    agent_session: SESSION_ID,
    cli: 'claude-code',
    model: BARE.model,
    version: BARE.version,
    launch_line: BARE.launch,
  });
  const made = sources({ screen: DRIFTED });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(0);
  expect(made.trace.closed).toEqual([]);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(made.trace)).toHaveLength(1);
  const command = seatRuns(made.trace)[0]?.command ?? '';
  expect(firstWord(command)).toBe('claude');
  expect(command).toContain(`--resume ${SESSION_ID}`);
  expect(seatState()?.launch_line ?? '').not.toContain('--resume');
});

test('a restored channel seat with no live channel is relaunched from the recorded line', async () => {
  setup(CHANNEL, true);
  record(CHANNEL, {
    ...capturedReady(),
    ...RECORD,
    agent_session: SESSION_ID,
    cli: 'claude-code',
    model: CHANNEL.model,
    version: CHANNEL.version,
    launch_line: CHANNEL.launch,
  });
  claimBrief();
  const made = sources();
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(made.trace.typed.join('\n')).not.toContain('/mcp');
  expect(seatRuns(made.trace)).toHaveLength(1);
  const command = seatRuns(made.trace)[0]?.command ?? '';
  expect(command).toContain('--dangerously-load-development-channels');
  expect(command).toContain(`--resume ${SESSION_ID}`);
  const stored = seatState()?.launch_line ?? '';
  expect(stored).not.toContain('--resume');
  expect(stored).toContain('--dangerously-load-development-channels');
});

test('a working restored channel seat is left, and the log names the one step', async () => {
  setup(CHANNEL, true);
  record(CHANNEL, {
    ...capturedReady(),
    ...RECORD,
    agent_session: SESSION_ID,
    cli: 'claude-code',
    model: CHANNEL.model,
    version: CHANNEL.version,
    launch_line: CHANNEL.launch,
  });
  claimBrief();
  const made = sources({ status: 'working' });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(`${io.out}\n${io.err}`).toContain('its channel did not reconnect; the one step is to open /mcp in its pane');
});

// Reboot 2026-11-17: a restore run from a background shell of the orchestrator's own pane typed
// the exit into that pane. A repair never exits the pane its own command stands in, and never the
// orchestrator's pane unless the run names that seat.
test('a restore never exits the pane its own command runs in', async () => {
  setup(WRAPPER);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  const made = sources();
  const io = testIo(root, { kind: 'owner' });
  io.env = { HERDR_PANE_ID: PANE, HERDR_SOCKET_PATH: `/home/x/.config/herdr/sessions/${SESSION}/herdr.sock` };
  await runUp([], io, made.sources);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(io.out + io.err).toContain('its pane is the one this command runs in; nothing exited or closed');
  expect(seatState()?.launched).toEqual(RECORD.launched);
});

test('the same pane id in another session is not the caller\'s pane: the repair runs', async () => {
  setup(WRAPPER);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  const made = sources();
  const io = testIo(root, { kind: 'owner' });
  io.env = { HERDR_PANE_ID: PANE, HERDR_SOCKET_PATH: '/home/x/.config/herdr/sessions/elsewhere/herdr.sock' };
  expect(await runUp([], io, made.sources)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(made.trace)[0]?.pane).toBe(PANE);
});

test('a pane hint whose session cannot be told is held as possibly the caller\'s', async () => {
  setup(WRAPPER);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  const made = sources();
  const io = testIo(root, { kind: 'owner' });
  io.env = { HERDR_PANE_ID: PANE };
  await runUp([], io, made.sources);
  expect(made.trace.typed).toEqual([]);
  expect(io.out + io.err).toContain('its pane may be the one this command runs in');
});

test("the orchestrator's restored pane is left unless the run names it", async () => {
  setup(WRAPPER);
  // The seat under test is the team's orchestrator; the human pane keeps the operator role.
  const text = teamText(WRAPPER).replace('coordinator: lead\n', `coordinator: ${SEAT}\n`);
  writeFileSync(join(dir, 'team.yaml'), text);
  const loaded = loadTeamFile(root, { file: join(dir, 'team.yaml'), home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  writeApproval(storePath(loaded.team.project, loaded.root, home), { approval: approvalOf(loaded.team, loaded.root, NOW), file: text }, loaded.team.seats, home);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  const unnamed = sources();
  const io = testIo(root, { kind: 'owner' });
  await runUp([], io, unnamed.sources);
  expect(unnamed.trace.typed).toEqual([]);
  expect(seatRuns(unnamed.trace)).toEqual([]);
  expect(io.out + io.err).toContain("the orchestrator's live pane is not exited by a restore that does not name it");
  // Named, the same repair runs: its CLI is signalled and the seat's own line runs in its pane.
  const named = sources();
  const io2 = testIo(root, { kind: 'owner' });
  await runUp([SEAT], io2, named.sources);
  expect(named.trace.typed).toEqual([]);
  expect(named.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(named.trace)[0]?.pane).toBe(PANE);
});

test('the daemon\'s restore pass leaves a seat of a paused team exactly as it is', async () => {
  // 2026-11-28: after a daemon restart the restore pass ended two idle Codex seats of the paused
  // floor team for an own-line relaunch, and they were left dead. A pause means nothing new: the
  // restore pass neither stops nor relaunches such a seat, and says why in the log.
  setup(WRAPPER);
  record(WRAPPER, { ...RECORD, agent_session: SESSION_ID });
  updateState(dir, (state) => {
    state.pause = { by: 'orchestrator', at: '2026-11-25T10:00:00.000Z', stops: [{ seat: SEAT }] };
  });
  const made = sources();
  const io = testIo(root, { kind: 'owner' });
  await runUp([], io, made.sources, { restore: true });
  expect(made.trace.signals).toEqual([]);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(seatState()?.launched).toEqual(RECORD.launched);
  expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain(`${SEAT}: left as it is: paused since 2026-11-25T10:00:00.000Z by orchestrator; a restore pass does not stop, relaunch or start a paused seat`);
});

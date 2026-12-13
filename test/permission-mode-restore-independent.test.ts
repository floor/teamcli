import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { setHerdrRun } from '../src/herdr.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { registerAgent, findAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { launchPermissionMode, runningPermissionMode } from '../src/status/permission-mode.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import { newMemory, pass } from '../src/watch/pass.ts';
import type { Screen } from '../src/watch/screen.ts';
import { runSeatNotices, type NoticeTarget, type SeatNoticeInput } from '../src/watch/seat-notice.ts';
import { CLAUDE_IDLE, claudeBox, gitEnv, shortSocketBase, testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const MUTATING = ['send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start', 'delete', 'rename', 'signal', 'run'];
setHerdrRun((args) => {
  for (const word of args) {
    if (MUTATING.includes(word)) throw new Error('a live terminal host was called');
  }
  if (args.includes('list')) return [];
  return { sessions: [] };
});

const NOW = new Date('2026-12-13T11:00:00Z');
const T0 = NOW.getTime();
const FIXTURES = join(import.meta.dir, 'fixtures', 'claude-code', '2.1.346');

function capture(name: 'manual' | 'auto' | 'bypass'): string {
  return readFileSync(join(FIXTURES, `permission-${name}.txt`), 'utf8');
}

function unreadFooter(): string {
  return capture('manual').replace(/^  ⏸.*$/m, '  ? for shortcuts');
}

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

type Fixture = { base: string; root: string; home: string; file: string; dir: string };

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(rawYaml: string): Fixture {
  const base = realpathSync(mkdtempSync(join(shortSocketBase(), 'tr-')));
  made.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });
  const yaml = rawYaml.replace('workspace:\n', `trust:\n  - ~/.config/team/lobby\n  - ${root}\nworkspace:\n`);
  const file = join(dir, 'team.yaml');
  writeFileSync(file, yaml);
  return { base, root, home, file, dir };
}

function withoutChannel(rawYaml: string, seat: string): string {
  const block = `    name: ${seat}\n`;
  if (!rawYaml.includes(block)) throw new Error('missing seat');
  return rawYaml.replace(block, `${block}    channel: off\n`);
}

function makeHarness(fixture: Fixture, newPaneScreen?: string): {
  sources: RestartSources;
  did: { typed: string[]; runs: string[]; signals: string[] };
} {
  const did = { typed: [] as string[], runs: [] as string[], signals: [] as string[] };
  let workerAlive = true;
  let boxedText = claudeBox('');
  let shelled = false;
  const newPanes = new Map<string, { text: string; agent: boolean; name: string | null; workspace: string }>();
  const currentAgents = (): HerdrAgent[] => {
    const list: HerdrAgent[] = [
      { name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: fixture.root },
      { name: 'ops', agent: 'claude-code', pane: 'pane-ops', workspace: 'ws-ops', status: 'idle', cwd: fixture.root },
    ];
    if (workerAlive) {
      list.push({
        name: 'worker', agent: 'claude-code', pane: 'pane-old', workspace: 'ws-old', status: 'idle', cwd: fixture.root,
        session: 'mode-restore-session',
      });
    }
    for (const [pane, slot] of newPanes) {
      if (slot.agent) list.push({ name: slot.name, agent: 'claude-code', pane, workspace: slot.workspace, status: 'idle', cwd: fixture.root });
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
    agentPanes: () => currentAgents().map((agent) => agent.pane),
    closeWorkspace(_session, workspace) {
      if (workspace === 'ws-old') workerAlive = false;
      return true;
    },
    stopSession: () => true,
    deleteSession: () => true,
    kill: () => true,
    stopIo: stopIoFor(fixture.dir, {
      running: (pane) => pane !== 'pane-old' || (workerAlive && !shelled),
      end: (pane) => { if (pane === 'pane-old') shelled = true; },
      signals: did.signals,
      name: 'claude',
      processes: (pane, session) => upLaunch.processInfo?.(session, pane),
    }),
    sleep: async () => {},
    now: () => NOW,
  };
  const upLaunch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    processStartOf: () => null,
    createWorkspace() {
      const pane = newPanes.size === 0 ? 'pane-new' : `pane-new-${String(newPanes.size + 1)}`;
      const workspace = newPanes.size === 0 ? 'ws-new' : `ws-new-${String(newPanes.size + 1)}`;
      newPanes.set(pane, { text: newPaneScreen ?? CLAUDE_IDLE, agent: false, name: null, workspace });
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
    paneText: (_session, pane) => newPanes.get(pane)?.text ?? CLAUDE_IDLE,
    typeText() { return true; },
    pressEnter(_session, pane) {
      const slot = newPanes.get(pane);
      if (slot) slot.text = newPaneScreen ?? CLAUDE_IDLE;
      return true;
    },
    agentStatus: () => 'idle',
    foreground: () => ['claude'],
    sleep: async () => {},
    now: () => NOW,
  };
  const doctor: DoctorSources = {
    version: () => '2.1.346',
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
    screen: () => ({ kind: 'idle' }),
    screenText: () => boxedText,
    status: () => 'idle',
    foreground: (_session, pane) => (pane === 'pane-old' && shelled ? ['zsh'] : ['claude']),
    now: () => NOW,
    sleep: async () => {},
    launch: downLaunch,
    upLaunch,
    doctor,
  };
  return { sources, did };
}

function seed(recordedLaunch: string, screen?: string): {
  fixture: Fixture;
  sources: RestartSources;
  did: { typed: string[]; runs: string[]; signals: string[] };
} {
  const yaml = withoutChannel(TEAM_YAML, 'worker');
  expect(yaml).not.toContain('--dangerously-skip-permissions');
  expect(yaml).not.toContain('--permission-mode');
  const fixture = makeFixture(yaml);
  updateState(fixture.dir, (state) => {
    const session = (state.sessions.acme ??= emptySession());
    session.seats.worker = {
      stage: 'ready', pane: 'pane-old', workspace: 'ws-old', id: 'seat_0123456789ab',
      agent_session: 'mode-restore-session',
    };
  });
  registerAgent(fixture.home, {
    name: 'worker',
    signing: { model: 'Claude Opus', version: '5.5', role: 'implementer' },
    lab: 'anthropic',
    cli: 'claude-code',
    launcher: null,
    launch: recordedLaunch,
    reach: {
      team: teamIdOf(fixture.root), seat: 'worker', session: 'acme', pane: 'pane-old',
      address: null, agent_session: 'mode-restore-session',
    },
    seat_handle: 'seat_0123456789ab',
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'team up',
  });
  const harness = makeHarness(fixture, screen);
  if (screen !== undefined) {
    const before = harness.sources.screenText;
    harness.sources.screenText = (session, pane, cli) => pane === 'pane-new' ? screen : before(session, pane, cli);
  }
  return { fixture, sources: harness.sources, did: harness.did };
}

describe('restart keeps a recorded permission mode the declaration does not name', () => {
  test.each([
    ['--dangerously-skip-permissions', 'bypass'],
    ['--permission-mode default', 'manual'],
  ] as const)('dry-run keeps %s', async (flag, mode) => {
    const recorded = `claude --model claude-opus-5-5 ${flag}`;
    expect(launchPermissionMode('claude-code', recorded)).toBe(mode);
    const { fixture, sources, did } = seed(recorded);
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runRestart(['worker', '--dry-run', '--json'], io, sources), io.out + io.err).toBe(0);
    const doc = JSON.parse(io.out) as { plan: unknown; notes?: string[] };
    expect(JSON.stringify(doc.plan)).toContain(flag);
    expect((doc.notes ?? []).join('\n')).not.toContain('permission mode');
    expect(did.runs).toEqual([]);
    expect(did.typed).toEqual([]);
    expect(did.signals).toEqual([]);
  });
});

describe('a finished restart reports the captured footer against the recorded mode', () => {
  const recorded = 'claude --model claude-opus-5-5 --dangerously-skip-permissions';

  async function restarted(screen: string, json: boolean) {
    const { fixture, sources, did } = seed(recorded, screen);
    const io = testIo(fixture.root, { kind: 'owner' });
    const argv = json ? ['worker', '--json'] : ['worker'];
    expect(await runRestart(argv, io, sources), io.out + io.err).toBe(0);
    const text = json ? ((JSON.parse(io.out) as { notes: string[] }).notes).join('\n') : io.out;
    const log = readFileSync(join(fixture.dir, 'team.log'), 'utf8');
    expect(did.typed).toEqual([]);
    expect(findAgent(fixture.home, { team: teamIdOf(fixture.root), seat: 'worker' })?.launch).toContain('--dangerously-skip-permissions');
    return { text, log, did };
  }

  test('a manual footer that differs prints the mismatch, including the JSON note', async () => {
    const screen = capture('manual');
    expect(runningPermissionMode('claude-code', screen)).toBe('manual');
    const plain = await restarted(screen, false);
    const noted = await restarted(screen, true);
    const line = 'worker: permission mode manual; recorded launch says bypass; restart did not restore it';
    expect(plain.text).toContain(line);
    expect(noted.text).toContain(line);
    expect(plain.log).toContain('permission mode manual; recorded launch says bypass');
    expect(noted.log).toContain('permission mode manual; recorded launch says bypass');
  });

  test('an auto footer that differs prints the mismatch', async () => {
    const screen = capture('auto');
    expect(runningPermissionMode('claude-code', screen)).toBe('auto');
    const noted = await restarted(screen, true);
    expect(noted.text).toContain('worker: permission mode auto; recorded launch says bypass; restart did not restore it');
  });

  test('an agreeing bypass footer claims no mismatch', async () => {
    const screen = capture('bypass');
    expect(runningPermissionMode('claude-code', screen)).toBe('bypass');
    const plain = await restarted(screen, false);
    expect(plain.text).not.toContain('permission mode');
    expect(plain.log).not.toContain('permission mode');
  });

  test('an unreadable footer claims no mismatch', async () => {
    const screen = unreadFooter();
    expect(runningPermissionMode('claude-code', screen)).toBeNull();
    const noted = await restarted(screen, true);
    expect(noted.text).not.toContain('permission mode');
  });
});

function seat(name: string, patch: Partial<SeatObservation> & { kind?: Screen['kind'] } = {}): SeatObservation {
  const { kind, ...rest } = patch;
  return {
    name, seat: { cli: 'claude-code', model: 'Claude Opus', version: '5.5', display: name }, rule: undefined,
    agent: undefined, herdr: true, screen: { kind: kind ?? 'working' } as Screen, cli: 'claude-code',
    vendor: 'anthropic', account: 'anthropic', quota: [], identity: 'same', launcher: false, continuity: 'other',
    running: true, recorded: 'ready', quiet: false, working: true, prompt: false, lead: name === 'lead',
    parked: false, stopped: false, attention: null, dialogText: null, model: null,
    history: { lastWorking: undefined, idleSince: undefined }, queued: false,
    ...rest,
  } as SeatObservation;
}

describe('the watch tells the lead once per permission drift episode', () => {
  const checked = validateTeamFile(`format: 1
project: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: worker
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`);
  if (!checked.ok) throw new Error(checked.errors.map((error) => error.message).join('; '));
  const team = checked.team;
  const recorded = 'claude --model claude-opus-5-5 --dangerously-skip-permissions';

  function observed(mode: 'manual' | 'auto' | 'bypass' | 'unread'): SeatObservation {
    const screen = mode === 'unread' ? unreadFooter() : capture(mode);
    const state = emptySession();
    state.seats.worker = {
      stage: 'ready', pane: 'synthetic-mode-pane', cli: 'claude-code',
      agent_session: 'saved-conversation', launch_line: recorded,
    };
    let found: SeatObservation | undefined;
    pass({
      team, state, watch: team.watch, memory: newMemory(), now: T0,
      machine: { loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: null, swapFree: null, swapUsed: null },
      live: {
        running: true,
        agents: [{
          name: 'worker', agent: 'claude', pane: 'synthetic-mode-pane', workspace: 'synthetic-mode-workspace',
          status: 'working', cwd: null, session: 'saved-conversation',
        }],
        workspaces: [],
        screens: { 'synthetic-mode-pane': screen },
      },
      onObservations: (rows) => { found = rows.find((row) => row.name === 'worker'); },
    });
    if (found === undefined) throw new Error('worker was not observed');
    return found;
  }

  function world() {
    const dir = mkdtempSync(join(tmpdir(), 'perm-notice-'));
    made.push(dir);
    const sent: { target: NoticeTarget; body: string; id: string }[] = [];
    let restarts = 0;
    const at = (now: number, observations: SeatObservation[]) => runSeatNotices({
      dir, root: '/synthetic', session: 'acme', project: 'acme', lead: 'lead', observations,
      nativeWorking: new Set(['worker']), now,
      delayOf: () => 30_000,
      history: () => [],
      main: () => ({ root: '/main', session: 'main', seat: 'chief' }),
      restartPlain: async () => { restarts += 1; return { ok: true }; },
      send: async (target, body, id) => { sent.push({ target, body, id }); return { ok: true, text: '' }; },
      log: () => {},
    } satisfies SeatNoticeInput);
    return { sent, at, restarts: () => restarts };
  }

  test('one notice names the seat, both modes, and team restart, then a new drift after agreement', async () => {
    const w = world();
    expect(observed('manual').permissionMode).toEqual({ recorded: 'bypass', measured: 'manual' });
    expect(observed('bypass').permissionMode).toEqual({ recorded: 'bypass', measured: 'bypass' });
    expect(observed('unread').permissionMode).toEqual({ recorded: 'bypass', measured: null });
    const steps: Array<['manual' | 'auto' | 'bypass' | 'unread', number]> = [
      ['manual', 0],
      ['manual', 1_000],
      ['auto', 2_000],
      ['unread', 3_000],
      ['bypass', 4_000],
      ['manual', 5_000],
    ];
    for (const [mode, at] of steps) await w.at(T0 + at, [seat('lead'), observed(mode)]);
    const drift = w.sent.filter((notice) => notice.body.includes('permission mode'));
    expect(drift).toHaveLength(2);
    expect(drift[0]?.target).toEqual({ root: '/synthetic', session: 'acme', seat: 'lead' });
    expect(drift[0]?.body).toContain('worker: permission mode manual; recorded launch says bypass; fix: team restart worker');
    expect(drift[1]?.body).toContain('worker: permission mode manual; recorded launch says bypass; fix: team restart worker');
    expect(drift[0]?.id).not.toBe(drift[1]?.id);
    expect(w.restarts()).toBe(0);
    expect(w.sent.every((notice) => !notice.body.includes('send-keys'))).toBe(true);
  });
});

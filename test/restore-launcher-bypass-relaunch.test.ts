// 17 Nov restart: a Claude Code seat behind a launcher script (an alternate endpoint: DeepSeek)
// was resumed bare by the terminal host, kept its name and pane, and every turn failed on the
// model ("There's an issue with the selected model (deepseek-flash)"). `team up` adopted it as
// "restored; left as it is". A restored launcher seat is relaunched in place from its own line,
// carrying the conversation. Synthetic CLI, pids, screens and clock; no live host or process.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { runUp, type Launch, type UpSources } from '../src/commands/up.ts';
import { readScreen } from '../src/watch/screen.ts';
import { loadTeamFile } from '../src/file/load.ts';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { codexEndpointSocket, type ManagedEndpointRead } from '../src/launch/codex-endpoint.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { discardFixtures } from './fixture-cleanup.ts';
import { gitEnv, shortSocketBase, testIo } from './helpers.ts';

const NOW = new Date('2026-11-05T03:20:00Z');
const SESSION = 'acme';
const SEAT = 'worker';
const OTHER = 'fixture-other-seat';
const HANDLE = 'seat_0123456789ab';
const BINDING = 'prs_0123456789ab';
const THREAD = '019a0000-aaaa-7bbb-8ccc-ddddeeeeffff';
const PANE = 'fixture-pane-one';
const SPACE = 'fixture-space';
const RECORDED = { shell: 100, cli: [200] };
const RESTORED: PaneProcesses = { shell: 101, foreground: [201] };
const APP_URL = 'unix:///tmp/fixture-app.sock';
const CLEAN = readFileSync(new URL('./fixtures/claude-code/2.1.319/idle.txt', import.meta.url), 'utf8').replaceAll('k3-256k', 'deepseek-flash');
// The 17 Nov screen: the turn answered with the model failure, back at an idle prompt.
const FAILED = CLEAN.replace(
  '\n\n────',
  "\n⏺ There's an issue with the selected model (deepseek-flash). It may not exist or you may not have access to it. Run /model to pick a different model.\n────",
);
const IDLE = FAILED;
// The same failure with no quota figures on the status row (a provider seat's line): the screen
// reader cannot take it for history, so it reads as a provider error on the model, and the
// executor must still exit it (Hermes round 1, P2).
const LIVE_FAULT = FAILED.replace(' · S: - · W: 12% (-5.7%) (157h29m)', '').trimEnd();
// A healthy restored seat whose last reply quotes the sentence, above an idle composer with
// quota left (Hermes round 1, P1).
const QUOTED = CLEAN.replace(
  '\n\n────',
  "\n⏺ The CLI said \"There's an issue with the selected model (deepseek-flash).\" earlier; that is fixed now.\n────",
);
// The sentence as an older entry, with later output under it.
const OLDER = CLEAN.replace(
  '\n\n────',
  "\n⏺ There's an issue with the selected model (deepseek-flash). It may not exist or you may not have access to it.\n\n⏺ Back on the right endpoint; done.\n────",
);
const WRAPPER = 'zsh claude-deepseek.sh';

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

let launchLine = WRAPPER;
// A folder of the seat's own (relative to the root), for the changed-conversation cases.
let seatCwd: string | undefined;
let coordinator = 'lead';
const OLD_PANE = 'fixture-pane-before-restart';
const OLD_SPACE = 'fixture-space-before-restart';

function teamText(): string {
  return `format: 1
project: acme
coordinator: ${coordinator}
operator: ${coordinator}
session: ${SESSION}
trust:
  - ${lobby}
  - ${root}
${seatCwd !== undefined && seatCwd.startsWith('../') ? `  - ${join(root, seatCwd)}\n` : ''}workspace:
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
    label: ${SEAT}
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.0"
    launch: ${launchLine}
${seatCwd === undefined ? '' : `    cwd: ${seatCwd}\n`}`;
}

function ownedUrl(): string {
  const socket = codexEndpointSocket(dir, SESSION, SEAT, BINDING);
  if (socket === null) throw new Error('the fixture state folder is too long for an owned endpoint path');
  return socket.url;
}

function record(opts: { session?: string | null; endpoint?: boolean; stage?: 'ready' | 'launched'; moved?: boolean } = {}): void {
  const session = opts.session === undefined ? THREAD : opts.session;
  const endpoint = opts.endpoint !== false;
  updateState(dir, (state) => {
    const held = (state.sessions[SESSION] ??= emptySession());
    held.seats[SEAT] = {
      stage: opts.stage ?? 'ready',
      id: HANDLE,
      pane: opts.moved === true ? OLD_PANE : PANE,
      workspace: opts.moved === true ? OLD_SPACE : SPACE,
      launched: RECORDED,
      ...(session === null ? {} : { agent_session: session }),
      ...(endpoint ? {} : {}),
    };
  });
  registerAgent(home, {
    name: SEAT,
    signing: { model: 'DeepSeek Flash', version: '4.0', role: 'implementer' },
    lab: 'deepseek',
    cli: 'claude-code',
    launcher: null,
    launch: launchLine,
    reach: {
      team: teamIdOf(root),
      seat: SEAT,
      session: SESSION,
      pane: opts.moved === true ? OLD_PANE : PANE,
      address: null,
      ...(session === null ? {} : { agent_session: session }),
    },
    seat_handle: HANDLE,
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'team up',
  });
}

function setup(): void {
  const text = teamText();
  writeFileSync(join(dir, 'team.yaml'), text);
  const loaded = loadTeamFile(root, { file: join(dir, 'team.yaml'), home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  writeApproval(
    storePath(loaded.team.project, loaded.root, home),
    { approval: approvalOf(loaded.team, loaded.root, NOW), file: text },
    loaded.team.seats,
    home,
  );
}

type Trace = {
  created: string[];
  closed: string[];
  typed: string[];
  runs: { pane: string; command: string }[];
  renamed: { pane: string; name: string }[];
  managed: { dir: string; seat: string }[];
  /** Every stop signal, as `pid:SIGNAL`. */
  signals: string[];
};

type Scene = {
  name?: string | null;
  session?: string | null;
  status?: string;
  process?: PaneProcesses;
  screen?: string;
  socket?: boolean;
  alive?: boolean;
  startOf?: number | null;
  managed?: ManagedEndpointRead;
  /** Called on every read of the pane's processes, with the running count: a test changes the
   *  world between the plan's reading and execution's. */
  onProcessRead?: (count: number) => void;
  /** The pane's folder as the host lists it; `cwdNow` may change it between plan and execution. */
  cwd?: string;
  onAgentsRead?: () => void;
};

function sources(scene: Scene = {}): { sources: UpSources; trace: Trace } {
  const trace: Trace = { created: [], closed: [], typed: [], runs: [], renamed: [], managed: [], signals: [] };
  let exited = false;
  // After the relaunch the pane shows the fresh CLI's clean idle prompt.
  let relaunched = false;
  let processReads = 0;
  let listedName = scene.name === undefined ? null : scene.name;
  cwdNow = scene.cwd ?? root;
  const agents = (): HerdrAgent[] | null => { scene.onAgentsRead?.(); return agentsRaw(); };
  const agentsRaw = (): HerdrAgent[] | null => [{
    name: listedName,
    agent: 'claude',
    pane: PANE,
    workspace: SPACE,
    status: scene.status ?? 'idle',
    cwd: cwdNow,
    ...(scene.session === null ? {} : { session: scene.session ?? THREAD }),
  }];
  const launch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace(_session, _cwd, label) {
      trace.created.push(label);
      return { pane: 'fixture-pane-made', workspace: 'fixture-space-made' };
    },
    paneRun(_session, pane, command) {
      trace.runs.push({ pane, command });
      exited = false;
      relaunched = true;
      return true;
    },
    typeText(_session, pane, text) {
      trace.typed.push(text);
      if (pane === PANE && text === '/exit') exited = true;
      return true;
    },
    pressEnter: () => true,
    sendKey: () => true,
    renameAgent(_session, pane, name) {
      trace.renamed.push({ pane, name });
      listedName = name;
      return true;
    },
    closeWorkspace(_session, workspace) {
      trace.closed.push(workspace);
      return true;
    },
    agentPanes: () => [PANE],
    agents,
    workspacePanes: (_session, workspace) => (workspace === SPACE ? [PANE] : null),
    // Its CLI gone, the pane is its shell at an empty prompt until a line runs there.
    paneText: () => (exited ? '~/acme\n❯ ' : relaunched ? CLEAN : scene.screen ?? IDLE),
    foreground: () => (exited ? ['zsh'] : ['claude']),
    processInfo: (_session, pane) => {
      if (pane === PANE) {
        processReads += 1;
        scene.onProcessRead?.(processReads);
      }
      if (pane === OLD_PANE) return null;
      if (pane === PANE && scene.process !== undefined) return scene.process;
      if (pane === PANE && exited) return { shell: RESTORED.shell, foreground: [RESTORED.shell] };
      return RESTORED;
    },
    // The stop types nothing: it signals the restored pane's own CLI pid (the pane's reading,
    // never the record's pre-restore pids), and the pane is then its shell alone. Read without
    // counting, so a scene's process-read hook sees the plan's and execution's reads only.
    stopIo: (_session, pane) => {
      let at = 0;
      const paneNow = (): PaneProcesses | null => {
        if (pane === OLD_PANE) return null;
        if (pane === PANE && scene.process !== undefined) return scene.process;
        if (pane === PANE && exited) return { shell: RESTORED.shell, foreground: [RESTORED.shell] };
        return RESTORED;
      };
      return {
        processes: paneNow,
        startOf: () => null,
        readProcess: (pid) => ({ ppid: paneNow()?.shell ?? 0, name: pid === RESTORED.shell ? 'zsh' : 'claude' }),
        namedHere: () => (agentsRaw() ?? []).some((agent) => agent.pane === pane && agent.name === SEAT),
        signal(pid, signal) {
          trace.signals.push(`${pid}:${signal}`);
          if (pane === PANE && scene.process === undefined) exited = true;
          return true;
        },
        sleep: async (ms) => { at += ms; },
        now: () => at,
      };
    },
    codexEndpoint: {
      async managed(input) {
        trace.managed.push({ dir: input.dir, seat: input.seat });
        return scene.managed ?? { kind: 'up', url: APP_URL, started: true };
      },
      stop: () => ({ stopped: true }),
    },
    sleep: async () => {},
    now: () => NOW,
  };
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
      workspaces: () => [{ id: SPACE, label: SEAT }],
      home,
      doctor,
      launch,
      now: () => NOW,
      codexEndpoint: {
        alive: () => scene.alive ?? false,
        startOf: () => (scene.startOf === undefined ? NOW.getTime() - 30_000 : scene.startOf),
        isSocket: () => scene.socket ?? false,
      },
    },
    trace,
  };
}

const seatState = () => readState(dir).sessions[SESSION]?.seats[SEAT];
const said = (io: { out: string; err: string }): string => `${io.out}${io.err}`;
const seatRuns = (trace: Trace): Trace['runs'] => trace.runs.filter((run) => run.pane === PANE);
const firstWord = (command: string): string => command.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*/, '').split(/\s/)[0] ?? '';

let cwdNow = '';

beforeEach(() => {
  seatCwd = undefined;
  base = realpathSync(mkdtempSync(join(shortSocketBase(), 'c75ep-')));
  root = join(base, 'acme');
  dir = join(root, '.agents');
  home = join(base, 'home');
  lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), 'synthetic\n');
  git(root, 'add', 'README.md');
  git(root, 'commit', '-q', '-m', 'initial');
});

afterEach(() => {
  discardFixtures([base], { roots: [shortSocketBase()] });
});

test('a restored DeepSeek wrapper seat is relaunched in place through its own line', async () => {
  setup();
  record();
  const made = sources({ name: SEAT });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(made.trace.closed).toEqual([]);
  expect(made.trace.created.filter((label) => label === SEAT)).toEqual([]);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.pane).toBe(PANE);
  expect(seatRuns(made.trace)[0]?.command).toContain('claude-deepseek.sh');
  expect(seatRuns(made.trace)[0]?.command).toContain(`--resume ${THREAD}`);
  expect(said(io)).not.toContain('restored; left as it is');
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
});

// Round 3: the bypass is structural (a process team did not launch, on a seat whose line runs a
// launcher), so a restored wrapper seat is relaunched at a clean idle prompt too: its next turn
// would fail. No screen text is needed.
test('a restored wrapper seat at a clean idle prompt is relaunched: the bypass is structural', async () => {
  setup();
  record();
  const made = sources({ name: SEAT, screen: CLEAN });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.command).toContain('claude-deepseek.sh');
});

test('a restored seat whose line is the bare CLI is still adopted where it stands', async () => {
  launchLine = 'claude --model opus';
  try {
    setup();
    record();
    const made = sources({ name: SEAT });
    const io = testIo(root, { kind: 'owner' });
    expect(await runUp([], io, made.sources), said(io)).toBe(0);
    expect(made.trace.typed).toEqual([]);
    expect(seatRuns(made.trace)).toEqual([]);
  } finally {
    launchLine = WRAPPER;
  }
});

test('a working restored wrapper seat is held, never exited', async () => {
  setup();
  record();
  const made = sources({ name: SEAT, status: 'working' });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(said(io)).toContain('the process in its pane is working; nothing closed');
});

describe('round 3: structure triggers the relaunch, screen text never does', () => {
  // A correctly wrapped seat: the pane holds the very process team launched. Whatever its
  // transcript shows — the exact fault sentence echoed by the assistant, a quote, an older entry,
  // a live-looking fault frame — nothing is exited, for a worker or a lead.
  const WRAPPED: PaneProcesses = { shell: RECORDED.shell, foreground: RECORDED.cli };
  const ECHOES = [['an exact echo', FAILED], ['an exact echo with no quota row', LIVE_FAULT], ['a quoted mention', QUOTED], ['an older entry with later output', OLDER]] as const;
  for (const [name, screen] of ECHOES) {
    test(`${name} on a correctly wrapped seat types nothing`, async () => {
      setup();
      record();
      const made = sources({ name: SEAT, screen, process: WRAPPED });
      const io = testIo(root, { kind: 'owner' });
      await runUp([], io, made.sources);
      expect(made.trace.typed).toEqual([]);
      expect(seatRuns(made.trace)).toEqual([]);
    });

    test(`${name} on a correctly wrapped lead types nothing`, async () => {
      coordinator = SEAT;
      try {
        setup();
        record();
        const made = sources({ name: SEAT, screen, process: WRAPPED });
        const io = testIo(root, { kind: 'owner' });
        await runUp([], io, made.sources);
        expect(made.trace.typed).toEqual([]);
        expect(seatRuns(made.trace)).toEqual([]);
      } finally {
        coordinator = 'lead';
      }
    });
  }

  test('a fault that recovers before execution (team launched the seat since the plan) types nothing', async () => {
    setup();
    record();
    const scene: Scene = { name: SEAT, screen: LIVE_FAULT };
    // Execution's first read of the pane: the seat was launched again by team since the plan,
    // so its record now names the process in the pane, and the screen is a clean prompt.
    scene.onProcessRead = (count) => {
      if (count !== 3) return;
      scene.screen = CLEAN;
      updateState(dir, (state) => {
        const held = state.sessions[SESSION]!.seats[SEAT]!;
        held.launched = { shell: RESTORED.shell, cli: RESTORED.foreground };
      });
    };
    const made = sources(scene);
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, made.sources);
    expect(made.trace.typed).toEqual([]);
    expect(seatRuns(made.trace)).toEqual([]);
    expect(said(io)).toContain('its record or its process changed since the plan; nothing typed');
  });

  test('a live model fault with no quota figures is exited and relaunched end to end', async () => {
    // The reader takes this frame for the model fault, not the idle prompt: the executor's
    // allow-list must admit exactly this screen for this repair.
    expect(readScreen('claude-code', LIVE_FAULT)).toEqual({ kind: 'provider error', reason: 'model' });
    setup();
    record();
    const made = sources({ name: SEAT, screen: LIVE_FAULT });
    const io = testIo(root, { kind: 'owner' });
    expect(await runUp([], io, made.sources), said(io)).toBe(0);
    expect(made.trace.typed).toEqual([]);
    expect(made.trace.signals).toEqual(['201:SIGTERM']);
    expect(seatRuns(made.trace)).toHaveLength(1);
    expect(seatRuns(made.trace)[0]?.command).toContain('claude-deepseek.sh');
    expect(seatRuns(made.trace)[0]?.command).toContain(`--resume ${THREAD}`);
  });

  // A plain-text draft under the failure entry, on the 2.1.319 frame these seats run (the input
  // row is `❯` and a no-break space, then the typed words) and on a fresh 2.1.326 capture from a
  // scratch pane: the screen reads unsent, and the relaunch types nothing.
  const NBSP_PROMPT = '\u276f\u00a0';
  const draftUnder = (frame: string, hint: RegExp): string => {
    const drafted = frame.replace(hint, `${NBSP_PROMPT}half a sentence the owner typed`);
    if (drafted === frame) throw new Error('the fixture holds no suggestion row to replace');
    const rule = drafted.lastIndexOf('\n─', drafted.indexOf(`${NBSP_PROMPT}half`));
    return `${drafted.slice(0, rule)}\n⏺ There's an issue with the selected model (deepseek-flash). It may not exist or you may not have access to it.${drafted.slice(rule)}`;
  };
  const CAPTURED_326 = readFileSync(new URL('./fixtures/claude-code/2.1.326/unsent-typed.txt', import.meta.url), 'utf8')
    .replace('Haiku 5.5', 'deepseek-flash');
  const DRAFTS: [string, string][] = [
    ['2.1.319, quota row', draftUnder(CLEAN, /\u276f\u00a0Try "[^"\n]*"/)],
    ['2.1.319, no quota row', draftUnder(CLEAN, /\u276f\u00a0Try "[^"\n]*"/).replace(' · S: - · W: 12% (-5.7%) (157h29m)', '').trimEnd()],
    ['2.1.326 capture', (() => {
      const rule = CAPTURED_326.lastIndexOf('\n─', CAPTURED_326.indexOf('half a sentence'));
      return `${CAPTURED_326.slice(0, rule)}\n⏺ There's an issue with the selected model (deepseek-flash). It may not exist or you may not have access to it.${CAPTURED_326.slice(rule)}`;
    })()],
  ];
  for (const [name, draft] of DRAFTS) {
    test(`a draft under the failure entry is never exited (${name})`, async () => {
      expect(readScreen('claude-code', draft).kind).toBe('unsent');
      setup();
      record();
      const made = sources({ name: SEAT, screen: draft });
      const io = testIo(root, { kind: 'owner' });
      await runUp([], io, made.sources);
      expect(made.trace.typed).toEqual([]);
      expect(seatRuns(made.trace)).toEqual([]);
    });
  }

  test('the captured 2.1.326 frames read idle and unsent', () => {
    const idle = readFileSync(new URL('./fixtures/claude-code/2.1.326/idle.txt', import.meta.url), 'utf8');
    expect(readScreen('claude-code', idle).kind).toBe('idle');
    expect(readScreen('claude-code', CAPTURED_326).kind).toBe('unsent');
  });

  test('a wrapper seat the host moved to another pane is relaunched there through execution', async () => {
    setup();
    record({ moved: true });
    const made = sources({ name: SEAT, screen: LIVE_FAULT });
    const io = testIo(root, { kind: 'owner' });
    expect(await runUp([], io, made.sources), said(io)).toBe(0);
    expect(made.trace.typed).toEqual([]);
    expect(made.trace.signals).toEqual(['201:SIGTERM']);
    expect(seatRuns(made.trace)).toHaveLength(1);
    expect(seatRuns(made.trace)[0]?.pane).toBe(PANE);
    expect(seatRuns(made.trace)[0]?.command).toContain(`--resume ${THREAD}`);
    expect(seatState()?.pane).toBe(PANE);
  });
});

// Integration of the two reboot branches (2026-11-17): a wrapper seat the host restored in another
// conversation of its own, standing in its own worktree. One repair, one relaunch, resuming the
// conversation the pane proves (B, never the recorded A); and the conversation change is proved
// again at execution, so a pane that left the worktree between plan and execution gets no key.
const OTHER_THREAD = '019a0000-aaaa-7bbb-8ccc-000000000002';

function seatFolder(): string {
  const folder = join(root, seatCwd ?? '.');
  mkdirSync(folder, { recursive: true });
  return realpathSync(folder);
}

describe('a restored wrapper seat in another conversation, in its own worktree', () => {
  test('is relaunched once, resuming the proven conversation', async () => {
    seatCwd = '../worker-tree';
    setup();
    record();
    const made = sources({ name: null, session: OTHER_THREAD, screen: CLEAN, cwd: seatFolder() });
    const io = testIo(root, { kind: 'owner' });
    expect(await runUp([], io, made.sources), said(io)).toBe(0);
    // One stop: nothing typed, one SIGTERM to the restored CLI.
    expect(made.trace.typed).toEqual([]);
    expect(made.trace.signals).toEqual(['201:SIGTERM']);
    expect(seatRuns(made.trace)).toHaveLength(1);
    expect(seatRuns(made.trace)[0]?.command).toContain(OTHER_THREAD);
    expect(seatRuns(made.trace)[0]?.command).not.toContain(THREAD);
    expect(made.trace.created).toEqual([]);
    expect(made.trace.closed).toEqual([]);
  });

  test('gets no key when its pane left the worktree between plan and execution', async () => {
    seatCwd = '../worker-tree';
    setup();
    record();
    const folder = seatFolder();
    let planned = false;
    const made = sources({
      name: null,
      session: OTHER_THREAD,
      screen: CLEAN,
      cwd: folder,
      // The plan reads the pane's processes once; every host reading after it sees the pane
      // standing in the root, outside the seat's worktree.
      onProcessRead: () => { planned = true; },
      onAgentsRead: () => { if (planned) cwdNow = root; },
    });
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, made.sources);
    expect(made.trace.typed, said(io)).toEqual([]);
    expect(seatRuns(made.trace)).toEqual([]);
  });

  test('outside its worktree it is not relaunched into the other conversation', async () => {
    seatCwd = '../worker-tree';
    setup();
    record();
    seatFolder();
    const made = sources({ name: null, session: OTHER_THREAD, screen: CLEAN, cwd: root });
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, made.sources);
    expect(seatRuns(made.trace).some((run) => run.command.includes(OTHER_THREAD))).toBe(false);
  });
});

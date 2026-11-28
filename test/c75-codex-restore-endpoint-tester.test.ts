// Independent verification of C7.5 item 11: a restored Codex seat whose managed endpoint died is
// relaunched in its own pane (src/commands/up.ts, src/launch/execute.ts). The Codex binary, the
// endpoint socket, the pid and the clock are synthetic. No live host, CLI, or process signal
// is invoked.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { runUp, type Launch, type UpSources } from '../src/commands/up.ts';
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
const IDLE = readFileSync(new URL('./fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8')
  .replace('gpt-5.6-terra', 'gpt-6.1-sol')
  .replace('GPT-5.6-Terra', 'GPT-6.1-Sol');
const UNSENT = readFileSync(new URL('./fixtures/codex/0.161.0/unsent.txt', import.meta.url), 'utf8');
const LOCKED = readFileSync(new URL('./fixtures/codex/0.167.0/thread-locked.txt', import.meta.url), 'utf8');
/** The pane's own shell at an empty prompt, as it reads once the TUI has exited. */
const SHELL = '~/work/acme main\n❯ ';

let base: string;
let root: string;
let dir: string;
let home: string;
let lobby: string;
let seatCwd: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv(),
  });
}

function teamText(): string {
  return `format: 1
project: acme
coordinator: lead
operator: lead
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
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
${seatCwd === undefined ? '' : `    cwd: ${seatCwd}\n`}`;
}

function ownedUrl(): string {
  const socket = codexEndpointSocket(dir, SESSION, SEAT, BINDING);
  if (socket === null) throw new Error('the fixture state folder is too long for an owned endpoint path');
  return socket.url;
}

function record(opts: { session?: string | null; endpoint?: boolean; stage?: 'ready' | 'launched' } = {}): void {
  const session = opts.session === undefined ? THREAD : opts.session;
  const endpoint = opts.endpoint !== false;
  updateState(dir, (state) => {
    const held = (state.sessions[SESSION] ??= emptySession());
    held.seats[SEAT] = {
      stage: opts.stage ?? 'ready',
      id: HANDLE,
      pane: PANE,
      workspace: SPACE,
      launched: RECORDED,
      ...(session === null ? {} : { agent_session: session }),
      ...(endpoint
        ? {
            presence_binding: BINDING,
            codex_endpoint: { url: ownedUrl(), binding: BINDING, pid: 4242, started_at: NOW.toISOString() },
          }
        : {}),
    };
  });
  registerAgent(home, {
    name: SEAT,
    signing: { model: 'GPT Sol', version: '6.1', role: 'implementer' },
    lab: 'openai',
    cli: 'codex',
    launcher: null,
    launch: 'codex -m gpt-6.1-sol',
    reach: {
      team: teamIdOf(root),
      seat: SEAT,
      session: SESSION,
      pane: PANE,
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
  keys: string[];
  waits: { sockets: string[]; threadId: string }[];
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
  cwd?: string;
  /** The conversation wait's answers, in order; absent: no wait is wired. */
  threadWait?: ({ free: true; waitedMs: number } | { free: false; heldBy: string; waitedMs: number })[];
  /** The shell's screen once the TUI exited. */
  shell?: string;
  /** Runs inside the conversation wait, before it answers: the world changing meanwhile. */
  duringWait?: (world: { rename(name: string): void; setProcess(process: PaneProcesses): void; setShell(text: string): void }) => void;
  /** Successive screens for the pane while the TUI runs; the last one stays. */
  screens?: string[];
  /** The recorded pane and workspace are gone: the seat is launched in a workspace the run creates. */
  gone?: boolean;
  /** The screen at the n-th read of the pane (1-based), or undefined for the scene's own. */
  screenAt?: (read: number) => string | undefined;
};

function sources(scene: Scene = {}): { sources: UpSources; trace: Trace } {
  const trace: Trace = { created: [], closed: [], typed: [], runs: [], renamed: [], managed: [], keys: [], waits: [], signals: [] };
  let exited = false;
  let exitTyped = false;
  let paneReads = 0;
  // After a relaunch the pane shows the fresh TUI's idle prompt.
  let relaunched = false;
  let listedName = scene.name === undefined ? null : scene.name;
  const MADE = 'fixture-pane-made';
  const MADE_SPACE = 'fixture-space-made';
  let made = false;
  const madeState = { process: { shell: 500, foreground: [500] } as PaneProcesses, screen: SHELL, name: null as string | null };
  const agents = (): HerdrAgent[] | null => scene.gone === true
    ? (made ? [{ name: madeState.name, agent: 'codex', pane: MADE, workspace: MADE_SPACE, status: 'idle', cwd: scene.cwd ?? root }] : [])
    : [{
    name: listedName,
    agent: 'codex',
    pane: PANE,
    workspace: SPACE,
    status: scene.status ?? 'idle',
    cwd: scene.cwd ?? root,
    ...(scene.session === null ? {} : { session: scene.session ?? THREAD }),
  }];
  const launch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace(_session, _cwd, label) {
      trace.created.push(label);
      made = true;
      return { pane: MADE, workspace: MADE_SPACE };
    },
    paneRun(_session, pane, command) {
      trace.runs.push({ pane, command });
      exited = false;
      relaunched = true;
      return true;
    },
    typeText(_session, pane, text) {
      trace.typed.push(text);
      if (pane === PANE && text === '/exit') exitTyped = true;
      return true;
    },
    pressEnter: () => {
      // The exit word runs on Enter: the TUI leaves and the shell is back.
      if (exitTyped) { exited = true; exitTyped = false; }
      return true;
    },
    sendKey(_session, pane, key) {
      trace.keys.push(key);
      // The lock screen's own exit key leaves the TUI.
      if (pane === PANE && key === 'q' && scene.screen === LOCKED) exited = true;
      return true;
    },
    ...(scene.threadWait === undefined ? {} : {
      async codexThreadWait(input: { sockets: string[]; threadId: string }) {
        trace.waits.push(input);
        scene.duringWait?.({
          rename: (name) => { listedName = name; madeState.name = name; },
          setProcess: (process) => { scene.process = process; madeState.process = process; },
          setShell: (text) => { scene.shell = text; madeState.screen = text; },
        });
        return scene.threadWait!.shift() ?? { free: true as const, waitedMs: 0 };
      },
    }),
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
    workspacePanes: (_session, workspace) => (workspace === MADE_SPACE && made ? [MADE] : workspace === SPACE && scene.gone !== true ? [PANE] : null),
    paneText: (_session, pane) => {
      if (pane === MADE) return relaunched ? IDLE : madeState.screen;
      paneReads += 1;
      if (scene.screenAt !== undefined && !exited && !relaunched) {
        const at = scene.screenAt(paneReads);
        if (at !== undefined) return at;
      }
      if (relaunched) return IDLE;
      if (exited) return scene.shell ?? SHELL;
      if (scene.screens !== undefined && scene.screens.length > 0) return scene.screens.length > 1 ? scene.screens.shift()! : scene.screens[0]!;
      return scene.screen ?? IDLE;
    },
    foreground: () => (exited ? ['zsh'] : ['codex']),
    processInfo: (_session, pane) => {
      if (pane === MADE) return relaunched ? RESTORED : madeState.process;
      if (pane === PANE && scene.gone === true) return null;
      if (pane === PANE && scene.process !== undefined) return scene.process;
      if (pane === PANE && exited) return { shell: RESTORED.shell, foreground: [RESTORED.shell] };
      return RESTORED;
    },
    // The stop types nothing: it signals the restored pane's own Codex pid (the pane's reading,
    // never the record's pre-restore pids); the host names the seat there only as it lists it.
    // Read without counting the screen reads a scene scripts.
    stopIo: (_session, pane, seat) => {
      let at = 0;
      const paneNow = (): PaneProcesses | null => {
        if (pane === PANE && scene.gone === true) return null;
        if (pane === PANE && scene.process !== undefined) return scene.process;
        if (pane === PANE && exited) return { shell: RESTORED.shell, foreground: [RESTORED.shell] };
        return RESTORED;
      };
      return {
        processes: paneNow,
        startOf: () => null,
        readProcess: (pid) => ({ ppid: pid === paneNow()?.shell ? 1 : paneNow()?.shell ?? 0, name: pid === paneNow()?.shell ? 'zsh' : 'codex' }),
        namedHere: () => (agents() ?? []).some((agent) => agent.pane === pane && agent.name === seat),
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

test('a dead endpoint relaunches the seat in place on a freshly ensured endpoint', async () => {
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
  expect(firstWord(seatRuns(made.trace)[0]?.command ?? '')).toBe('codex');
  expect(seatRuns(made.trace)[0]?.command).toContain(`resume ${THREAD}`);
  expect(seatRuns(made.trace)[0]?.command).toContain(`--remote ${APP_URL}`);
  expect(made.trace.managed).toEqual([{ dir, seat: SEAT }]);
  expect(made.trace.renamed).toEqual([]);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.workspace).toBe(SPACE);
});

test('a name-cleared seat whose endpoint died is relaunched in place without a resume', async () => {
  setup();
  record({ session: null });
  const made = sources({ name: null, session: null });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(made.trace.closed).toEqual([]);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.pane).toBe(PANE);
  expect(firstWord(seatRuns(made.trace)[0]?.command ?? '')).toBe('codex');
  expect(seatRuns(made.trace)[0]?.command).not.toContain('resume');
  expect(seatRuns(made.trace)[0]?.command).toContain(`--remote ${APP_URL}`);
  expect(made.trace.managed).toEqual([{ dir, seat: SEAT }]);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
});

test('an endpoint that will not start leaves the seat out, with no --no-daemon launch', async () => {
  setup();
  record();
  const made = sources({
    name: SEAT,
    managed: { kind: 'unmanaged', why: 'the app-server could not start' },
  });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).not.toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(said(io)).toContain('the managed Codex endpoint was not started: the app-server could not start');
  expect(seatState()?.stage).toBe('launched');
  expect(seatState()?.pane).toBe(PANE);
});

test('a live endpoint is adopted and never relaunched', async () => {
  setup();
  record({ session: null });
  const made = sources({ name: null, session: null, socket: true, alive: true });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(made.trace.renamed).toEqual([{ pane: PANE, name: SEAT }]);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
});

test('an absent endpoint record is relaunched onto a fresh one', async () => {
  setup();
  record({ session: null, endpoint: false });
  const made = sources({ name: null, session: null, socket: true, alive: true });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.command).toContain(`--remote ${APP_URL}`);
  expect(seatRuns(made.trace)[0]?.command).not.toContain('--no-daemon');
  expect(made.trace.managed).toEqual([{ dir, seat: SEAT }]);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
});

test('an unreadable endpoint start is adopted', async () => {
  setup();
  record({ session: null });
  const made = sources({ name: null, session: null, socket: true, alive: true, startOf: null });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.renamed).toEqual([{ pane: PANE, name: SEAT }]);
});

test('a working pane with a dead endpoint is left untouched', async () => {
  setup();
  record();
  const made = sources({ name: SEAT, status: 'working' });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(said(io)).toContain('the process in its pane is working; nothing closed');
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.launched).toEqual(RECORDED);
});

test('unsent text with a dead endpoint is left untouched', async () => {
  setup();
  record();
  const made = sources({ name: SEAT, screen: UNSENT });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(1);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(said(io)).toContain(`the process in its pane holds unsent text; nothing closed (send or clear it there, or run team remove ${SEAT})`);
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.launched).toEqual(RECORDED);
});

test('an exit the pane never answers leaves the record untouched', async () => {
  setup();
  record();
  const made = sources({ name: SEAT, process: RESTORED });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(1);
  // Nothing is typed: SIGTERM, then one SIGKILL to the same pid, and the seat is left.
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM', '201:SIGKILL']);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(said(io)).toContain('the pane was not back at its shell after SIGTERM and SIGKILL to pid 201; left as it is');
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.launched).toEqual(RECORDED);
  expect(seatState()?.codex_endpoint?.url).toBe(ownedUrl());
});

test('a pane named for another seat is left untouched', async () => {
  setup();
  record();
  const made = sources({ name: OTHER });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(1);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(made.trace.renamed).toEqual([]);
  expect(said(io)).toContain(`its pane is named ${OTHER}; team never adopts a pane another seat owns`);
  expect(seatState()?.pane).toBe(PANE);
  expect(seatState()?.launched).toEqual(RECORDED);
});

// The machine restore pass (the daemon's sweep: `restoreMissingOnly`) keeps every live pane as it
// is, but a Codex seat whose managed endpoint died with the machine is relaunched in its own pane:
// a restored TUI otherwise runs its tools on an app-server another Codex process started, which
// places the seat in no pane of its own (2026-11-17 reboot).
const SWEEP = {
  caller: { kind: 'owner' as const },
  lockHeld: true,
  nonInteractive: true,
  restore: true,
  restoreMissingOnly: true,
  expectedSession: SESSION,
};

test('the restore pass relaunches a dead-endpoint Codex seat in its own pane, resuming it', async () => {
  setup();
  record();
  const made = sources({ name: null });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources, SWEEP), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(made.trace.closed).toEqual([]);
  expect(made.trace.created).toEqual([]);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.command).toContain(`resume ${THREAD}`);
  expect(seatRuns(made.trace)[0]?.command).toContain(`--remote ${APP_URL}`);
  expect(made.trace.managed).toEqual([{ dir, seat: SEAT }]);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
});

// The seat's own launch shell, at the birth the launch recorded, with the CLI gone from in front.
const SHELL_BIRTH = NOW.getTime() - 60_000;
function atRecordedShell(birthNow: number): ReturnType<typeof sources> {
  updateState(dir, (state) => {
    const held = state.sessions[SESSION]!.seats[SEAT]!;
    held.pane_shell = RECORDED.shell;
    held.pane_shell_start = SHELL_BIRTH;
  });
  const made = sources({ name: null, process: { shell: RECORDED.shell, foreground: [RECORDED.shell] }, screen: SHELL });
  made.sources.launch!.processStartOf = () => birthNow;
  return made;
}

test('the restore pass does not relaunch a seat whose CLI exited in its recorded shell', async () => {
  setup();
  record();
  const made = atRecordedShell(SHELL_BIRTH);
  const io = testIo(root, { kind: 'owner' });
  await runUp([], io, made.sources, SWEEP);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(made.trace.created).toEqual([]);
  expect(said(io)).toContain(`${SEAT}: left out: its CLI exited in its own pane; a restore does not restart it (team restart ${SEAT})`);
  expect(said(io)).not.toContain(`${SEAT}: ready`);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.launched).toEqual(RECORDED);
});

test('the restore pass still relaunches a restored pane whose shell reuses the recorded pid', async () => {
  setup();
  record();
  // A real reboot: the same pid number, but a shell born after the recorded one.
  const made = atRecordedShell(SHELL_BIRTH + 3_600_000);
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources, SWEEP), said(io)).toBe(0);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(made.trace.created).toEqual([]);
  expect(made.trace.closed).toEqual([]);
});

test('the restore pass leaves a working dead-endpoint pane untouched', async () => {
  setup();
  record();
  const made = sources({ name: null, status: 'working' });
  const io = testIo(root, { kind: 'owner' });
  await runUp([], io, made.sources, SWEEP);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.closed).toEqual([]);
  expect(seatState()?.launched).toEqual(RECORDED);
});

test('the restore pass leaves unsent text in a dead-endpoint pane untouched', async () => {
  setup();
  record();
  const made = sources({ name: null, screen: UNSENT });
  const io = testIo(root, { kind: 'owner' });
  await runUp([], io, made.sources, SWEEP);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(seatState()?.launched).toEqual(RECORDED);
});

test('the restore pass never relaunches a pane named for another seat', async () => {
  setup();
  record();
  const made = sources({ name: OTHER });
  const io = testIo(root, { kind: 'owner' });
  await runUp([], io, made.sources, SWEEP);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.renamed).toEqual([]);
  expect(seatState()?.launched).toEqual(RECORDED);
});

test('the restore pass adopts a seat whose endpoint is still live, with no relaunch', async () => {
  setup();
  record({ session: null });
  const made = sources({ name: null, session: null, socket: true, alive: true });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources, SWEEP), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
  expect(made.trace.renamed).toEqual([{ pane: PANE, name: SEAT }]);
});

// A pane resumed in another conversation of the seat, standing in the seat's own folder: re-tied,
// and the record takes the conversation the pane runs (owner, 2026-11-17).
const OTHER_THREAD = '019a0000-aaaa-7bbb-8ccc-000000000002';

function seatFolder(): string {
  const loaded = loadTeamFile(root, { file: join(dir, 'team.yaml'), home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const seat = loaded.team.seats.find((candidate) => candidate.name === SEAT);
  if (seat === undefined || seat.cwd === '.') throw new Error('the fixture seat has no folder of its own');
  const folder = join(root, seat.cwd);
  mkdirSync(folder, { recursive: true });
  return realpathSync(folder);
}

test('a live-endpoint seat in another conversation, in its own folder, is re-tied to the new conversation', async () => {
  seatCwd = 'worktrees/worker';
  setup();
  record();
  const made = sources({ name: null, session: OTHER_THREAD, socket: true, alive: true, cwd: seatFolder() });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.renamed).toEqual([{ pane: PANE, name: SEAT }]);
  expect(seatState()?.agent_session).toBe(OTHER_THREAD);
  expect(said(io)).toContain(`its conversation moved from ${THREAD} to ${OTHER_THREAD}`);
});

test('the same pane outside the seat\'s folder is not re-tied', async () => {
  seatCwd = 'worktrees/worker';
  setup();
  record();
  seatFolder();
  const made = sources({ name: null, session: OTHER_THREAD, socket: true, alive: true, cwd: root });
  const io = testIo(root, { kind: 'owner' });
  await runUp([], io, made.sources);
  expect(made.trace.renamed).toEqual([]);
  expect(seatState()?.agent_session).toBe(THREAD);
  expect(said(io)).toContain('its pane holds another conversation');
});

test('records naming A and a pane proven in B by its worktree, with a dead endpoint: the relaunch resumes B', async () => {
  seatCwd = '../worker-tree';
  setup();
  record();
  const made = sources({ name: null, session: OTHER_THREAD, cwd: seatFolder() });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.command).toContain(`resume ${OTHER_THREAD}`);
  expect(seatRuns(made.trace)[0]?.command).not.toContain(THREAD);
  expect(seatRuns(made.trace)[0]?.command).toContain(`--remote ${APP_URL}`);
});

test('the restore pass resumes B too', async () => {
  seatCwd = '../worker-tree';
  setup();
  record();
  const made = sources({ name: null, session: OTHER_THREAD, cwd: seatFolder() });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources, SWEEP), said(io)).toBe(0);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.command).toContain(`resume ${OTHER_THREAD}`);
  expect(seatRuns(made.trace)[0]?.command).not.toContain(THREAD);
});

// 17 Nov restart: material's operator had stopped at `launched` before the restart, so the
// unready adoption re-tied it on the strong proof alone and left it on an endpoint whose socket
// was gone (every push leg answered ENOENT). An unready record whose endpoint died is relaunched
// in place like a ready one.
test('an unready record whose endpoint died is relaunched in place, not adopted', async () => {
  setup();
  record({ stage: 'launched' });
  const made = sources({ name: null });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(made.trace.closed).toEqual([]);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.pane).toBe(PANE);
  expect(seatRuns(made.trace)[0]?.command).toContain(`resume ${THREAD}`);
  expect(seatRuns(made.trace)[0]?.command).toContain(`--remote ${APP_URL}`);
  expect(made.trace.managed).toEqual([{ dir, seat: SEAT }]);
  expect(seatState()?.stage).toBe('ready');
  expect(seatState()?.pane).toBe(PANE);
});

test('an unready record on a live endpoint is still adopted where it stands', async () => {
  setup();
  record({ stage: 'launched' });
  const made = sources({ name: null, socket: true, alive: true });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(made.trace.managed).toEqual([]);
});

// 17 Nov: the restored TUI could not open its conversation because another app-server still held
// it ("This conversation is open in another app"). The relaunch leaves that screen by its own
// exit key, waits until no app-server lists the conversation, then resumes it on a fresh endpoint.
test('a lock screen is ended by a signal, never its key, and the resume waits for the conversation to be free', async () => {
  setup();
  record();
  const made = sources({ name: SEAT, screen: LOCKED, threadWait: [{ free: true, waitedMs: 42_000 }] });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.keys).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(made.trace.waits).toHaveLength(1);
  expect(made.trace.waits[0]?.threadId).toBe(THREAD);
  expect(made.trace.waits[0]?.sockets.some((socket) => socket.endsWith('app-server-control.sock'))).toBe(true);
  expect(seatRuns(made.trace)).toHaveLength(1);
  expect(seatRuns(made.trace)[0]?.command).toContain(`resume ${THREAD}`);
  expect(seatRuns(made.trace)[0]?.command).toContain(`--remote ${APP_URL}`);
});

test('a conversation still held past the wait is not resumed into a lock', async () => {
  setup();
  record();
  const made = sources({ name: SEAT, screen: LOCKED, threadWait: [{ free: false, heldBy: '/fixture/shared.sock', waitedMs: 120_000 }] });
  const io = testIo(root, { kind: 'owner' });
  await runUp([], io, made.sources);
  expect(made.trace.keys).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(seatRuns(made.trace)).toEqual([]);
  expect(said(io)).toContain('its conversation is still held by another Codex app-server (/fixture/shared.sock still lists it after 120 s)');
});

test('an idle restored Codex seat is ended by the same signal, with no key and no word typed', async () => {
  setup();
  record();
  const made = sources({ name: SEAT, threadWait: [{ free: true, waitedMs: 0 }] });
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, made.sources), said(io)).toBe(0);
  expect(made.trace.typed).toEqual([]);
  expect(made.trace.signals).toEqual(['201:SIGTERM']);
  expect(made.trace.keys).toEqual([]);
  expect(made.trace.waits).toHaveLength(1);
});

// Review round 6: the wait can last up to two minutes, so the pane is proven again after it,
// immediately before the launch line. Each change below happens inside the wait.
describe('the world changing during the conversation wait', () => {
  const changes: [string, Scene['duringWait']][] = [
    ['the pane is named for another seat', (w) => w.rename(OTHER)],
    ['another program runs in the shell', (w) => w.setProcess({ shell: RESTORED.shell, foreground: [RESTORED.shell, 777] })],
    ['a line is typed at the shell prompt', (w) => w.setShell('~/work/acme main\n❯ echo hello')],
  ];
  for (const [name, change] of changes) {
    test(`${name}: nothing is launched`, async () => {
      setup();
      record();
      const made = sources({ name: SEAT, threadWait: [{ free: true, waitedMs: 60_000 }], duringWait: change });
      const io = testIo(root, { kind: 'owner' });
      await runUp([], io, made.sources);
      expect(made.trace.waits).toHaveLength(1);
      expect(seatRuns(made.trace)).toEqual([]);
      expect(said(io)).toContain('after the wait for its conversation; nothing launched');
    });
  }

  test('the run closing during the wait launches nothing', async () => {
    setup();
    record();
    let closing = false;
    const made = sources({ name: SEAT, threadWait: [{ free: true, waitedMs: 60_000 }], duringWait: () => { closing = true; } });
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, made.sources, { isClosing: () => closing });
    expect(made.trace.waits).toHaveLength(1);
    expect(seatRuns(made.trace)).toEqual([]);
  });
});

// Review round 6: only the exact lock frame takes the lock key. A frame that quotes the lock words
// in a dialog or above a live composer, or a lock frame that turns into a draft before the key,
// gets nothing.
describe('the lock key needs the exact lock frame', () => {
  const lockRows = LOCKED.split('\n').filter((row) => row.trim() !== '').slice(-4).join('\n');
  const QUESTION = readFileSync(new URL('./fixtures/codex/0.167.0/question.txt', import.meta.url), 'utf8');
  const UNSENT_167 = readFileSync(new URL('./fixtures/codex/0.167.0/unsent.txt', import.meta.url), 'utf8');
  const frames: [string, string][] = [
    ['the lock rows quoted above a dialog', `${lockRows}\n${QUESTION}`],
    ['the lock rows quoted above a live composer with a draft', `${lockRows}\n${UNSENT_167}`],
  ];
  for (const [name, screen] of frames) {
    test(`${name}: no lock key`, async () => {
      setup();
      record();
      const made = sources({ name: SEAT, screen, threadWait: [{ free: true, waitedMs: 0 }] });
      const io = testIo(root, { kind: 'owner' });
      await runUp([], io, made.sources);
      expect(made.trace.keys).toEqual([]);
      expect(seatRuns(made.trace)).toEqual([]);
    });
  }

  test('a lock frame that becomes a draft before the key gets nothing', async () => {
    setup();
    record();
    const draft = `${LOCKED}\n› half a sentence`;
    // The seventh read of the pane is the fresh frame taken immediately before the key (counted
    // on the scene above): the plan and every earlier executor reading see the lock frame.
    const made = sources({ name: SEAT, screen: LOCKED, screenAt: (read) => (read >= 7 ? draft : undefined), threadWait: [{ free: true, waitedMs: 0 }] });
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, made.sources);
    expect(made.trace.keys).toEqual([]);
    expect(made.trace.signals).toEqual([]);
    expect(seatRuns(made.trace)).toEqual([]);
    expect(said(io)).toContain('its screen or its process changed before the stop; nothing was signalled');
  });
});

// Review round 7: the post-wait proof covers a pane the run itself created, not only a recorded one.
describe('a seat launched in a workspace the run creates, resuming its conversation', () => {
  test('nothing changes during the wait: it is launched there, resumed', async () => {
    setup();
    record();
    const made = sources({ gone: true, threadWait: [{ free: true, waitedMs: 30_000 }] });
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, made.sources);
    expect(made.trace.waits).toHaveLength(1);
    const runs = made.trace.runs.filter((run) => run.pane === 'fixture-pane-made');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.command).toContain(`resume ${THREAD}`);
  });

  const changes: [string, Scene['duringWait']][] = [
    ['the new pane is named for another seat', (w) => w.rename(OTHER)],
    ['another program starts in the new shell', (w) => w.setProcess({ shell: 500, foreground: [500, 777] })],
    ['a line is typed at the new shell prompt', (w) => w.setShell('~/work/acme main\n❯ echo hello')],
  ];
  for (const [name, change] of changes) {
    test(`${name}: nothing is launched`, async () => {
      setup();
      record();
      const made = sources({ gone: true, threadWait: [{ free: true, waitedMs: 30_000 }], duringWait: change });
      const io = testIo(root, { kind: 'owner' });
      await runUp([], io, made.sources);
      expect(made.trace.waits).toHaveLength(1);
      expect(made.trace.runs.filter((run) => run.pane === 'fixture-pane-made')).toEqual([]);
      expect(said(io)).toContain('after the wait for its conversation; nothing launched');
    });
  }

  // A reading that settles a moment later — a process beside the shell that ends, or a process
  // read the host could not give — is taken again before the seat is left out: one reading after
  // the wait left a restarted seat out whose new pane was a bare shell an instant later.
  const settling: [string, () => { shell: number; foreground: number[] }][] = [
    ['a process beside the new shell that ends', () => ({ shell: 500, foreground: [500, 777] })],
    ['a process read the host could not give', () => ({ shell: 500, foreground: [] })],
  ];
  for (const [name, first] of settling) {
    test(`${name}: read again, then launched there, resumed`, async () => {
      setup();
      record();
      let reads = 0;
      const settled = { shell: 500, foreground: [500] };
      const flaky = {
        get shell() { return 500; },
        get foreground() { reads += 1; return reads <= 3 ? first().foreground : settled.foreground; },
      };
      const made = sources({ gone: true, threadWait: [{ free: true, waitedMs: 30_000 }], duringWait: (w) => w.setProcess(flaky) });
      const io = testIo(root, { kind: 'owner' });
      await runUp([], io, made.sources);
      const runs = made.trace.runs.filter((run) => run.pane === 'fixture-pane-made');
      expect(runs, said(io)).toHaveLength(1);
      expect(runs[0]?.command).toContain(`resume ${THREAD}`);
      expect(said(io)).not.toContain('after the wait for its conversation');
    });
  }
});

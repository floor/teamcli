import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { stateOf, type DownLaunch } from '../src/commands/down.ts';
import { stopRunning, type RemoveSources } from '../src/commands/remove.ts';
import { restartDraftPath, runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import type { CodexEndpointRecord } from '../src/daemon/presence/endpoint-record.ts';
import { setHerdrRun } from '../src/herdr.ts';
import {
  endpointSocketOf,
  ensureCodexEndpoint,
  stopRecordedCodexEndpoint,
  stopSeatCodexEndpoint,
} from '../src/launch/codex-endpoint.ts';
import { downPlan, type Step } from '../src/launch/plan.ts';
import { signalProblem, type GuardReads, type GuardSeat } from '../src/launch/stop-guard.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { captureDraft } from '../src/send/deliver.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { boxUnderDeadConnection, readScreen } from '../src/watch/screen.ts';
import { testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-12-13T05:00:00Z');
const NOTE = 'keep this unsent note for later';
const BINDING = 'prs_a11ce0000001';
const STARTED_AT = '2026-12-13T04:00:00.000Z';
const SHELL_PROMPT = '~/worktrees/worker @main\n❯\n';
const MUTATING = new Set(['send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start', 'delete', 'rename', 'signal', 'run']);

const dirs: string[] = [];
const servers: Server[] = [];

beforeEach(() => {
  setHerdrRun((args) => {
    if (args.some((arg) => MUTATING.has(arg))) throw new Error('a live terminal host was called');
    if (args[0] === 'session' && args[1] === 'list') return { sessions: [] };
    if (args.includes('list')) return [];
    return [];
  });
});

afterEach(() => {
  setHerdrRun(null);
  for (const server of servers.splice(0)) server.close();
  for (const name of ['e', 'g', 'l']) rmSync(join(tmpdir(), name), { recursive: true, force: true });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/reconnect-failed.txt'), 'utf8');
const DRAFT_FRAME = FRAME.replace('› Ask Codex to do anything', `› ${NOTE}`);
const PERMISSION_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.167.0/permission.txt'), 'utf8');
const UNSENT_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/unsent.txt'), 'utf8');
const IDLE_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/idle-hint.txt'), 'utf8');

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function draftMatches(frame: string, text: string): boolean {
  const held = captureDraft('codex', frame);
  return 'text' in held && held.text === text;
}

function nearMiss(frame: string, timeoutLine: string, relaunchLine: string): string {
  return frame.split('\n').map((line) => {
    if (line.includes('timed out while connecting')) return timeoutLine;
    if (line.includes('then relaunch')) return relaunchLine;
    if (line.includes('Ask Codex to do anything')) return `› ${NOTE}`;
    return line;
  }).join('\n');
}

const SEAT: GuardSeat = { seat: 'worker', cli: 'codex', pane: 'pane-worker', workspace: 'ws-worker' };

function reads(frame: string, status = 'idle'): GuardReads {
  const agent = {
    name: 'worker',
    agent: 'codex',
    pane: 'pane-worker',
    workspace: 'ws-worker',
    status,
    cwd: '/work',
    session: '11111111-2222-4333-8444-555555555555',
  };
  return {
    agents: () => [agent],
    screen: () => frame,
    status: () => status,
    foregroundCwd: () => '/work',
  };
}

function endSteps(steps: readonly Step[]): Step[] {
  return steps.filter((step) => step.do?.do === 'end');
}

function makeIo(cwd: string, caller: Caller, env: Record<string, string>) {
  const io = testIo(cwd, caller);
  io.env = { ...io.env, ...env };
  return io;
}

function scene() {
  const base = scratch('codex-dead-ind-');
  const root = join(base, 'acme');
  const workerCwd = join(base, 'worktrees', 'worker');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(workerCwd, { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
  - ${workerCwd}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: worker
    role: builder
    cli: codex
    vendor: synthetic
    model: GPT Sol
    version: "6.1"
    cwd: ../worktrees/worker
    launch: codex -m gpt-6.1-sol
`);
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    sess.seats.worker = {
      stage: 'ready',
      pane: 'pane-worker',
      workspace: 'ws-worker',
      start_cwd: workerCwd,
      agent_session: '11111111-2222-4333-8444-555555555555',
      launched: { shell: 100, cli: [200] },
    };
  });
  const tid = teamIdOf(root);
  registerAgent(home, {
    name: 'worker',
    signing: { model: 'GPT Sol', version: '6.1', role: 'builder' },
    lab: 'synthetic',
    cli: 'codex',
    launcher: null,
    launch: 'codex -m gpt-6.1-sol',
    mcp: [],
    skills: [],
    reach: { team: tid, seat: 'worker', session: 'acme', pane: 'pane-worker', address: null, agent_session: '11111111-2222-4333-8444-555555555555' },
    lifecycle: 'running',
    by: 'test',
  });
  upsertTeam(home, tid, { root, project: 'acme', session: 'acme', lobby });
  return { base, root, workerCwd, home, lobby };
}

function sourcesFor(
  w: ReturnType<typeof scene>,
  opts: {
    frame: string;
    status: string;
    signals: string[];
    onLaunch: (cmd: string) => void;
    beforeSignal?: () => void;
    pasted?: string[];
  },
): RestartSources {
  let ended = false;
  let relaunched = false;
  let activePane = 'pane-worker';
  let activeWorkspace = 'ws-worker';
  const currentFrame = () => {
    if (relaunched) {
      if (opts.pasted && opts.pasted.length > 0) {
        const plain = opts.pasted[opts.pasted.length - 1]!.replace(/\x1b\[20[01]~/g, '');
        return IDLE_FRAME.replace('› Ask Codex to do anything', `› ${plain}`);
      }
      return IDLE_FRAME;
    }
    return ended ? SHELL_PROMPT : opts.frame;
  };
  const inner = stopIoFor(join(w.root, '.agents'), {
    running: () => !ended,
    end: () => { ended = true; },
    signals: opts.signals,
  }, 'codex');
  return {
    now: () => NOW,
    home: w.home,
    alive: () => false,
    sessionRunning: () => true,
    sessionState: () => 'running',
    workspaces: () => [{ id: activeWorkspace, label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
    agents: () => (ended && !relaunched
      ? []
      : [{
          name: 'worker',
          agent: 'codex',
          pane: activePane,
          workspace: activeWorkspace,
          status: relaunched ? 'idle' : opts.status,
          cwd: w.workerCwd,
          session: '11111111-2222-4333-8444-555555555555',
        }]),
    screen: (_s, _p, cli) => readScreen(cli, currentFrame(), { cwd: w.workerCwd, home: w.home }),
    screenText: () => currentFrame(),
    status: () => (relaunched ? 'idle' : opts.status),
    foregroundCwd: () => w.workerCwd,
    foreground: () => (ended && !relaunched ? ['zsh'] : ['codex']),
    shellBack: () => (ended && !relaunched),
    processes: () => ({ shell: 100, foreground: ended && !relaunched ? [100] : [200] }),
    standing: () => ({ kind: 'none' }),
    doctor: {
      home: w.home,
      now: () => NOW,
      which: () => '/usr/bin/fake-codex',
      version: () => 'codex-cli 0.167.0',
      loggedIn: () => true,
      herdrVersion: () => '0.9.5',
      sessionRunning: () => true,
      sessionState: () => 'running',
      agents: () => [],
    } as never,
    launch: {
      typeText: () => true,
      sendKey: () => true,
      pressEnter: () => true,
      agentPanes: () => (ended && !relaunched ? [] : ['pane-worker']),
      closeWorkspace: () => true,
      stopSession: () => true,
      deleteSession: () => true,
      kill: () => true,
      stopIo: (session, pane, seat) => {
        const io = inner(session, pane, seat);
        return {
          ...io,
          signal(pid, signal) {
            opts.beforeSignal?.();
            return io.signal(pid, signal);
          },
        };
      },
      sleep: async () => {},
      now: () => NOW,
    } as DownLaunch,
    upLaunch: {
      sessionRunning: () => true,
      agents: () => (relaunched
        ? [{ name: 'worker', agent: 'codex', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: w.workerCwd, session: '11111111-2222-4333-8444-555555555555' }]
        : []),
      agentList: () => (relaunched
        ? [{ name: 'worker', agent: 'codex', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: w.workerCwd, session: '11111111-2222-4333-8444-555555555555' }]
        : []),
      agentPanes: () => (relaunched ? [activePane] : []),
      workspaceList: () => [{ id: activeWorkspace, label: 'worker' }],
      workspacePanes: () => [activePane],
      paneText: () => currentFrame(),
      paneRun: (_s: string, pane: string, cmd: string) => { activePane = pane; opts.onLaunch(cmd); relaunched = true; return true; },
      agentStatus: () => (relaunched ? 'idle' : opts.status),
      typeText: (_s: string, _p: string, text: string) => { opts.pasted?.push(text); return true; },
      createWorkspace: () => { activeWorkspace = 'ws-new'; activePane = 'pane-new'; return { workspace: 'ws-new', pane: 'pane-new' }; },
      closeWorkspace: () => true,
      renameAgent: () => ({ ok: true }),
      rename: () => ({ ok: true }),
      processInfo: () => ({ shell: 100, foreground: relaunched ? [200] : [100] }),
      paneCwd: () => w.workerCwd,
      registerInbox: () => ({ ok: true }),
      screen: () => readScreen('codex', currentFrame(), { cwd: w.workerCwd, home: w.home }),
      status: () => (relaunched ? 'idle' : 'unknown'),
      foreground: () => (relaunched ? ['codex'] : ['zsh']),
      sleep: async () => {},
      now: () => NOW,
    } as unknown as Launch,
  };
}

function endpointDir(rootName: string) {
  const base = scratch('codex-ep-ind-');
  const stateDir = join(base, '.agents');
  mkdirSync(stateDir, { recursive: true });
  // The seat temp folder already uses most of the 100-byte socket limit, so this
  // runtime folder is a single character there. A longer folder cannot be bound.
  const runtimeRoot = join(tmpdir(), rootName);
  rmSync(runtimeRoot, { recursive: true, force: true });
  return { base, stateDir, runtimeRoot };
}

function remember(stateDir: string, record: CodexEndpointRecord): void {
  updateState(stateDir, (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.worker = { stage: 'ready', presence_binding: BINDING, codex_endpoint: record };
  });
}

function listenAt(path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const server = createServer();
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve());
  });
}

describe('dead-connection stop guard', () => {
  test('stateOf calls the captured dead-connection screen blocked', () => {
    const screen = readScreen('codex', FRAME);
    expect(screen.kind).toBe('dead connection');
    expect(stateOf('idle', screen, 'codex')).toBe('blocked');
    expect(stateOf('done', screen, 'codex')).toBe('blocked');
    expect(stateOf('idle', screen, 'codex')).not.toBe('free');
  });

  test('the exact dead-connection frame is admitted only when the box is empty or the saved draft matches', () => {
    expect(signalProblem('SIGTERM', SEAT, reads(FRAME))).toContain('dead connection');
    expect(signalProblem('SIGTERM', SEAT, { ...reads(FRAME), allowDeadConnection: true })).toBeNull();
    expect(signalProblem('SIGTERM', SEAT, { ...reads(DRAFT_FRAME), allowDeadConnection: true })).toContain('unsent');
    expect(signalProblem('SIGTERM', SEAT, {
      ...reads(DRAFT_FRAME),
      allowDeadConnection: true,
      savedDraft: (frame) => draftMatches(frame, NOTE),
    })).toBeNull();
    expect(signalProblem('SIGTERM', SEAT, {
      ...reads(DRAFT_FRAME),
      allowDeadConnection: true,
      savedDraft: (frame) => draftMatches(frame, 'some other note'),
    })).toContain('unsent');
    expect(signalProblem('SIGKILL', SEAT, {
      ...reads(DRAFT_FRAME),
      allowDeadConnection: true,
      savedDraft: (frame) => draftMatches(frame, NOTE),
    })).toContain('unsent');
    expect(signalProblem('SIGTERM', SEAT, {
      ...reads(FRAME, 'working'),
      allowDeadConnection: true,
    })).toContain('working');
  });

  test('explicit restart writes the composer draft and it matches before SIGTERM', async () => {
    const w = scene();
    const signals: string[] = [];
    const pasted: string[] = [];
    let draftAtSignal: string | null = null;
    const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
    const code = await runRestart(['worker'], io, sourcesFor(w, {
      frame: DRAFT_FRAME,
      status: 'idle',
      signals,
      pasted,
      onLaunch: () => {},
      beforeSignal: () => {
        draftAtSignal = readFileSync(restartDraftPath(join(w.root, '.agents'), 'acme', 'worker'), 'utf8');
      },
    }));
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(draftAtSignal as string | null).toBe(NOTE);
    expect(signals).toEqual(['200:SIGTERM']);
    expect(pasted.some((text) => text.includes(NOTE))).toBe(true);
  });

  test('down, remove and up do not gain the dead-connection stop', async () => {
    const screen = readScreen('codex', DRAFT_FRAME);
    const where = stateOf('idle', screen, 'codex');
    expect(where).toBe('blocked');
    const steps = downPlan({
      session: 'acme',
      seats: [{ name: 'worker', cli: 'codex', pane: 'pane-worker', workspace: 'ws-worker', state: where }],
      extra: 0,
      watchPid: null,
      keep: [],
    });
    expect(endSteps(steps)).toEqual([]);
    expect(steps.some((step) => step.kind === 'skip' && step.text.includes('blocked'))).toBe(true);

    const w = scene();
    const signals: string[] = [];
    const sources = {
      sessionRunning: () => true,
      agents: () => [{
        name: 'worker', agent: 'codex', pane: 'pane-worker', workspace: 'ws-worker',
        status: 'idle', cwd: w.workerCwd, session: '11111111-2222-4333-8444-555555555555',
      }],
      alive: () => false,
      screen: () => screen,
      screenText: () => DRAFT_FRAME,
      status: () => 'idle',
      foreground: () => ['codex'],
      foregroundCwd: () => w.workerCwd,
      now: () => NOW,
      home: w.home,
      launch: {
        typeText: () => false,
        sendKey: () => false,
        pressEnter: () => false,
        agentPanes: () => ['pane-worker'],
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        stopIo: stopIoFor(join(w.root, '.agents'), { running: () => true, end: () => {}, signals }, 'codex'),
        sleep: async () => {},
        now: () => NOW,
      },
    } as RemoveSources;
    const stopped = await stopRunning({
      io: makeIo(w.root, { kind: 'owner' }, { HOME: w.home }),
      dir: join(w.root, '.agents'),
      session: 'acme',
      seat: { name: 'worker', cli: 'codex', pane: 'pane-worker', workspace: 'ws-worker', state: where },
      abandon: false,
      sources,
      logCommand: 'remove',
      caller: 'owner',
    });
    expect(stopped).toBe(false);
    expect(signals).toEqual([]);
    expect(existsSync(restartDraftPath(join(w.root, '.agents'), 'acme', 'worker'))).toBe(false);

    const commands = join(import.meta.dir, '../src/commands');
    expect(readFileSync(join(commands, 'down.ts'), 'utf8').includes('allowDeadConnection')).toBe(false);
    expect(readFileSync(join(commands, 'up.ts'), 'utf8').includes('allowDeadConnection')).toBe(false);
    const removeSrc = readFileSync(join(commands, 'remove.ts'), 'utf8');
    const call = removeSrc.slice(removeSrc.indexOf("logCommand: 'remove'"), removeSrc.indexOf('keep: args.flags.has'));
    expect(call.includes('allowDeadConnection')).toBe(false);
  });

  test('a different footer and a partial dead-connection line are refused', () => {
    const footer = nearMiss(FRAME, 'press q to leave', 'status: still trying');
    const partial = nearMiss(
      FRAME,
      '■ Automatic reconnect timed out',
      '• Reconnect failed — check the endpoint',
    );
    for (const frame of [footer, partial]) {
      expect(frame).toContain(NOTE);
      expect(readScreen('codex', frame).kind).not.toBe('dead connection');
      const problem = signalProblem('SIGTERM', SEAT, { ...reads(frame), allowDeadConnection: true });
      expect(problem).not.toBeNull();
    }
  });

  test('another screen that holds box text stays refused', () => {
    expect(readScreen('codex', UNSENT_FRAME).kind).not.toBe('dead connection');
    expect(signalProblem('SIGTERM', SEAT, { ...reads(UNSENT_FRAME), allowDeadConnection: true })).toContain('unsent');
  });

  test('a permission prompt is not admitted by the dead-connection flag', () => {
    expect(readScreen('codex', PERMISSION_FRAME).kind).toBe('permission');
    const blocked = reads(PERMISSION_FRAME, 'blocked');
    expect(signalProblem('SIGTERM', SEAT, blocked)).not.toBeNull();
    expect(signalProblem('SIGTERM', SEAT, { ...blocked, allowDeadConnection: true })).not.toBeNull();
    expect(signalProblem('SIGTERM', SEAT, { ...blocked, allowPermissionPrompt: true })).toBeNull();
    expect(signalProblem('SIGTERM', SEAT, { ...blocked, allowPermissionPrompt: true, allowDeadConnection: true })).toBeNull();
  });
});

describe('recorded endpoint stop', () => {
  test('a gone socket and a dead pid are cleared, then a fresh app-server is started', async () => {
    const { stateDir, runtimeRoot } = endpointDir('g');
    const sock = endpointSocketOf(stateDir, 'acme', 'worker', BINDING, runtimeRoot);
    expect(sock.kind, sock.kind === 'none' ? sock.why : '').toBe('ok');
    if (sock.kind !== 'ok') return;
    const record: CodexEndpointRecord = { url: sock.url, binding: BINDING, pid: 999991, started_at: STARTED_AT };
    remember(stateDir, record);
    const signalled: number[] = [];
    const cleared = stopSeatCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker' },
      { runtimeRoot, alive: () => false, terminate: (pid) => { signalled.push(pid); } },
    );
    expect(cleared).toEqual({ stopped: true });
    expect(signalled).toEqual([]);
    expect(readState(stateDir).sessions.acme?.seats.worker?.codex_endpoint).toBeUndefined();
    expect(readState(stateDir).sessions.acme?.seats.worker?.presence_binding).toBe(BINDING);

    let spawned = '';
    const live = new Set<string>();
    const started = await ensureCodexEndpoint({
      dir: stateDir,
      session: 'acme',
      seat: 'worker',
      deps: {
        runtimeRoot,
        alive: (pid) => pid === 4242,
        commandOf: (pid) => (pid === 4242 ? `codex app-server --listen ${sock.url}` : null),
        startOf: () => Date.parse(STARTED_AT),
        isSocket: (path) => live.has(path),
        spawn: ({ url }) => {
          spawned = url;
          mkdirSync(dirname(sock.path), { recursive: true, mode: 0o700 });
          writeFileSync(sock.path, '');
          live.add(sock.path);
          return { pid: 4242 };
        },
        sleep: async () => {},
      },
    });
    expect(started.kind, started.kind === 'unmanaged' ? started.why : '').toBe('up');
    expect(spawned).toBe(sock.url);
    if (started.kind === 'up') expect(started.started).toBe(true);
  });

  test('a live unproven pid with a missing socket is never signalled', () => {
    const { stateDir, runtimeRoot } = endpointDir('e');
    mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    const sock = endpointSocketOf(stateDir, 'acme', 'worker', BINDING, runtimeRoot);
    expect(sock.kind, sock.kind === 'none' ? sock.why : '').toBe('ok');
    if (sock.kind !== 'ok') return;
    mkdirSync(dirname(sock.path), { recursive: true, mode: 0o700 });
    expect(existsSync(sock.path)).toBe(false);
    expect(lstatSync(dirname(sock.path)).isDirectory()).toBe(true);
    const record: CodexEndpointRecord = { url: sock.url, binding: BINDING, pid: 515151, started_at: STARTED_AT };
    const signalled: number[] = [];
    const res = stopRecordedCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker', record },
      {
        runtimeRoot,
        alive: () => true,
        commandOf: () => 'zsh',
        startOf: () => Date.parse(STARTED_AT),
        terminate: (pid) => { signalled.push(pid); },
      },
    );
    expect(signalled).toEqual([]);
    expect(res.stopped).toBe(false);
    expect(res.why ?? '').toContain('not signalled');
  });

  test('a proven live pid is stopped once when its socket is gone, and the record is cleared', () => {
    const { stateDir, runtimeRoot } = endpointDir('e');
    mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    const sock = endpointSocketOf(stateDir, 'acme', 'worker', BINDING, runtimeRoot);
    expect(sock.kind, sock.kind === 'none' ? sock.why : '').toBe('ok');
    if (sock.kind !== 'ok') return;
    mkdirSync(dirname(sock.path), { recursive: true, mode: 0o700 });
    expect(existsSync(sock.path)).toBe(false);
    const record: CodexEndpointRecord = { url: sock.url, binding: BINDING, pid: 515152, started_at: STARTED_AT };
    remember(stateDir, record);
    const signalled: number[] = [];
    const res = stopSeatCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker' },
      {
        runtimeRoot,
        alive: () => true,
        commandOf: () => `codex app-server --listen ${sock.url}`,
        startOf: () => Date.parse(STARTED_AT),
        terminate: (pid) => { signalled.push(pid); },
      },
    );
    expect(signalled).toEqual([515152]);
    expect(res.stopped).toBe(true);
    expect(readState(stateDir).sessions.acme?.seats.worker?.codex_endpoint).toBeUndefined();
    expect(existsSync(sock.path)).toBe(false);
  });

  test('a socket that is present is removed when its pid is dead, and the pid is not signalled', async () => {
    const { stateDir, runtimeRoot } = endpointDir('e');
    mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    const sock = endpointSocketOf(stateDir, 'acme', 'worker', BINDING, runtimeRoot);
    expect(sock.kind, sock.kind === 'none' ? sock.why : '').toBe('ok');
    if (sock.kind !== 'ok') return;
    await listenAt(sock.path);
    expect(lstatSync(sock.path).isSocket()).toBe(true);
    const record: CodexEndpointRecord = { url: sock.url, binding: BINDING, pid: 515153, started_at: STARTED_AT };
    remember(stateDir, record);
    const signalled: number[] = [];
    const res = stopSeatCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker' },
      { runtimeRoot, alive: () => false, terminate: (pid) => { signalled.push(pid); } },
    );
    expect(signalled).toEqual([]);
    expect(res.stopped).toBe(true);
    expect(existsSync(sock.path)).toBe(false);
    expect(readState(stateDir).sessions.acme?.seats.worker?.codex_endpoint).toBeUndefined();
  });

  test('a symlinked endpoint folder is left in place and its pid is not signalled', () => {
    const { stateDir, base, runtimeRoot } = endpointDir('l');
    const real = join(base, 'real-runtime');
    mkdirSync(real, { mode: 0o700 });
    const marker = join(real, 'marker');
    writeFileSync(marker, 'keep');
    symlinkSync(real, runtimeRoot);
    const sock = endpointSocketOf(stateDir, 'acme', 'worker', BINDING, runtimeRoot);
    expect(sock.kind, sock.kind === 'none' ? sock.why : '').toBe('ok');
    if (sock.kind !== 'ok') return;
    let seatMarker = marker;
    if (!sock.runtime) {
      const seatDir = dirname(sock.path);
      const realSeat = join(dirname(seatDir), 'seat-real');
      mkdirSync(dirname(seatDir), { recursive: true, mode: 0o700 });
      mkdirSync(realSeat, { mode: 0o700 });
      seatMarker = join(realSeat, 'marker');
      writeFileSync(seatMarker, 'keep');
      symlinkSync(realSeat, seatDir);
    }
    expect(lstatSync(dirname(sock.path)).isSymbolicLink()).toBe(true);
    const record: CodexEndpointRecord = { url: sock.url, binding: BINDING, pid: 515154, started_at: STARTED_AT };
    const signalled: number[] = [];
    const res = stopRecordedCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker', record },
      { runtimeRoot, alive: () => false, terminate: (pid) => { signalled.push(pid); } },
    );
    expect(signalled).toEqual([]);
    expect(res.stopped).toBe(false);
    expect(res.why ?? '').toContain('not a plain directory');
    expect(readFileSync(seatMarker, 'utf8')).toBe('keep');
  });
});

describe('shell exit after relaunch', () => {
  test('an immediate shell exit is reported and only the app-server this launch started is stopped', async () => {
    const w = scene();
    const signals: string[] = [];
    const startedUrl = 'unix:///independent/new-app-server.sock';
    const olderUrl = 'unix:///independent/older-app-server.sock';
    const stops: string[] = [];
    let clock = NOW.getTime();
    let ended = false;
    let launchedCmd = '';
    updateState(join(w.root, '.agents'), (s) => {
      const seat = s.sessions.acme?.seats.worker;
      if (seat) {
        seat.presence_binding = BINDING;
        seat.codex_endpoint = { url: olderUrl, binding: BINDING, pid: 616161, started_at: STARTED_AT };
      }
    });
    const sources: RestartSources = {
      now: () => new Date(clock),
      home: w.home,
      alive: () => false,
      sessionRunning: () => true,
      sessionState: () => 'running',
      workspaces: () => [{ id: 'ws-worker', label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
      agents: () => (ended
        ? []
        : [{
            name: 'worker',
            agent: 'codex',
            pane: 'pane-worker',
            workspace: 'ws-worker',
            status: 'idle',
            cwd: w.workerCwd,
            session: '11111111-2222-4333-8444-555555555555',
          }]),
      screen: (_s, _p, cli) => readScreen(cli, ended ? SHELL_PROMPT : FRAME, { cwd: w.workerCwd, home: w.home }),
      screenText: () => (ended ? SHELL_PROMPT : FRAME),
      status: () => 'idle',
      foregroundCwd: () => w.workerCwd,
      foreground: () => (ended ? ['zsh'] : ['codex']),
      shellBack: () => ended,
      processes: () => ({ shell: 100, foreground: ended ? [100] : [200] }),
      standing: () => ({ kind: 'none' }),
      doctor: {
        home: w.home,
        now: () => new Date(clock),
        which: () => '/usr/bin/fake-codex',
        version: () => 'codex-cli 0.167.0',
        loggedIn: () => true,
        herdrVersion: () => '0.9.5',
        sessionRunning: () => true,
        sessionState: () => 'running',
        agents: () => [],
      } as never,
      launch: {
        typeText: () => false,
        sendKey: () => false,
        pressEnter: () => false,
        agentPanes: () => (ended ? [] : ['pane-worker']),
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        stopIo: stopIoFor(join(w.root, '.agents'), {
          running: () => !ended,
          end: () => { ended = true; },
          signals,
        }, 'codex'),
        sleep: async () => { clock += 5000; },
        now: () => new Date(clock),
      } as DownLaunch,
      upLaunch: {
        sessionRunning: () => true,
        agents: () => [],
        agentList: () => [],
        agentPanes: () => [],
        workspaceList: () => [{ id: 'ws-worker', label: 'worker' }],
        workspacePanes: () => ['pane-worker'],
        paneText: () => (launchedCmd ? `~/worktrees/worker @main\n❯ ${launchedCmd}\n\n${SHELL_PROMPT}` : SHELL_PROMPT),
        paneRun: (_s: string, _pane: string, cmd: string) => { launchedCmd = cmd; return true; },
        createWorkspace: () => ({ workspace: 'ws-new', pane: 'pane-new' }),
        closeWorkspace: () => true,
        renameAgent: () => ({ ok: true }),
        rename: () => ({ ok: true }),
        processInfo: () => ({ shell: 100, foreground: [100] }),
        paneCwd: () => w.workerCwd,
        foregroundCwd: () => w.workerCwd,
        registerInbox: () => ({ ok: true }),
        screen: () => readScreen('codex', SHELL_PROMPT, { cwd: w.workerCwd, home: w.home }),
        status: () => 'unknown',
        foreground: () => ['zsh'],
        shellBack: () => true,
        codexEndpoint: {
          managed: async () => ({ kind: 'up' as const, url: startedUrl, started: true }),
          stop: (ep: { expectedUrl?: string }) => {
            stops.push(ep.expectedUrl ?? '');
            return { stopped: true };
          },
          preflight: () => null,
        },
        sleep: async () => { clock += 5000; },
        now: () => clock,
      } as unknown as Launch,
    };
    const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
    const code = await runRestart(['worker'], io, sources);
    expect(code, `${io.out}\n${io.err}`).not.toBe(0);
    expect(`${io.out}\n${io.err}`).toContain('the CLI exited to the shell');
    expect(stops).toEqual([startedUrl]);
    expect(stops.includes(olderUrl)).toBe(false);
    expect(launchedCmd).toContain('--remote');
  });
});

describe('styled placeholder and quit footer on a dead connection', () => {
  const nonDim = FRAME.replace(
    '› Ask Codex to do anything',
    '\x1b[0m› Ask Codex to do anything\x1b[0m',
  );
  const dim = FRAME.replace(
    '› Ask Codex to do anything',
    '\x1b[0m› \x1b[2mAsk Codex to do anything\x1b[0m',
  );
  const missingFooter = [
    '■ Automatic reconnect timed out while connecting to the server.',
    '',
    '› first draft row',
    '  SECOND DRAFT ROW',
    '',
  ].join('\n');
  const replacedFooter = FRAME.replace(
    '› Ask Codex to do anything\n\n  ^c quit',
    '› first draft row\n  SECOND DRAFT ROW',
  );

  async function closeWithoutSavedDraft(frame: string): Promise<{ stopped: boolean; signals: string[]; out: string }> {
    const w = scene();
    const signals: string[] = [];
    const sources = {
      sessionRunning: () => true,
      agents: () => [{
        name: 'worker', agent: 'codex', pane: 'pane-worker', workspace: 'ws-worker',
        status: 'idle', cwd: w.workerCwd, session: '11111111-2222-4333-8444-555555555555',
      }],
      alive: () => false,
      screen: () => readScreen('codex', frame),
      screenText: () => frame,
      status: () => 'idle',
      foreground: () => ['codex'],
      foregroundCwd: () => w.workerCwd,
      now: () => NOW,
      home: w.home,
      launch: {
        typeText: () => false,
        sendKey: () => false,
        pressEnter: () => false,
        agentPanes: () => ['pane-worker'],
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        stopIo: stopIoFor(join(w.root, '.agents'), { running: () => true, end: () => {}, signals }, 'codex'),
        sleep: async () => {},
        now: () => NOW,
      },
    } as RemoveSources;
    const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
    const stopped = await stopRunning({
      io,
      dir: join(w.root, '.agents'),
      session: 'acme',
      seat: { name: 'worker', cli: 'codex', pane: 'pane-worker', workspace: 'ws-worker', state: 'free' },
      abandon: false,
      sources,
      logCommand: 'restart',
      caller: 'owner',
      allowDeadConnection: true,
    });
    return { stopped, signals, out: `${io.out}\n${io.err}` };
  }

  test('a non-dim composer row whose text equals the placeholder counts as a draft, and a close without a saved draft is refused', async () => {
    expect(boxUnderDeadConnection('codex', nonDim)).toEqual({
      kind: 'unsent',
      text: 'Ask Codex to do anything',
    });
    expect(signalProblem('SIGTERM', SEAT, { ...reads(nonDim), allowDeadConnection: true })).toContain('unsent');
    expect(signalProblem('SIGKILL', SEAT, { ...reads(nonDim), allowDeadConnection: true })).toContain('unsent');
    expect(signalProblem('SIGTERM', SEAT, {
      ...reads(nonDim),
      allowDeadConnection: true,
      savedDraft: (frame) => draftMatches(frame, 'some other note'),
    })).toContain('unsent');
    expect(signalProblem('SIGTERM', SEAT, {
      ...reads(nonDim),
      allowDeadConnection: true,
      savedDraft: (frame) => draftMatches(frame, 'Ask Codex to do anything'),
    })).toBeNull();

    const refused = await closeWithoutSavedDraft(nonDim);
    expect(refused.stopped, refused.out).toBe(false);
    expect(refused.signals).toEqual([]);

    const w = scene();
    const signals: string[] = [];
    let draftAtSignal: string | null = null;
    const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
    const code = await runRestart(['worker'], io, sourcesFor(w, {
      frame: nonDim,
      status: 'idle',
      signals,
      pasted: [],
      onLaunch: () => {},
      beforeSignal: () => {
        draftAtSignal = readFileSync(restartDraftPath(join(w.root, '.agents'), 'acme', 'worker'), 'utf8');
      },
    }));
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(draftAtSignal as string | null).toBe('Ask Codex to do anything');
    expect(signals).toEqual(['200:SIGTERM']);
  });

  test('a dim placeholder and the real reconnect capture stay idle and admitted', () => {
    expect(boxUnderDeadConnection('codex', dim)).toEqual({ kind: 'idle' });
    expect(signalProblem('SIGTERM', SEAT, { ...reads(dim), allowDeadConnection: true })).toBeNull();
    expect(signalProblem('SIGKILL', SEAT, { ...reads(dim), allowDeadConnection: true })).toBeNull();
    expect(boxUnderDeadConnection('codex', FRAME)).toEqual({ kind: 'idle' });
    expect(signalProblem('SIGTERM', SEAT, { ...reads(FRAME), allowDeadConnection: true })).toBeNull();
    expect(signalProblem('SIGTERM', SEAT, reads(FRAME))).toContain('dead connection');
  });

  test('a reconnect frame with the quit footer missing or replaced and a two-row draft is refused and nothing is signalled', async () => {
    for (const frame of [missingFooter, replacedFooter]) {
      expect(frame).toContain('first draft row');
      expect(frame).toContain('SECOND DRAFT ROW');
      expect(boxUnderDeadConnection('codex', frame)).toEqual({ kind: 'unknown' });
      expect(signalProblem('SIGTERM', SEAT, {
        ...reads(frame),
        allowDeadConnection: true,
        savedDraft: (text) => draftMatches(text, 'first draft row'),
      })).not.toBeNull();
      expect(signalProblem('SIGKILL', SEAT, { ...reads(frame), allowDeadConnection: true })).not.toBeNull();

      const w = scene();
      const signals: string[] = [];
      const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
      const code = await runRestart(['worker'], io, sourcesFor(w, {
        frame,
        status: 'idle',
        signals,
        pasted: [],
        onLaunch: () => {},
      }));
      expect(code, `${io.out}\n${io.err}`).not.toBe(0);
      expect(`${io.out}\n${io.err}`).toContain('left as it is');
      expect(signals).toEqual([]);
      expect(existsSync(restartDraftPath(join(w.root, '.agents'), 'acme', 'worker'))).toBe(false);
    }
  });
});

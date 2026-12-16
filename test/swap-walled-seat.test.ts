// Walled and dead-CLI seats on `team swap` (local and `--machine <node>` remote-main):
// - A Codex dead-connection (`Reconnect failed`) seat swaps without typing a key.
// - A rate-limit / quota-wall seat swaps without typing a key, and `--dry-run` decides the same
//   way as the real run.
// - Held unsent text (alone or under a rate-limit / dead-connection screen) still refuses.
// - A real question dialog still refuses, and no key is typed.
// - Every refusal names a command that exists (`team down <seat> --abandon`, never `team swap <seat> --abandon`).
// - Remote `team swap <seat>@<team> <preset> --machine <node>` swaps walled and dead-connection
//   seats on the server with the exact same decision as local.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import type { RestartSources } from '../src/commands/restart.ts';
import { runSwap } from '../src/commands/swap.ts';
import type { Launch } from '../src/commands/up.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { claudeBox, gitEnv, testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-12-16T22:30:00Z');
const MAC = defaultMachineName();

const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];

const RECONNECT_FAILED_FRAME = readFileSync(
  join(import.meta.dir, 'fixtures/codex/reconnect-failed.txt'),
  'utf8',
);
const RECONNECT_FAILED_BARE = '• Reconnect failed — check the endpoint, then relaunch (00h 04m 12s)\n';
const RECONNECT_FAILED_WITH_DRAFT = RECONNECT_FAILED_FRAME.replace(
  '› Ask Codex to do anything',
  '› keep this unsent draft',
);
const CODEX_IDLE_FRAME = readFileSync(
  join(import.meta.dir, 'fixtures/codex/0.161.0/idle-hint.txt'),
  'utf8',
);
const CODEX_UNSENT_FRAME = readFileSync(
  join(import.meta.dir, 'fixtures/codex/0.161.0/unsent.txt'),
  'utf8',
);
const CODEX_QUESTION_FRAME = readFileSync(
  join(import.meta.dir, 'fixtures/codex/0.161.0/question.txt'),
  'utf8',
);
const CODEX_RATE_LIMIT_MODAL = [
  '  Approaching rate limits',
  '  Switch to gpt-6-luna for lower credit usage?',
  '  › 1. Switch to gpt-6-luna   Fast and affordable model for easier tasks.',
  '    2. Keep current model',
  '    3. Keep current model (never show again)  Hide future rate limit reminders about switching models',
  '  enter select · esc back',
  '',
].join('\n');
const CODEX_RATE_LIMIT_WITH_DRAFT = CODEX_IDLE_FRAME.replace(
  '› Ask Codex to do anything',
  'Quota exceeded. Check your plan and billing details.\n\n› do not lose this draft',
);
const CLAUDE_GLM_IDLE_FRAME = claudeBox('').replace('Opus 5.5', 'GLM 5');
const SHELL_PROMPT = '~/repo @main\n❯\n';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

type SeatWorld = {
  base: string;
  root: string;
  home: string;
  dir: string;
  session: string;
  lobby: string;
  currentSeat: (name: string) => { cli: string; vendor: string; model: string; version: string };
};

function makeTeamWorld(opts: {
  base?: string;
  home?: string;
  project?: string;
  entity?: string;
  seatName?: string;
} = {}): SeatWorld {
  const base = opts.base ?? tempDir('swap-walled-');
  const project = opts.project ?? 'material-conformance-03';
  const entity = opts.entity ?? 'material';
  const seatName = opts.seatName ?? 'orchestrator';
  const root = join(base, project);
  const home = opts.home ?? join(base, 'home');
  const dir = join(root, '.agents');
  const lobby = resolveLobby(home, { entity });
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.config', 'team', 'settings.yaml'), 'team-config.source: file\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'init'],
    { cwd: root, env: gitEnv() },
  );

  writeFileSync(
    join(dir, 'team.yaml'),
    `format: 1
project: ${project}
entity: ${entity}
session: ${project}
coordinator: ${seatName}
operator: ${seatName}
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: ${seatName}
    leads: true
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
  - role: implementer
    name: glm-donor
    cli: claude-code
    vendor: zhipu
    model: GLM
    version: "5"
    launch: claude --model glm-5
`,
  );

  const launchers = join(dir, 'launchers');
  mkdirSync(launchers, { recursive: true });
  writeFileSync(
    join(launchers, 'implementer-glm.yaml'),
    `format: 1
name: implementer-glm
kind: preset
harness: claude-code
args: [--model, glm-5]
writable_folders: [{path: '{root}'}]
seat: {vendor: zhipu, model: GLM, version: "5", display: GLM 5}
`,
  );

  updateState(dir, (s) => {
    const sess = (s.sessions[project] ??= emptySession());
    sess.seats[seatName] = {
      stage: 'ready',
      pane: 'pane-orch',
      workspace: 'ws-orch',
      start_cwd: root,
      launched: { shell: 100, cli: [200] },
    };
  });

  upsertTeam(home, teamIdOf(root), {
    project,
    entity,
    projectId: null,
    session: project,
    root,
    lobby,
    roster: [
      {
        agent: `agt_${createHash('sha256').update(`${project}/${seatName}`).digest('hex').slice(0, 12)}`,
        seat: seatName,
        role: 'coordinator',
        leads: true,
      },
    ],
    lifecycle: 'running',
    at: NOW.toISOString(),
  });

  return {
    base,
    root,
    home,
    dir,
    session: project,
    lobby,
    currentSeat(name: string) {
      const read = readTeamConfig(root, { home });
      if (!read.ok) throw new Error(JSON.stringify(read.errors));
      return read.team.seats.find((s) => s.name === name)!;
    },
  };
}

type HostTrace = {
  signals: string[];
  typed: string[];
  keys: string[];
  launched: string[];
  closedWorkspaces: string[];
};

function makeStubHost(
  w: SeatWorld,
  opts: {
    seatName?: string;
    initialFrame: string;
    initialStatus?: string;
    /** Optional override returned on the Nth screenText read during stop (simulates a screen change before signal). */
    stopFrameOverride?: () => string;
  },
): { sources: RestartSources; trace: HostTrace } {
  const seatName = opts.seatName ?? 'orchestrator';
  const trace: HostTrace = {
    signals: [],
    typed: [],
    keys: [],
    launched: [],
    closedWorkspaces: [],
  };
  let ended = false;
  let relaunched = false;
  let activePane = 'pane-orch';
  let activeWorkspace = 'ws-orch';
  let activeCli: 'codex' | 'claude' = 'codex';
  const initialStatus = opts.initialStatus ?? 'idle';

  const currentFrame = () => {
    if (relaunched) return CLAUDE_GLM_IDLE_FRAME;
    if (ended) return SHELL_PROMPT;
    return opts.stopFrameOverride ? opts.stopFrameOverride() : opts.initialFrame;
  };

  const sources: RestartSources = {
    home: w.home,
    now: () => NOW,
    alive: () => false,
    sessionRunning: () => true,
    sessionState: () => 'running',
    workspaces: () => [{ id: activeWorkspace, label: seatName }],
    agents: () => (ended && !relaunched
      ? []
      : [{
          name: seatName,
          agent: activeCli,
          pane: activePane,
          workspace: activeWorkspace,
          status: relaunched ? 'idle' : initialStatus,
          cwd: w.root,
        }]),
    screen: (_s, _p, cli) => readScreen(cli, currentFrame(), { cwd: w.root, home: w.home }),
    screenText: () => currentFrame(),
    status: () => (relaunched ? 'idle' : initialStatus),
    foregroundCwd: () => w.root,
    foreground: () => (ended && !relaunched ? ['zsh'] : [activeCli]),
    shellBack: () => (ended && !relaunched),
    processes: () => ({ shell: 100, foreground: ended && !relaunched ? [100] : [200] }),
    standing: () => ({ kind: 'none' }),
    machine: () => ({
      loadPerCore: 0.2,
      cpuIdle: 80,
      memoryFree: 60,
      diskFree: 50 * 1024 ** 3,
      pressure: 'normal' as const,
      swapUsed: 0,
      swapTotal: 16 * 1024 ** 3,
      swapFree: 16 * 1024 ** 3,
    }),
    doctor: {
      home: w.home,
      now: () => NOW,
      onPath: () => true,
      which: (bin: string) => `/usr/bin/fake-${bin}`,
      version: (bin: string) => (bin === 'codex' ? '0.167.0' : '2.1.302'),
      loggedIn: () => true,
      herdrVersion: () => '0.9.5',
      sessionRunning: () => true,
      sessionState: () => 'running',
      agents: () => [],
    } as never,
    launch: {
      typeText: (_s: string, _p: string, text: string) => { trace.typed.push(text); return true; },
      sendKey: (_s: string, _p: string, key: string) => { trace.keys.push(key); return true; },
      pressEnter: () => { trace.keys.push('Enter'); return true; },
      agentPanes: () => (ended && !relaunched ? [] : [activePane]),
      closeWorkspace: (_s: string, ws: string) => { trace.closedWorkspaces.push(ws); return true; },
      stopSession: () => true,
      deleteSession: () => true,
      kill: () => true,
      stopIo: stopIoFor(w.dir, {
        running: () => !ended,
        end: () => { ended = true; },
        signals: trace.signals,
      }, 'codex'),
      sleep: async () => {},
      now: () => NOW,
    } as DownLaunch,
    upLaunch: {
      sessionRunning: () => true,
      sessionState: () => 'running',
      sessionUp: () => true,
      startServer: () => true,
      agents: () => (relaunched
        ? [{ name: seatName, agent: 'claude', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: w.root }]
        : []),
      agentList: () => (relaunched
        ? [{ name: seatName, agent: 'claude', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: w.root }]
        : []),
      agentPanes: () => (relaunched ? [activePane] : []),
      workspaceList: () => [{ id: activeWorkspace, label: seatName }],
      workspacePanes: () => [activePane],
      paneText: () => currentFrame(),
      paneRun: (_s: string, pane: string, cmd: string) => {
        activePane = pane;
        activeCli = 'claude';
        trace.launched.push(cmd);
        relaunched = true;
        return true;
      },
      agentStatus: () => (relaunched ? 'idle' : initialStatus),
      typeText: () => true,
      sendKey: () => true,
      pressEnter: () => true,
      createWorkspace: () => {
        activeWorkspace = 'ws-new';
        activePane = 'pane-new';
        return { workspace: 'ws-new', pane: 'pane-new' };
      },
      closeWorkspace: (_s: string, ws: string) => { trace.closedWorkspaces.push(ws); return true; },
      renameAgent: () => true,
      processInfo: () => ({ shell: 100, foreground: relaunched ? [200] : [100] }),
      paneCwd: () => w.root,
      registerInbox: () => ({ ok: true }),
      screen: () => readScreen('claude-code', currentFrame(), { cwd: w.root, home: w.home }),
      status: () => (relaunched ? 'idle' : 'unknown'),
      foreground: () => (relaunched ? ['claude'] : ['zsh']),
      sleep: async () => {},
      now: () => NOW,
    } as unknown as Launch,
  };

  return { sources, trace };
}

function sshIo(cwd: string): TestIo {
  const io = testIo(cwd, {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  } as Caller);
  io.callerSources = (): CallerSources => ({
    ancestors: () => SSH_CHAIN,
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
}

async function setupRemotePair(initialFrame: string, initialStatus = 'blocked') {
  const srvDir = tempDir('swap-walled-srv-');
  const srvHome = join(srvDir, 'home');
  mkdirSync(srvHome, { recursive: true });
  const store: FakeStore = seatOwner(srvHome);
  const allowWords = ['allow', '--entity', 'material', '--seat', 'chief@material', '--from-machine', MAC];
  const asked = testIo(srvHome, { kind: 'owner-no-tty' });
  const pendingStore = { ...store, available: () => false };
  expect(
    await runRemoteMain([...allowWords, '--request'], asked, { home: srvHome, now: () => NOW, ownerSeatStore: pendingStore }),
    asked.err,
  ).toBe(0);
  const reqId = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(reqId).not.toBe('');
  expect(approveOwnerAction(srvHome, reqId, 'oui', store, NOW)).toMatchObject({ ok: true });
  const applied = testIo(srvHome, { kind: 'owner-no-tty' });
  expect(
    await runRemoteMain([...allowWords, '--approval', reqId], applied, { home: srvHome, now: () => NOW, ownerSeatStore: store }),
    applied.err,
  ).toBe(0);

  const serverWorld = makeTeamWorld({
    base: srvDir,
    home: srvHome,
    project: 'material-conformance-03',
    entity: 'material',
    seatName: 'orchestrator',
  });
  const serverHost = makeStubHost(serverWorld, {
    seatName: 'orchestrator',
    initialFrame,
    initialStatus,
  });

  const macDir = tempDir('swap-walled-mac-');
  const macHome = join(macDir, 'home');
  mkdirSync(macHome, { recursive: true });
  const macMain = makeTeamWorld({
    base: macDir,
    home: macHome,
    project: 'material',
    entity: 'material',
    seatName: 'chief',
  });
  updateState(macMain.dir, (s) => {
    const sess = (s.sessions.material ??= emptySession());
    sess.seats.chief = { stage: 'ready', pane: 'pane-chief', workspace: 'ws-chief' };
  });
  const wrotePolicy = writePolicySet(
    macHome,
    { level: 'entity', target: 'material', name: 'alarm-sources', value: 'hetzner=ops@hetzner.example' },
    { now: NOW },
  );
  if (!wrotePolicy.ok) throw new Error(wrotePolicy.why);

  async function runThroughMachine(dryRun: boolean): Promise<{
    macCode: number;
    srvCode: number;
    macOut: string;
    macErr: string;
    srvOut: string;
    srvErr: string;
    remoteArgs: readonly string[];
  }> {
    let capturedArgs: readonly string[] = [];
    const probeIo = testIo(macMain.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'material' });
    const argv = [
      'orchestrator@material-conformance-03',
      'implementer-glm',
      '--machine',
      'hetzner',
      ...(dryRun ? ['--dry-run'] : []),
    ];
    await runSwap(argv, probeIo, {
      home: macHome,
      now: () => NOW,
      remoteRun: (target, args) => {
        expect(target).toBe('ops@hetzner.example');
        capturedArgs = args;
        return { ok: true as const, code: 0, stdout: '', stderr: '' };
      },
    });
    expect(capturedArgs[0]).toBe('seat-swap');

    const srvIo = sshIo(srvHome);
    const srvCode = await runRemoteMain([...capturedArgs], srvIo, {
      home: srvHome,
      now: () => NOW,
      machine: 'hetzner',
      ownerSeatStore: store,
      swapRunner: (swapArgv, swapIo) => runSwap(swapArgv, swapIo, {
        home: srvHome,
        now: () => NOW,
        sources: serverHost.sources,
      }),
    });

    const macIo = testIo(macMain.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'material' });
    const macCode = await runSwap(argv, macIo, {
      home: macHome,
      now: () => NOW,
      remoteRun: () => ({ ok: true as const, code: srvCode, stdout: srvIo.out, stderr: srvIo.err }),
    });
    return {
      macCode,
      srvCode,
      macOut: macIo.out,
      macErr: macIo.err,
      srvOut: srvIo.out,
      srvErr: srvIo.err,
      remoteArgs: capturedArgs,
    };
  }

  return { serverWorld, serverHost, runThroughMachine };
}

describe('walled and dead-CLI seats on team swap', () => {
  test('a Codex Reconnect-failed seat swaps cleanly on both dry-run and real run without typing a key', async () => {
    for (const [label, frame] of [
      ['with quit footer', RECONNECT_FAILED_FRAME],
      ['bare banner', RECONNECT_FAILED_BARE],
    ] as const) {
      const w = makeTeamWorld();
      const { sources, trace } = makeStubHost(w, { initialFrame: frame, initialStatus: 'blocked' });

      const dryIo = testIo(w.root, { kind: 'owner' });
      const dryCode = await runSwap(['orchestrator', 'implementer-glm', '--dry-run'], dryIo, {
        home: w.home,
        now: () => NOW,
        sources,
      });
      expect(dryCode, `${label} dry-run: ${dryIo.out}\n${dryIo.err}`).toBe(0);
      expect(trace.signals).toEqual([]);
      expect(trace.typed).toEqual([]);
      expect(trace.keys).toEqual([]);

      const liveIo = testIo(w.root, { kind: 'owner' });
      const liveCode = await runSwap(['orchestrator', 'implementer-glm'], liveIo, {
        home: w.home,
        now: () => NOW,
        sources,
      });
      expect(liveCode, `${label} live: ${liveIo.out}\n${liveIo.err}`).toBe(0);
      expect(trace.signals).toEqual(['200:SIGTERM']);
      expect(trace.typed).toEqual([]);
      expect(trace.keys).toEqual([]);
      expect(w.currentSeat('orchestrator').vendor).toBe('zhipu');
      expect(w.currentSeat('orchestrator').cli).toBe('claude-code');
    }
  });

  test('a rate-limit quota-wall seat swaps cleanly, and dry-run equals the real run', async () => {
    for (const status of ['idle', 'blocked'] as const) {
      const w = makeTeamWorld();
      const { sources, trace } = makeStubHost(w, {
        initialFrame: CODEX_RATE_LIMIT_MODAL,
        initialStatus: status,
      });

      const dryIo = testIo(w.root, { kind: 'owner' });
      const dryCode = await runSwap(['orchestrator', 'implementer-glm', '--dry-run'], dryIo, {
        home: w.home,
        now: () => NOW,
        sources,
      });
      expect(dryCode, `status=${status} dry-run: ${dryIo.out}\n${dryIo.err}`).toBe(0);

      const liveIo = testIo(w.root, { kind: 'owner' });
      const liveCode = await runSwap(['orchestrator', 'implementer-glm'], liveIo, {
        home: w.home,
        now: () => NOW,
        sources,
      });
      expect(liveCode, `status=${status} live: ${liveIo.out}\n${liveIo.err}`).toBe(0);
      expect(dryCode).toBe(liveCode);
      expect(trace.signals).toEqual(['200:SIGTERM']);
      expect(trace.typed).toEqual([]);
      expect(trace.keys).toEqual([]);
      expect(w.currentSeat('orchestrator').vendor).toBe('zhipu');
    }
  });

  test('a seat with held unsent text still refuses on both dry-run and real run', async () => {
    for (const [label, frame] of [
      ['plain unsent composer', CODEX_UNSENT_FRAME],
      ['unsent text under rate limit', CODEX_RATE_LIMIT_WITH_DRAFT],
      ['unsent text under Reconnect failed', RECONNECT_FAILED_WITH_DRAFT],
    ] as const) {
      const w = makeTeamWorld();
      const { sources, trace } = makeStubHost(w, { initialFrame: frame, initialStatus: 'idle' });

      const dryIo = testIo(w.root, { kind: 'owner' });
      const dryCode = await runSwap(['orchestrator', 'implementer-glm', '--dry-run'], dryIo, {
        home: w.home,
        now: () => NOW,
        sources,
      });
      expect(dryCode, `${label} dry-run should refuse`).toBe(1);
      expect(dryIo.err).toContain('unsent');
      expect(dryIo.err).not.toContain('team swap orchestrator --abandon');

      const liveIo = testIo(w.root, { kind: 'owner' });
      const liveCode = await runSwap(['orchestrator', 'implementer-glm'], liveIo, {
        home: w.home,
        now: () => NOW,
        sources,
      });
      expect(liveCode, `${label} live should refuse`).toBe(1);
      expect(liveIo.err).toContain('unsent');
      expect(liveIo.err).not.toContain('team swap orchestrator --abandon');
      expect(trace.signals).toEqual([]);
      expect(trace.typed).toEqual([]);
      expect(trace.keys).toEqual([]);
      expect(w.currentSeat('orchestrator').vendor).toBe('openai');
    }
  });

  test('a seat at a real question dialog still refuses, and no key is typed', async () => {
    const w = makeTeamWorld();
    const { sources, trace } = makeStubHost(w, {
      initialFrame: CODEX_QUESTION_FRAME,
      initialStatus: 'blocked',
    });

    const dryIo = testIo(w.root, { kind: 'owner' });
    const dryCode = await runSwap(['orchestrator', 'implementer-glm', '--dry-run'], dryIo, {
      home: w.home,
      now: () => NOW,
      sources,
    });
    expect(dryCode, 'dry-run should refuse question dialog').toBe(1);
    expect(dryIo.err).toContain('blocked at a prompt');
    expect(dryIo.err).not.toContain('team swap orchestrator --abandon');

    const liveIo = testIo(w.root, { kind: 'owner' });
    const liveCode = await runSwap(['orchestrator', 'implementer-glm'], liveIo, {
      home: w.home,
      now: () => NOW,
      sources,
    });
    expect(liveCode, 'live should refuse question dialog').toBe(1);
    expect(liveIo.err).toContain('blocked at a prompt');
    expect(liveIo.err).not.toContain('team swap orchestrator --abandon');
    expect(trace.signals).toEqual([]);
    expect(trace.typed).toEqual([]);
    expect(trace.keys).toEqual([]);
    expect(w.currentSeat('orchestrator').vendor).toBe('openai');
  });

  test('a stop-guard refusal during swap names an existing command (team down <seat> --abandon), never team swap <seat> --abandon', async () => {
    const w = makeTeamWorld();
    let reads = 0;
    // Preflight reads rate-limit modal; right before SIGTERM the pane switches to a real question dialog.
    const { sources, trace } = makeStubHost(w, {
      initialFrame: CODEX_RATE_LIMIT_MODAL,
      initialStatus: 'idle',
      stopFrameOverride: () => {
        reads += 1;
        return reads <= 4 ? CODEX_RATE_LIMIT_MODAL : CODEX_QUESTION_FRAME;
      },
    });

    const liveIo = testIo(w.root, { kind: 'owner' });
    const liveCode = await runSwap(['orchestrator', 'implementer-glm'], liveIo, {
      home: w.home,
      now: () => NOW,
      sources,
    });
    expect(liveCode).toBe(1);
    const combined = `${liveIo.out}\n${liveIo.err}`;
    expect(combined).toContain('team down orchestrator --abandon');
    expect(combined).not.toContain('team swap orchestrator --abandon');
    expect(trace.signals).toEqual([]);
    expect(trace.typed).toEqual([]);
    expect(trace.keys).toEqual([]);
  });

  test('remote swap over --machine swaps a rate-limit seat on the server (dry-run and real run)', async () => {
    const pair = await setupRemotePair(CODEX_RATE_LIMIT_MODAL, 'blocked');

    const dry = await pair.runThroughMachine(true);
    expect(dry.srvCode, `remote dry-run: ${dry.srvOut}\n${dry.srvErr}`).toBe(0);
    expect(dry.macCode, `mac dry-run: ${dry.macOut}\n${dry.macErr}`).toBe(0);
    expect(pair.serverHost.trace.signals).toEqual([]);

    const live = await pair.runThroughMachine(false);
    expect(live.srvCode, `remote live: ${live.srvOut}\n${live.srvErr}`).toBe(0);
    expect(live.macCode, `mac live: ${live.macOut}\n${live.macErr}`).toBe(0);
    expect(pair.serverHost.trace.signals).toEqual(['200:SIGTERM']);
    expect(pair.serverHost.trace.typed).toEqual([]);
    expect(pair.serverHost.trace.keys).toEqual([]);
    expect(pair.serverWorld.currentSeat('orchestrator').vendor).toBe('zhipu');
  });

  test('remote swap over --machine swaps a Codex Reconnect-failed seat on the server (dry-run and real run)', async () => {
    const pair = await setupRemotePair(RECONNECT_FAILED_FRAME, 'blocked');

    const dry = await pair.runThroughMachine(true);
    expect(dry.srvCode, `remote dry-run: ${dry.srvOut}\n${dry.srvErr}`).toBe(0);
    expect(dry.macCode, `mac dry-run: ${dry.macOut}\n${dry.macErr}`).toBe(0);
    expect(pair.serverHost.trace.signals).toEqual([]);

    const live = await pair.runThroughMachine(false);
    expect(live.srvCode, `remote live: ${live.srvOut}\n${live.srvErr}`).toBe(0);
    expect(live.macCode, `mac live: ${live.macOut}\n${live.macErr}`).toBe(0);
    expect(pair.serverHost.trace.signals).toEqual(['200:SIGTERM']);
    expect(pair.serverHost.trace.typed).toEqual([]);
    expect(pair.serverHost.trace.keys).toEqual([]);
    expect(pair.serverWorld.currentSeat('orchestrator').vendor).toBe('zhipu');
  });
});

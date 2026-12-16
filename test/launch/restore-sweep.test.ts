// The daemon's per-route restore entry (Gap 4C): it decides from the route's
// own state whether a restore pass may run, holds the session's run lock for the whole pass, and
// never cold-starts a team. These scenes drive the real `runUp` against a synthetic world, so the
// grants the sweep hands it (the owner caller, the held lock, the detached dialog mode) are
// exercised exactly as the daemon uses them, and nothing here reaches a live herdr.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runApprove } from '../../src/approve/command.ts';
import { saveReadings, type Seen } from '../../src/budgets/readings.ts';
import type { DoctorSources } from '../../src/commands/doctor.ts';
import { runUp, type Launch, type UpSources } from '../../src/commands/up.ts';
import { setHerdrRun, type HerdrAgent, type HerdrWorkspace, type PaneProcesses } from '../../src/herdr.ts';
import { resolveLobby } from '../../src/lobby/gate.ts';
import { managedHandoffDue } from '../../src/launch/managed-restore.ts';
import { runRestoreSweepForRoute } from '../../src/launch/restore-sweep.ts';
import { acquireRunLock, runLockText } from '../../src/launch/run-lock.ts';
import type { Machine } from '../../src/watch/machine.ts';
import { CLAUDE_IDLE, testIo } from '../helpers.ts';
import { intoRegistry, underRegistry } from '../helpers/registry-team.ts';
import { readState, updateState } from '../../src/state.ts';
import { forgetTeam, teamIdOf, upsertTeam } from '../../src/registry/teams.ts';

const NOW = new Date('2026-10-21T15:00:00Z');
const AMPLE: Machine = {
  loadPerCore: 0.3, memoryFree: 60, diskFree: 200e9, swapTotal: 10e9, swapFree: 9e9, swapUsed: 1e9,
};
const SEAT = { name: 'worker', pane: 'w1:p1', workspace: 'w1', shell: 500, cli: 501, label: 'Claude Opus 5.5' };
const TRUST_SCREEN = readFileSync(new URL('../fixtures/claude-code/2.1.289/trust-plain.txt', import.meta.url), 'utf8');

let base: string;
let root: string;
let home: string;
let teamFile: string;
let stateDir: string;

function teamText(): string {
  return `format: 1
project: sweep
coordinator: worker
operator: worker
session: sweep
workspace:
  mode: shared
trust:
  - ~/.config/team/lobby
  - ${root}
seats:
  - role: implementer
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;
}

/** The same file with the worker's account under a budget that the stored reading spends past. */
function budgetText(): string {
  return teamText().replace(
    'seats:',
    'budgets:\n  accounts:\n    anthropic: { kind: subscription, reserve: 10%, sources: [status_line] }\nseats:',
  );
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'team-restore-sweep-')));
  root = join(base, 'repo');
  home = join(base, 'home');
  stateDir = join(root, '.agents');
  teamFile = join(stateDir, 'team.yaml');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(teamFile, teamText());
  upsertTeam(home, teamIdOf(root), { root, project: 'sweep', session: 'sweep', lifecycle: 'running' });
});

afterEach(() => {
  setHerdrRun(null);
  rmSync(base, { recursive: true, force: true });
});

/** The route's record: one seat recorded ready on its pane, with the identity the close reads. */
function recordSeat(): void {
  writeFileSync(
    join(stateDir, 'team.state.json'),
    JSON.stringify({
      format: 1,
      sessions: {
        sweep: {
          seats: {
            [SEAT.name]: {
              stage: 'ready',
              pane: SEAT.pane,
              workspace: SEAT.workspace,
              launched: { shell: SEAT.shell, cli: [SEAT.cli] },
            },
          },
          worktrees: {},
        },
      },
    }),
  );
}

type Made = {
  launch: Launch;
  session: 'running' | 'stopped' | 'absent';
  starts: number;
  creates: string[];
  runs: { pane: string; command: string }[];
  closes: string[];
  /** What `acquireRunLock` answered while the run was planning, if a scene asked. */
  lockDuring: ReturnType<typeof acquireRunLock> | null;
};

/** A world where the one recorded seat is alive on its recorded pane: the pass has nothing to
 *  repair, and every act the plan could take is counted. */
function world(): Made {
  const made: Made = {
    launch: {} as Launch,
    session: 'running',
    starts: 0,
    creates: [],
    runs: [],
    closes: [],
    lockDuring: null,
  };
  let clock = NOW.getTime();
  made.launch = {
    sessionState: () => made.session,
    startServer() {
      made.starts += 1;
      made.session = 'running';
      return true;
    },
    sessionUp: () => made.session === 'running',
    createWorkspace(_session, _cwd, label) {
      made.creates.push(label);
      return { pane: `${SEAT.workspace}:p2`, workspace: 'w2' };
    },
    paneRun(_session, pane, command) {
      made.runs.push({ pane, command });
      return true;
    },
    renameAgent: () => true,
    closeWorkspace(_session, workspace) {
      made.closes.push(workspace);
      return true;
    },
    agentPanes: () => [SEAT.pane],
    agents: (): HerdrAgent[] => [{
      name: SEAT.name,
      agent: 'claude',
      pane: SEAT.pane,
      workspace: SEAT.workspace,
      status: 'idle',
      cwd: null,
    }],
    workspacePanes: () => [SEAT.pane],
    paneText: () => CLAUDE_IDLE,
    foreground: () => ['claude'],
    processInfo: (): PaneProcesses => ({ shell: SEAT.shell, foreground: [SEAT.shell, SEAT.cli] }),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => new Date(clock),
  };
  return made;
}

function doctor(): DoctorSources {
  return {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now: () => NOW,
    home,
  };
}

function sources(made: Made, extra: Partial<UpSources> = {}): UpSources {
  return {
    sessionRunning: () => made.session === 'running',
    sessionState: () => made.session,
    agents: () => made.launch.agents('sweep'),
    workspaces: (): HerdrWorkspace[] => [{ id: SEAT.workspace, label: SEAT.label }],
    home,
    now: made.launch.now,
    sleep: made.launch.sleep,
    launch: made.launch,
    doctor: doctor(),
    machine: () => AMPLE,
    ...extra,
  };
}

/** The owner approval a real `up` requires before it launches anything. */
async function approve(): Promise<void> {
  const code = await runApprove(['--file', teamFile], testIo(root, { kind: 'owner' }), {
    ask: async () => '5',
    waiting: () => 'empty',
    now: () => NOW,
    home,
  });
  expect(code).toBe(0);
}

describe('the daemon restore sweep for one route', () => {
  test('an explicit one-seat stop is not repaired by an automatic restore pass', async () => {
    recordSeat();
    updateState(stateDir, (state) => {
      state.sessions.sweep!.stopped_seats = { worker: { at: NOW.toISOString(), by: 'owner' } };
    });
    await approve();
    const made = world();
    made.launch.agents = () => [];
    made.launch.agentPanes = () => [];
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made) });
    expect(result.kind).toBe('ran');
    expect(made.runs).toEqual([]);
    expect(made.creates).toEqual([]);
    expect(readState(stateDir).sessions.sweep?.stopped_seats?.worker?.at).toBe(NOW.toISOString());
  });

  test('a route with no recorded session is left alone without even reading the session', async () => {
    const made = world();
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made) });
    expect(result).toEqual({ kind: 'no-recorded-session' });
    expect(made.starts).toBe(0);
    expect(made.runs).toEqual([]);
    expect(made.creates).toEqual([]);
  });

  test('a session-mutating run holding the lock is never launched over', async () => {
    recordSeat();
    const made = world();
    const held = acquireRunLock(stateDir, 'sweep');
    if ('held' in held) throw new Error('the scene could not take the run lock');
    try {
      const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made) });
      expect(result).toEqual({ kind: 'lock-held', holder: process.pid });
      expect(runLockText(process.pid, 'sweep', stateDir)).toContain('another session-mutating run');
      expect(made.starts).toBe(0);
      expect(made.runs).toEqual([]);
    } finally {
      held.release();
    }
  });

  test('a recorded session the host does not have running is never cold-started', async () => {
    recordSeat();
    const made = world();
    made.session = 'absent';
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made) });
    expect(result).toEqual({ kind: 'not-running', state: 'absent' });
    expect(made.starts).toBe(0);
    expect(made.runs).toEqual([]);
  });

  test('a healthy recorded seat runs the pass under the held lock and repairs nothing', async () => {
    recordSeat();
    await approve();
    const made = world();
    const listener = sources(made, {
      // `up`'s plan reads the agent list; asking for the lock here answers from inside the run.
      agents: () => {
        made.lockDuring ??= acquireRunLock(stateDir, 'sweep');
        return made.launch.agents('sweep');
      },
    });
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: listener });
    expect(result.kind).toBe('ran');
    if (result.kind !== 'ran') return;
    // The summary includes the route's daemon watch and bus availability.
    expect(result.summary.line).toBe("0 seats started, 0 seats repaired, 0 skipped (working), 0 refused; watch: the daemon does not host this session's watch; bus: the daemon does not host this session's bus root");
    expect(result.failed).toBe(false);
    expect(made.lockDuring).not.toBeNull();
    expect(made.lockDuring !== null && 'held' in made.lockDuring ? made.lockDuring.held : null).toBe(process.pid);
    expect(made.starts).toBe(0);
    expect(made.closes).toEqual([]);
    expect(made.runs.filter((run) => run.command.includes('team-deepseek'))).toEqual([]);
  });

  test('a healthy pass that launches no seat leaves the running seat\'s hook file untouched', async () => {
    recordSeat();
    await approve();
    // The settings file a launch installed earlier, as this build would not write it now. The
    // pass finds the seat healthy and launches nothing, so the file is not its to rewrite: its
    // mtime is the seat's declaration, and a running session must not be made stale by a pass
    // that repaired nothing.
    const hooks = join(stateDir, 'hooks', 'sweep');
    mkdirSync(hooks, { recursive: true, mode: 0o700 });
    const settings = join(hooks, 'worker.json');
    writeFileSync(settings, '{"hooks":{},"crossSessionInbound":"accept"}\n', { mode: 0o600 });
    const declaredAt = new Date('2026-10-20T09:00:00Z');
    utimesSync(settings, declaredAt, declaredAt);
    const before = statSync(settings).mtimeMs;
    const made = world();
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made) });
    expect(result.kind).toBe('ran');
    if (result.kind !== 'ran') return;
    // The summary includes the route's daemon watch and bus availability.
    expect(result.summary.line).toBe("0 seats started, 0 seats repaired, 0 skipped (working), 0 refused; watch: the daemon does not host this session's watch; bus: the daemon does not host this session's bus root");
    expect(readFileSync(settings, 'utf8')).toBe('{"hooks":{},"crossSessionInbound":"accept"}\n');
    expect(statSync(settings).mtimeMs).toBe(before);
  });

  test('a refusal on a seat whose record says ready is held, and its record is left as it is', async () => {
    recordSeat();
    writeFileSync(teamFile, budgetText());
    const reading: Seen = {
      account: 'anthropic',
      window: 'weekly',
      left: 5,
      used: 95,
      changedAt: NOW.getTime() - 60_000,
      resetsAt: NOW.getTime() + 3_600_000,
      seat: 'anthropic',
      source: 'status_line',
      confirmed: true,
    };
    saveReadings(stateDir, [reading], NOW.getTime());
    await approve();
    const made = world();
    // The recorded pane is gone and no agent is named: the pass has to launch the seat, and the
    // budget refuses it before any workspace is made. The record it found still says ready.
    made.launch.agentPanes = () => [];
    made.launch.agents = () => [];
    made.launch.workspacePanes = () => [];
    made.launch.processInfo = () => null;
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made) });
    expect(result.kind).toBe('ran');
    if (result.kind !== 'ran') return;
    expect(result.summary.refused_seats).toEqual([
      { seat: 'worker', reason: expect.stringContaining('left 5%') },
    ]);
    expect(result.failed).toBe(true);
    // The daemon hosts watch; a refused seat creates no workspace.
    expect(made.creates).toEqual([]);
    expect(made.closes).toEqual([]);
    // The refusal is the run's, not the record's: the state is left exactly as it was found.
    const state = JSON.parse(readFileSync(join(stateDir, 'team.state.json'), 'utf8')) as {
      sessions: { sweep: { seats: Record<string, { stage?: string }> } };
    };
    expect(state.sessions.sweep.seats.worker?.stage).toBe('ready');
  });

  test('a dialog at a seat with no terminal is recorded waiting, never prompted or closed', async () => {
    recordSeat();
    await approve();
    const made = world();
    // The recorded pane is gone from the host, so the pass launches the seat fresh into w2; that
    // pane's screen reads a trust dialog. The daemon's run has no terminal to ask or close from.
    made.launch.agentPanes = () => [];
    made.launch.agents = () => [];
    made.launch.workspacePanes = () => [];
    made.launch.createWorkspace = (_session, _cwd, label) => {
      made.creates.push(label);
      return { pane: 'w2:p2', workspace: 'w2' };
    };
    made.launch.processInfo = (_session, pane) =>
      pane === SEAT.pane ? null : { shell: SEAT.shell, foreground: [SEAT.shell, SEAT.cli] };
    made.launch.paneText = () => TRUST_SCREEN;
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made) });
    expect(result.kind).toBe('ran');
    if (result.kind !== 'ran') return;
    // b01758ba8: "Keep dialog names separate from stored classifications and answer policy."
    // The report names the folder drawn in the captured dialog; the waiting record below
    // keeps the trust classification and its existing owner-only handling.
    const folder = TRUST_SCREEN.match(/^\s*(\/\S+)\s*$/m)?.[1];
    expect(folder).toBeDefined();
    expect(result.summary.refused_seats).toEqual([{ seat: 'worker', reason: `folder trust for ${folder}` }]);
    expect(result.failed).toBe(true);
    // Nothing is closed and no key or text is sent: the wait is recorded for a lead to finish,
    // exactly as `team add` and `team restart` leave a seat found at a dialog.
    expect(made.closes).toEqual([]);
    const state = JSON.parse(readFileSync(join(stateDir, 'team.state.json'), 'utf8')) as {
      sessions: { sweep: { seats: Record<string, { pane?: string; waiting?: { state: string; classification: string } }> } };
    };
    expect(state.sessions.sweep.seats.worker?.waiting).toEqual({ state: 'waiting-owner', classification: 'trust' });
    expect(state.sessions.sweep.seats.worker?.pane).toBe('w2:p2');
  });

  test('a run that refuses before it plans a seat reports refused, not a false 0/0/0', async () => {
    recordSeat();
    // A disk too full to launch on: the real run refuses before the host is built, so no report
    // exists and the sweep must not invent a summary for it. (A legacy trust block no longer
    // refuses: the run trusts the lobby and the project root and says so.)
    const made = world();
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made, { machine: () => ({ ...AMPLE, diskFree: 1e6 }) }) });
    expect(result.kind).toBe('refused');
    if (result.kind !== 'refused') throw new Error('the run should have been refused');
    expect(result.exit).toBe(1);
    // The daemon's log line carries the run's own last line, so it names the refusal rather
    // than only its exit code.
    expect(result.detail).toContain('disk');
    expect(result.retry).toBeUndefined();
    expect(made.starts).toBe(0);
    expect(made.runs).toEqual([]);
    expect(made.creates).toEqual([]);
  });

  test('a load-only refusal is retryable for restore, with the same interactive refusal unchanged', async () => {
    recordSeat(); await approve();
    const made = world();
    const ports = sources(made, { machine: () => ({ ...AMPLE, loadPerCore: 3.4 }) });
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: ports });
    expect(result).toMatchObject({ kind: 'refused', exit: 1, retry: 'load', detail: expect.stringContaining('load') });
    expect(made.creates).toEqual([]);
    const io = testIo(root, { kind: 'owner' });
    expect(await runUp(['--file', teamFile], io, ports)).toBe(1);
    expect(io.err).toContain('load');
    expect(made.creates).toEqual([]);
  });

  test('a restored Claude seat still working at normal load defers for its relaunch, not load', async () => {
    writeFileSync(teamFile, teamText().replace('~/.config/team/lobby', join(home, '.config', 'team', 'lobby'))
      .replace('launch: claude', 'launch: claude\n    cwd: .agents'));
    recordSeat(); await approve();
    updateState(stateDir, (state) => {
      Object.assign(state.sessions.sweep!.seats.worker!, { agent_session: 'saved-conversation', channel_launch: false });
    });
    const made = world();
    const running = made.launch.agents('sweep')!;
    const result = await runRestoreSweepForRoute({
      home, root, teamFile,
      sources: sources(made, { machine: () => ({ ...AMPLE, loadPerCore: 1.39 }),
        agents: () => running.map((one) => ({ ...one, status: 'working' })) }),
      relaunchDeps: { restart: async () => { throw new Error('must wait for idle'); },
        unproven: () => 'no listener', probe: () => {}, notify: () => true },
    });
    expect(result).toMatchObject({ kind: 'ran', retry: 'prerequisite', detail: expect.stringContaining('not idle at an empty prompt') });
    expect(made.runs).toEqual([]);
  });

  test('a login refusal beside high load is not changed into a wait', async () => {
    recordSeat(); await approve();
    const made = world(); const checks = doctor(); checks.loggedIn = () => false;
    const result = await runRestoreSweepForRoute({ home, root, teamFile,
      sources: sources(made, { doctor: checks, machine: () => ({ ...AMPLE, loadPerCore: 3.4 }) }) });
    expect(result.kind).toBe('refused');
    if (result.kind !== 'refused') throw new Error('expected the unchanged login refusal');
    expect(result.exit).toBe(1);
    expect(result.retry).toBeUndefined();
    expect(made.creates).toEqual([]);
  });

  test('missing seats restore in the existing serial launch window', async () => {
    recordSeat();
    // All were previously launched. An unrecorded new seat is deliberately not a restore
    // candidate: the existing original-pane guard must remain in force.
    updateState(stateDir, (state) => {
      for (const name of ['extra-a', 'extra-b']) state.sessions.sweep!.seats[name] = {
        stage: 'ready', pane: `old-${name}-pane`, workspace: `old-${name}-space`, launched: { shell: 600, cli: [601] },
      };
    });
    writeFileSync(teamFile, teamText() + ['extra-a', 'extra-b'].map((name) => `  - role: implementer
    name: ${name}
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`).join(''));
    await approve();
    const made = world();
    const panes: { pane: string; workspace: string; name: string | null }[] = [];
    const active = new Set<string>(); let maximum = 0;
    made.launch.createWorkspace = (_session, _cwd, label) => {
      const index = panes.length;
      const pane = { pane: `fixture-pane-${index}`, workspace: `fixture-space-${index}`, name: null as string | null };
      panes.push(pane); made.creates.push(label); return pane;
    };
    made.launch.paneRun = (_session, pane, command) => {
      active.add(pane); maximum = Math.max(maximum, active.size); made.runs.push({ pane, command }); return true;
    };
    made.launch.renameAgent = (_session, pane, name) => {
      panes.find((one) => one.pane === pane)!.name = name; active.delete(pane); return true;
    };
    made.launch.agents = () => panes.map((one) => ({ ...one, agent: 'claude', status: 'idle', cwd: root }));
    made.launch.agentPanes = () => panes.map((one) => one.pane);
    made.launch.workspacePanes = (_session, workspace) => panes.filter((one) => one.workspace === workspace).map((one) => one.pane);
    made.launch.processInfo = (_session, pane) => panes.some((one) => one.pane === pane) ? { shell: 800, foreground: [801] } : null;
    const result = await runRestoreSweepForRoute({ home, root, teamFile,
      sources: sources(made, { workspaces: () => panes.map((one) => ({ id: one.workspace, label: one.name ?? '' })) }) });
    expect(result.kind).toBe('ran');
    expect(made.runs, JSON.stringify({ result, creates: made.creates, closes: made.closes })).toHaveLength(3);
    expect(maximum).toBe(1);
    expect(active.size).toBe(0);
  });

  test('a team file that cannot be read is reported, never launched', async () => {
    const made = world();
    rmSync(teamFile);
    const result = await runRestoreSweepForRoute({ home, root, teamFile, sources: sources(made) });
    expect(result.kind).toBe('unreadable');
    expect(made.starts).toBe(0);
    expect(made.runs).toEqual([]);
  });

  test('a closing host stops the pass before any seat is planned into action', async () => {
    recordSeat();
    await approve();
    const made = world();
    const result = await runRestoreSweepForRoute({
      home,
      root,
      teamFile,
      sources: sources(made),
      isClosing: () => true,
    });
    expect(result.kind).toBe('ran');
    if (result.kind !== 'ran') return;
    expect(made.starts).toBe(0);
    expect(made.runs).toEqual([]);
    expect(made.creates).toEqual([]);
    expect(made.closes).toEqual([]);
  });
});

describe('a route whose team lives in the registry', () => {
  test('is read through the registry when no file stands at the conventional path', async () => {
    recordSeat();
    intoRegistry(root, home);
    rmSync(teamFile);
    const made = world();
    made.session = 'absent';
    // The daemon-shaped call no longer names the conventional path: the route resolves its root
    // through the one seam, so the registry's team and its recorded session are found. Naming
    // the absent path would have answered `unreadable` ("no team file at ...").
    const result = await underRegistry(() => runRestoreSweepForRoute({ home, root, sources: sources(made) }));
    expect(result).toEqual({ kind: 'not-running', state: 'absent' });
  });

  test('is read from the registry, not from a stale file left at the conventional path', async () => {
    recordSeat();
    intoRegistry(root, home);
    writeFileSync(
      teamFile,
      teamText().replace('project: sweep', 'project: retired').replace('session: sweep', 'session: retired'),
    );
    const made = world();
    made.session = 'absent';
    // The leftover names session "retired", which records no seat; reading it would stop at
    // `no-recorded-session`. The registry names "sweep", whose recorded seat is judged.
    const result = await underRegistry(() => runRestoreSweepForRoute({ home, root, sources: sources(made) }));
    expect(result).toEqual({ kind: 'not-running', state: 'absent' });
  });

  test('restores its recorded seats when the registry is the only copy of the team', async () => {
    recordSeat();
    intoRegistry(root, home);
    rmSync(teamFile);
    const made = world();
    // The daemon-shaped call names no file. Its pass reads the team from the registry, and the
    // run it hands the plan to must resolve the same way: naming the conventional path would
    // stop `up` on a file that does not exist, with exit 2, and restore nothing.
    const result = await underRegistry(async () => {
      const approved = await runApprove([], testIo(root, { kind: 'owner' }), {
        ask: async () => '5',
        waiting: () => 'empty',
        now: () => NOW,
        home,
      });
      expect(approved).toBe(0);
      return runRestoreSweepForRoute({ home, root, sources: sources(made) });
    });
    expect(result.kind).toBe('ran');
    if (result.kind !== 'ran') return;
    // The summary includes the route's daemon watch and bus availability.
    expect(result.summary.line).toBe("0 seats started, 0 seats repaired, 0 skipped (working), 0 refused; watch: the daemon does not host this session's watch; bus: the daemon does not host this session's bus root");
    expect(result.failed).toBe(false);
    expect(made.starts).toBe(0);
    expect(made.closes).toEqual([]);
    expect(made.runs.filter((run) => run.command.includes('team-deepseek'))).toEqual([]);
  });

  test('a root with neither a registry record nor a file is reported with the reason, never launched', async () => {
    recordSeat();
    forgetTeam(home, teamIdOf(root));
    rmSync(teamFile);
    const made = world();
    const result = await underRegistry(() => runRestoreSweepForRoute({ home, root, sources: sources(made) }));
    expect(result.kind).toBe('unreadable');
    if (result.kind !== 'unreadable') return;
    expect(result.reason).toContain('no team is registered');
    expect(made.starts).toBe(0);
    expect(made.runs).toEqual([]);
    expect(made.creates).toEqual([]);
  });
});

test.each([
  { cli: 'claude-code', wrongEndpoint: false },
  { cli: 'codex', wrongEndpoint: false },
  { cli: 'codex', wrongEndpoint: true },
  { cli: 'claude-code', wrongEndpoint: false, ownerPane: true },
  { cli: 'claude-code', wrongEndpoint: false, missingChannel: true },
])('managed restore checks the pane and conversation for %o', async ({ cli, wrongEndpoint, ownerPane, missingChannel }) => {
  const id = '01a00000-0000-7000-8000-000000000003';
  const binary = cli === 'codex' ? 'codex' : 'claude';
  if (cli === 'codex') {
    writeFileSync(teamFile, teamText()
      .replace('cli: claude-code', 'cli: codex').replace('vendor: anthropic', 'vendor: openai')
      .replace('model: Claude Opus', 'model: GPT-5.6-Terra').replace('version: "5.5"', 'version: "5.6"')
      .replace('launch: claude', 'launch: codex'));
  }
  if (ownerPane) {
    const lobby = resolveLobby(home, { entity: 'sweep' });
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    writeFileSync(teamFile, teamText().replace('~/.config/team/lobby', lobby) + 'entity: sweep\n');
  }
  // A channel seat's recorded start folder is its own lobby folder. The
  // reused-pane gate is strict; these scenes exercise handoff proof after it.
  const startCwd = cli === 'claude-code'
    ? join(resolveLobby(home, { entity: ownerPane ? 'sweep' : null }), 'worker') : root;
  if (cli === 'claude-code') {
    mkdirSync(startCwd, { recursive: true, mode: 0o700 });
    writeFileSync(teamFile, readFileSync(teamFile, 'utf8').replace('~/.config/team/lobby', join(startCwd, '..')).replace('    launch: claude', `    launch: claude\n    cwd: ${relative(root, startCwd)}`));
  }
  if (missingChannel) {
    // Explicitly remove the launch channel; absolute trust now correctly enables
    // it by default, so a bare recipe alone is no longer a missing-channel scene.
    writeFileSync(teamFile, readFileSync(teamFile, 'utf8').replace('    launch: claude', '    channel: off\n    launch: claude'));
  }
  recordSeat();
  await approve();
  const made = world();
  let endpointWrong = wrongEndpoint;
  let handoff: string | undefined;
  let shell = SEAT.shell;
  let running = true;
  let restored = false;
  let otherClaims = false;
  updateState(stateDir, (all) => {
    Object.assign(all.sessions.sweep!.seats.worker!, {
      id: 'seat_aabbccddeeff', cli, agent_session: id, launch_line: binary,
      pane_shell: SEAT.shell, pane_shell_start: NOW.getTime() - 3_000, start_cwd: startCwd,
      ...(missingChannel ? { channel_launch: true } : {}),
    });
  });
  const list = made.launch.agents;
  made.launch.agents = (session) => (session === 'other'
    ? otherClaims ? [{ ...list('sweep')![0]!, agent: binary, pane: 'w9:p1', session: id }] : []
    : list(session)?.map((agent) => ({ ...agent, agent: binary, cwd: startCwd, session: id, sessionSource: `herdr:${binary}` })) ?? null);
  made.launch.processInfo = () => ({ shell, foreground: running ? [SEAT.cli] : [shell] });
  made.launch.processStartOf = (pid) => pid === SEAT.shell ? NOW.getTime() - 3_000 : NOW.getTime() - 1_000;
  made.launch.paneCwd = () => startCwd;
  made.launch.readProcess = (pid) => ({ ppid: pid === shell ? 1 : shell, name: pid === shell ? 'zsh' : binary });
  const idle = cli === 'codex'
    ? readFileSync(new URL('../fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8') : CLAUDE_IDLE;
  made.launch.paneText = () => running ? idle : `${startCwd}\n❯ `;
  made.launch.foreground = () => running ? [binary] : ['zsh'];
  made.launch.paneRun = (_session, pane, command) => {
    made.runs.push({ pane, command });
    if (pane === SEAT.pane && command.includes(binary)) { running = true; restored = true; }
    return true;
  };
  if (cli === 'codex') {
    made.launch.codexEndpoint = {
      managed: async () => ({ kind: 'up', url: 'unix:///fixture/own-endpoint.sock', started: true }),
      stop: () => ({ stopped: true }),
    };
  }
  Object.assign(made.launch, {
    reportRestoreHandoff: (_session: string, _pane: string, _agent: string, _source: string, _id: string, path: string) => {
      handoff = path;
      return true;
    },
  });
  const input = { home, root, teamFile, sources: sources(made, {
    hostSessions: () => [{ name: 'sweep', running: true }, { name: 'other', running: true }],
    codexThreads: async () => ({ kind: 'read', ids: [endpointWrong ? '01a00000-0000-7000-8000-000000000004' : id] }),
  }) };
  const enrolled = await runRestoreSweepForRoute(input);
  expect(handoff, JSON.stringify(enrolled)).toBeDefined();
  if (handoff === undefined) throw new Error('the pane was not enrolled');

  shell += 100;
  running = false;
  expect(managedHandoffDue(root, stateDir, 'sweep')).toBe(false);
  const waiting = await runRestoreSweepForRoute(input);
  expect(waiting).toMatchObject({ kind: 'ran', handoffHold: expect.stringContaining('has not handed back') });
  expect(made.runs).toEqual([]);

  writeFileSync(handoff, '');
  utimesSync(handoff, NOW, NOW);
  expect(managedHandoffDue(root, stateDir, 'sweep')).toBe(true);
  otherClaims = true;
  const duplicate = await runRestoreSweepForRoute(input);
  if (ownerPane) {
    expect(duplicate).toMatchObject({ kind: 'ran', handoffHold: expect.stringContaining("awaits the owner's signed answer on the owner page") });
    expect(made.runs).toEqual([]);
    return;
  }
  expect(duplicate).toMatchObject({ kind: 'ran', handoffHold: expect.stringContaining('another pane reports') });
  expect(made.runs).toEqual([]);

  otherClaims = false;
  const restoredPass = await runRestoreSweepForRoute(input);
  if (missingChannel) {
    expect(restoredPass).toMatchObject({ kind: 'ran', handoffHold: expect.stringContaining('does not carry the recorded channel') });
    expect(made.runs).toEqual([]);
    return;
  }
  expect(restored, JSON.stringify(restoredPass)).toBe(true);
  expect(made.runs.filter((run) => run.pane === SEAT.pane).map((run) => run.command)).toEqual([
    expect.stringContaining(cli === 'codex' ? `resume ${id}` : `--resume ${id}`),
  ]);
  if (cli === 'codex') expect(made.runs[0]?.command).toContain('--remote unix:///fixture/own-endpoint.sock');
  if (wrongEndpoint) {
    expect(restoredPass).toMatchObject({ kind: 'ran', handoffHold: expect.stringContaining('did not prove its recorded conversation') });
    expect(readState(stateDir).sessions.sweep?.seats.worker).toMatchObject({ stage: 'launched', agent_session: id });
    // The existing CLI must be finishable after its endpoint becomes provable,
    // without another launch line or a fresh conversation.
    updateState(stateDir, all => {
      const seat = all.sessions.sweep!.seats.worker!;
      const binding = seat.presence_binding ?? 'prs_aabbccddeeff';
      seat.presence_binding = binding;
      seat.codex_endpoint = { url: 'unix:///fixture/own-endpoint.sock', binding, pid: 9876, started_at: NOW.toISOString(), config: [] };
    });
    const unproven = await runRestoreSweepForRoute(input);
    expect(unproven).toMatchObject({ kind: 'ran', failed: true });
    expect(readState(stateDir).sessions.sweep?.seats.worker?.stage).toBe('launched');
    endpointWrong = false;
    const beforeFinish = readState(stateDir).sessions.sweep?.seats.worker;
    const finished = await runRestoreSweepForRoute(input);
    expect(finished, JSON.stringify(beforeFinish)).toMatchObject({ kind: 'ran', failed: false });
    expect(readState(stateDir).sessions.sweep?.seats.worker).toMatchObject({ stage: 'ready', agent_session: id });
    expect(made.runs.filter(run => run.command.includes(binary))).toHaveLength(1);
    expect(managedHandoffDue(root, stateDir, 'sweep')).toBe(false);
  } else {
    expect(restoredPass).toMatchObject({ kind: 'ran', summary: { repaired_seats: [SEAT.name] } });
    expect(managedHandoffDue(root, stateDir, 'sweep')).toBe(false);
    expect(readState(stateDir).sessions.sweep?.seats.worker).toMatchObject({ stage: 'ready', pane: SEAT.pane, agent_session: id });
  }
  expect(made.creates).toEqual([]);
  expect(made.closes).toEqual([]);
});

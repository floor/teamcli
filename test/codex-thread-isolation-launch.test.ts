import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { codexEndpointStartConfig, upPlan, type UpSeat } from '../src/launch/plan.ts';
import { readSeatThreadAllowlist, seatCodexThreadsFile } from '../src/launch/codex-thread-isolation.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { gitEnv } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setupTeam() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-iso-launch-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv(), stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), 'synthetic launch fixture\n');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
  upsertTeam(home, teamIdOf(root), { project: 'app', entity: 'acme', root, session: 'app', lifecycle: 'running', roster: [] });
  updateState(join(root, '.agents'), (state) => {
    state.sessions.app = emptySession();
  });
  return { base, home, root, stateDir: join(root, '.agents') };
}

function makeSeat(root: string, overrides: Partial<UpSeat> = {}): UpSeat {
  return {
    name: 'worker',
    label: 'Worker',
    cli: 'codex',
    launch: 'codex',
    repairLine: 'codex',
    rules: 'follow rules',
    cwd: root,
    stopped: false,
    codexDaemon: 'on',
    ...overrides,
  };
}

function makeHost(home: string, overrides: Partial<Host> = {}): Host {
  let clock = 0;
  return {
    home,
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => ({ pane: 'pane-1', workspace: 'ws-1' }),
    paneRun: () => true,
    typeLine: () => true,
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => ['pane-1'],
    agentList: () => [{ name: 'worker', agent: 'codex', pane: 'pane-1', workspace: 'ws-1', status: 'idle', cwd: null }],
    workspacePanes: () => ['pane-1'],
    processInfo: () => ({ shell: 100, foreground: [100] }),
    processStartOf: () => 1000,
    classify: () => 'idle',
    paneText: () => '~/app\n❯ \n',
    foreground: () => ['codex'],
    shellBack: () => false,
    agentStatus: () => 'idle',
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: () => {},
    final: () => {},
    log: () => {},
    ...overrides,
  };
}

test('upPlan adds history.persistence=none and codexEndpoint.threadIsolation when codex-thread-isolation is on, and keeps CODEX_HOME untouched', () => {
  const f = setupTeam();

  // Default (off): no history.persistence=none, no threadIsolation.
  const planOff = upPlan({
    root: f.root,
    session: 'app',
    sessionRunning: false,
    seats: [makeSeat(f.root, { codexThreadIsolation: 'off' })],
    home: f.home,
    stateDir: f.stateDir,
    watchAlive: true,
    watchLabel: 'watch',
  });
  const launchOff = planOff.find((s) => s.do?.do === 'launch');
  expect(launchOff?.do?.do === 'launch' ? launchOff.do.command : '').not.toContain('history.persistence');
  expect(launchOff?.do?.do === 'launch' ? launchOff.do.codexEndpoint?.threadIsolation : undefined).toBeUndefined();

  // Enabled (on): includes history.persistence=none, marks threadIsolation, never prefixes CODEX_HOME.
  const planOn = upPlan({
    root: f.root,
    session: 'app',
    sessionRunning: false,
    seats: [makeSeat(f.root, { codexThreadIsolation: 'on' })],
    home: f.home,
    stateDir: f.stateDir,
    watchAlive: true,
    watchLabel: 'watch',
  });
  const launchOn = planOn.find((s) => s.do?.do === 'launch');
  expect(launchOn?.do?.do).toBe('launch');
  if (launchOn?.do?.do === 'launch') {
    expect(launchOn.do.command).toContain('history.persistence="none"');
    expect(launchOn.do.command).not.toContain('CODEX_HOME=');
    expect(launchOn.do.codexEndpoint?.threadIsolation).toBe(true);
    const startCfg = codexEndpointStartConfig(launchOn.do.command, true, true);
    expect(startCfg).toContain('history.persistence="none"');
  }
});

test('upPlan resolves signed codex-thread-isolation policy from entity/team chain automatically', () => {
  const f = setupTeam();
  expect(writePolicySet(f.home, { level: 'entity', target: 'acme', name: 'codex-thread-isolation', value: 'on' }, { now: new Date() }).ok).toBe(true);
  const team = {
    project: 'app',
    entity: 'acme',
    coordinator: 'lead',
    session: 'app',
    seats: [{ name: 'worker', role: 'builder', cli: 'codex', vendor: 'openai', model: 'GPT', version: '1', launch: 'codex' }],
  } as any;
  const plan = upPlan({
    root: f.root,
    session: 'app',
    sessionRunning: false,
    seats: [makeSeat(f.root)],
    home: f.home,
    stateDir: f.stateDir,
    team,
    watchAlive: true,
    watchLabel: 'watch',
  });
  const launch = plan.find((s) => s.do?.do === 'launch');
  expect(launch?.do?.do === 'launch' ? launch.do.codexEndpoint?.threadIsolation : undefined).toBe(true);
  expect(launch?.do?.do === 'launch' ? launch.do.command : '').toContain('history.persistence="none"');
});

test('executePlan seeds threads.json with standing thread and attaches through the isolated relay', async () => {
  const f = setupTeam();
  const steps = upPlan({
    root: f.root,
    session: 'app',
    sessionRunning: true,
    seats: [makeSeat(f.root, {
      codexThreadIsolation: 'on',
      rulesFile: { path: join(f.root, '.agents', 'rules', 'worker.md'), line: 'Read rules' },
    })],
    home: f.home,
    stateDir: f.stateDir,
    watchAlive: true,
    watchLabel: 'watch',
  });

  let seenThreadsFile: string | undefined;
  let typedLine = '';
  const host = makeHost(f.home, {
    paneRun: (_session, _pane, line) => { typedLine = line; return true; },
    managedCodexEndpoint: async (input) => {
      seenThreadsFile = input.threadIsolation?.threadsFile;
      return { kind: 'up', url: 'unix:///tmp/endpoint.sock', attachUrl: 'unix:///tmp/endpoint.rpcx', started: true };
    },
    standingThread: async () => ({ ok: true, threadId: 'thr-standing-42' }),
    seatStates: () => ({ worker: { stage: 'ready', pane: 'pane-1' } }),
  });

  await executePlan(steps, 'app', host);
  const expectedFile = seatCodexThreadsFile(f.home, f.root, 'app', 'worker');
  expect(seenThreadsFile).toBe(expectedFile);
  expect(typedLine).toContain('--remote unix:///tmp/endpoint.rpcx');
  expect(typedLine).toContain('history.persistence="none"');
  expect(typedLine).not.toContain('CODEX_HOME=');

  const allow = readSeatThreadAllowlist(expectedFile);
  expect(allow.ok).toBe(true);
  if (allow.ok) expect(allow.threads.has('thr-standing-42')).toBe(true);
});

test('executePlan fails closed when codex-thread-isolation is on and managedCodexEndpoint returns no relay attachUrl', async () => {
  const f = setupTeam();
  const steps = upPlan({
    root: f.root,
    session: 'app',
    sessionRunning: true,
    seats: [makeSeat(f.root, {
      codexThreadIsolation: 'on',
      rulesFile: { path: join(f.root, '.agents', 'rules', 'worker.md'), line: 'Read rules' },
    })],
    home: f.home,
    stateDir: f.stateDir,
    watchAlive: true,
    watchLabel: 'watch',
  });

  let stopped = false;
  let launched = false;
  const host = makeHost(f.home, {
    paneRun: () => { launched = true; return true; },
    managedCodexEndpoint: async () => ({ kind: 'up', url: 'unix:///tmp/endpoint.sock', started: true }),
    stopManagedCodexEndpoint: () => { stopped = true; return { stopped: true }; },
  });

  await executePlan(steps, 'app', host);
  expect(launched).toBe(false);
  expect(stopped).toBe(true);
});

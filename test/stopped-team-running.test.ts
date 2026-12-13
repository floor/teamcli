// A terminal session or old state records cannot promote a stopped team. Only an explicit
// lifecycle command starts it again; the daemon hosts its endpoints but refuses automatic
// restore. Synthetic homes and terminal-host answers only.
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as realHerdr from '../src/herdr.ts';
import { daemonLogPath } from '../src/daemon/paths.ts';
import {
  getTeam,
  noteStoppedTeamRunning,
  noteTeam,
  setTeamLifecycle,
  teamIdOf,
  teamsFile,
  upsertTeam,
  type TeamLifecycle,
} from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';

let sessionProbe: (name: string) => boolean | Promise<boolean> = () => false;

mock.module('../src/herdr.ts', () => ({
  ...realHerdr,
  sessionRunningAsync: (name: string) => Promise.resolve(sessionProbe(name)),
}));

const { startMachineDaemon } = await import('../src/daemon/host.ts');

const TEAM_YAML = `format: 1
project: fixture-crate
session: fixture-session
coordinator: pane-lead
operator: pane-operator
workspace:
  mode: shared
seats:
  - role: coordinator
    name: pane-lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - role: operator
    name: pane-operator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;

const HUMAN_SEAT = `  - role: implementer
    name: ada
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
    human: true
`;

const trees: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  sessionProbe = () => false;
  for (const close of closers.splice(0)) await close();
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true });
});

function scratch(): { base: string; home: string; root: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stopped-team-running-')));
  trees.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, '.agents', 'team.yaml'), TEAM_YAML);
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
  return { base, home, root: realpathSync(root) };
}

function stoppedRow(home: string, root: string, session = 'fixture-session'): string {
  const said = noteTeam(
    home,
    root,
    { project: 'fixture-crate', entity: null, session, lobby: null },
    'stopped',
    'fixture',
  );
  if (said !== null) throw new Error(said);
  return teamIdOf(root);
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function logText(home: string): string {
  return existsSync(daemonLogPath(home)) ? readFileSync(daemonLogPath(home), 'utf8') : '';
}

async function hostStopped(home: string, root: string, calls: { n: number }): Promise<void> {
  const started = await startMachineDaemon({
    home,
    roots: [root],
    version: 'stopped-team-running',
    startedBy: 'test',
    heartbeatMs: 60_000,
    restoreRetryBudgetMs: 0,
    sendStart: async () => ({ kind: 'bind-failed', reason: 'synthetic send' }),
    initialBusStart: async () => ({ kind: 'locked' }),
    restoreSweep: async () => {
      calls.n += 1;
      return { kind: 'no-recorded-session' };
    },
  });
  expect(started.kind).toBe('serving');
  if (started.kind !== 'serving') return;
  const daemon = started.daemon;
  closers.push(() => daemon.close().then(() => undefined, () => undefined));
}

describe('a stopped team the daemon is hosting', () => {
  test('a bare running session never promotes a stopped row or schedules restore', async () => {
    const { home, root } = scratch();
    const id = stoppedRow(home, root);
    const before = readFileSync(teamsFile(home), 'utf8');
    let probes = 0;
    sessionProbe = (name) => { probes++; return name === 'fixture-session'; };
    const calls = { n: 0 };
    await hostStopped(home, root, calls);
    await until(() => logText(home).includes('automatic restore is disabled'));
    expect(getTeam(home, id)?.lifecycle).toBe('stopped');
    expect(calls.n).toBe(0);
    expect(probes).toBe(0);
    expect(readFileSync(teamsFile(home), 'utf8')).toBe(before);
    expect(logText(home)).not.toContain('stopped to running');
  });

  test('a stopped row whose session is not running is left stopped and restore stays refused', async () => {
    const { home, root } = scratch();
    const id = stoppedRow(home, root);
    const before = readFileSync(teamsFile(home), 'utf8');
    sessionProbe = () => false;
    const calls = { n: 0 };
    await hostStopped(home, root, calls);
    await until(() => logText(home).includes('automatic restore is disabled'));
    expect(calls.n).toBe(0);
    expect(getTeam(home, id)?.lifecycle).toBe('stopped');
    expect(readFileSync(teamsFile(home), 'utf8')).toBe(before);
    expect(logText(home)).not.toContain('stopped to running');
    expect(logText(home)).toContain(`restore ${root}: the registry team is stopped; automatic restore is disabled`);
  });

  test('a complete stop in herdr\'s default session stays stopped, though that session is always up', async () => {
    const { home, root } = scratch();
    const id = stoppedRow(home, root, 'default');
    const before = readFileSync(teamsFile(home), 'utf8');
    sessionProbe = () => true;
    const calls = { n: 0 };
    await hostStopped(home, root, calls);
    await until(() => logText(home).includes('automatic restore is disabled'));
    expect(calls.n).toBe(0);
    expect(getTeam(home, id)?.lifecycle).toBe('stopped');
    expect(readFileSync(teamsFile(home), 'utf8')).toBe(before);
    expect(logText(home)).not.toContain('stopped to running');
  });

  test('a stopped team whose session holds only a person\'s pane stays stopped', async () => {
    const { home, root } = scratch();
    writeFileSync(join(root, '.agents', 'team.yaml'), `${TEAM_YAML}${HUMAN_SEAT}`);
    updateState(join(root, '.agents'), (state) => {
      const current = (state.sessions['fixture-session'] ??= emptySession());
      current.seats.ada = { stage: 'ready', pane: 'pane-ada', workspace: 'ws-ada' };
    });
    const id = stoppedRow(home, root);
    sessionProbe = () => true;
    const calls = { n: 0 };
    await hostStopped(home, root, calls);
    await until(() => logText(home).includes('automatic restore is disabled'));
    expect(calls.n).toBe(0);
    expect(getTeam(home, id)?.lifecycle).toBe('stopped');
    expect(logText(home)).not.toContain('stopped to running');
  });

  test('old non-human seat records beside a person do not revive a stopped team', async () => {
    const { home, root } = scratch();
    writeFileSync(join(root, '.agents', 'team.yaml'), `${TEAM_YAML}${HUMAN_SEAT}`);
    updateState(join(root, '.agents'), (state) => {
      const current = (state.sessions['fixture-session'] ??= emptySession());
      current.seats.ada = { stage: 'ready', pane: 'pane-ada', workspace: 'ws-ada' };
      current.seats['pane-lead'] = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    });
    const id = stoppedRow(home, root);
    sessionProbe = () => true;
    const calls = { n: 0 };
    await hostStopped(home, root, calls);
    await until(() => logText(home).includes('automatic restore is disabled'));
    expect(getTeam(home, id)?.lifecycle).toBe('stopped');
    expect(calls.n).toBe(0);
  });

  test('a stopped row whose stored root is another folder is left unchanged', async () => {
    const { base, home, root } = scratch();
    const id = stoppedRow(home, root);
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(elsewhere);
    upsertTeam(home, id, { root: realpathSync(elsewhere) });
    const before = readFileSync(teamsFile(home), 'utf8');
    sessionProbe = () => true;
    const calls = { n: 0 };
    await hostStopped(home, root, calls);
    await until(() => logText(home).includes('automatic restore is disabled'));
    expect(noteStoppedTeamRunning(home, id, root, 'fixture-session')).toBe(false);
    expect(getTeam(home, id)?.lifecycle).toBe('stopped');
    expect(getTeam(home, id)?.root).toBe(realpathSync(elsewhere));
    expect(readFileSync(teamsFile(home), 'utf8')).toBe(before);
    expect(logText(home)).not.toContain('stopped to running');
  });

  test('an absent row is not created', () => {
    const { home, root } = scratch();
    expect(noteStoppedTeamRunning(home, teamIdOf(root), root, 'fixture-session')).toBe(false);
    expect(existsSync(teamsFile(home))).toBe(false);
    const id = stoppedRow(home, root);
    const before = readFileSync(teamsFile(home), 'utf8');
    expect(noteStoppedTeamRunning(home, 'ffffffffffff', root, 'fixture-session')).toBe(false);
    expect(getTeam(home, 'ffffffffffff')).toBeNull();
    expect(getTeam(home, id)?.lifecycle).toBe('stopped');
    expect(readFileSync(teamsFile(home), 'utf8')).toBe(before);
  });

  test('a defined, running, or archived row is left as it is', () => {
    const { home, root } = scratch();
    const id = stoppedRow(home, root);
    const states: readonly TeamLifecycle[] = ['defined', 'running', 'archived'];
    for (const state of states) {
      setTeamLifecycle(home, id, state);
      const before = readFileSync(teamsFile(home), 'utf8');
      expect(noteStoppedTeamRunning(home, id, root, 'fixture-session')).toBe(false);
      expect(getTeam(home, id)?.lifecycle).toBe(state);
      expect(readFileSync(teamsFile(home), 'utf8')).toBe(before);
    }
  });

  test('automatic restore never uses a session proof to rewrite a stopped record', async () => {
    const { home, root } = scratch();
    const id = stoppedRow(home, root);
    let probes = 0;
    sessionProbe = (name) => {
      probes++;
      expect(name).toBe('fixture-session');
      upsertTeam(home, id, { session: 'other-session' });
      return true;
    };
    const calls = { n: 0 };
    await hostStopped(home, root, calls);
    await until(() => logText(home).includes('automatic restore is disabled'));
    expect(calls.n).toBe(0);
    expect(getTeam(home, id)?.lifecycle).toBe('stopped');
    expect(probes).toBe(0);
    expect(getTeam(home, id)?.session).toBe('fixture-session');
    expect(logText(home)).not.toContain('stopped to running');
  });

  test('a row id that is not the canonical root id is refused by the helper', () => {
    const { home, root } = scratch();
    const canonical = teamIdOf(root);
    const forged = canonical === '000000000000' ? '111111111111' : '000000000000';
    upsertTeam(home, forged, {
      project: 'fixture-crate',
      session: 'fixture-session',
      root,
      lifecycle: 'stopped',
    });
    const before = readFileSync(teamsFile(home), 'utf8');
    expect(noteStoppedTeamRunning(home, forged, root, 'fixture-session')).toBe(false);
    expect(getTeam(home, forged)?.lifecycle).toBe('stopped');
    expect(readFileSync(teamsFile(home), 'utf8')).toBe(before);
  });

  test('an explicit start admits restore without a session-based promotion', async () => {
    const { home, root } = scratch();
    const id = stoppedRow(home, root);
    setTeamLifecycle(home, id, 'running');
    let probes = 0;
    sessionProbe = () => { probes++; return true; };
    const calls = { n: 0 };
    await hostStopped(home, root, calls);
    await until(() => calls.n === 1);
    expect(calls.n).toBe(1);
    expect(getTeam(home, id)?.lifecycle).toBe('running');
    expect(probes).toBe(0);
    expect(logText(home)).not.toContain('stopped to running');
  });
});

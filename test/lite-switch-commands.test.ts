// The Lite command surface: a synthetic caller with no grant, approval or owner record.
// Host reads are scripted; effectful host calls and every credential-store call throw.
import { afterEach, expect, test } from 'bun:test';
import { retireFixtures } from './helpers/retire-fixtures.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runRemove } from '../src/commands/remove.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import { runSwap } from '../src/commands/swap.ts';
import { runUp, type Launch } from '../src/commands/up.ts';
import { runDown, type DownSources } from '../src/commands/down.ts';
import { runStatus } from '../src/commands/status.ts';
import { runConfig } from '../src/commands/config.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { emptySession, updateState } from '../src/state.ts';
import { CLAUDE_IDLE, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T08:00:00Z');
const roots: string[] = [];
const previousLite = process.env.TEAMCLI_LITE;
afterEach(() => {
  if (previousLite === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = previousLite;
  retireFixtures(roots.splice(0));
});
const forbidden = (): never => { throw new Error('fixture reached an effectful host or credential store'); };
const store: OwnerSeatKeyStore = {
  name: 'synthetic-no-store', available: forbidden, create: forbidden, publicKey: forbidden,
  sign: forbidden, pinSet: forbidden, pinGet: forbidden,
};
function scene(lite: boolean) {
  if (lite) process.env.TEAMCLI_LITE = '1'; else delete process.env.TEAMCLI_LITE;
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-commands-')));
  roots.push(base);
  const root = join(base, 'repo'), home = join(base, 'home'), dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, '.config/team'), { recursive: true });
  writeFileSync(join(home, '.config/team/settings.yaml'), 'team-config.source: file\n');
  writeFileSync(join(home, '.config/team/config.yaml'), `lite: ${String(lite)}\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root, stdio: 'ignore' });
  const file = join(dir, 'team.yaml');
  writeFileSync(file, `format: 1
project: fixture
session: fixture
coordinator: lead
operator: lead
trust:
  - ${root}
  - ${join(home, '.config/team/lobby')}
workspace:
  mode: shared
  base: main
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: '5.5'
    launch: claude --model claude-opus-5-5
    channel: off
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: '5.5'
    launch: claude --model claude-opus-5-5
    channel: off
`);
  mkdirSync(join(dir, 'launchers'));
  writeFileSync(join(dir, 'launchers/lite-preset.yaml'), `format: 1
name: lite-preset
kind: preset
harness: claude-code
args: [--model, claude-sonnet-4-6]
writable_folders: [{path: '{root}'}]
seat: {vendor: anthropic, model: Claude Sonnet, version: '4.6', display: Claude Sonnet 4.6}
`);
  updateState(dir, state => {
    const session = state.sessions.fixture = emptySession();
    session.seats.worker = { stage: 'ready', pane: 'fixture-worker', workspace: 'fixture-workspace' };
  });
  const io = testIo(root, { kind: 'owner-no-tty' });
  io.env = { HOME: home, ...(lite ? { TEAMCLI_LITE: '1' } : {}) };
  const launch: Launch = {
    sessionState: () => 'running', startServer: forbidden, sessionUp: () => true,
    createWorkspace: forbidden, paneRun: forbidden, renameAgent: forbidden, closeWorkspace: forbidden,
    agentPanes: () => [], agents: () => [], paneText: () => CLAUDE_IDLE,
    foreground: () => ['claude'], sleep: async () => {}, now: () => NOW, secretStore: null,
  };
  const doctor: DoctorSources = {
    home, now: () => NOW, version: () => '9.9.9', onPath: () => true, loggedIn: () => true,
    herdrVersion: () => '9.9.9', sessionRunning: () => false, command: () => null,
  };
  const down: DownSources = {
    home, ownerSeatStore: store, sessionRunning: () => true, agents: () => [], alive: () => false,
    screen: () => ({ kind: 'idle' }), screenText: () => CLAUDE_IDLE, status: () => 'idle',
    foreground: () => ['claude'], now: () => NOW, standing: () => ({ kind: 'none' }),
  };
  const restart: RestartSources = {
    ...down, home, sessionState: () => 'running', workspaces: () => [], upLaunch: launch, doctor,
    agents: () => [{ name: 'worker', agent: 'claude', pane: 'fixture-worker', workspace: 'fixture-workspace', status: 'idle', cwd: root }],
    machine: () => ({ loadPerCore: 0, memoryFree: 99, diskFree: 1e12, swapTotal: 0, swapFree: 0, swapUsed: 0 }),
  };
  const add: AddSources = {
    home, ownerSeatStore: store, present: false, now: () => NOW, sessionState: () => 'absent',
    agents: () => [], workspaces: () => [], doctor, launch,
    machine: restart.machine, standing: () => ({ kind: 'none' }),
  };
  return { root, home, dir, file, io, launch, doctor, down, restart, add };
}
type Scene = ReturnType<typeof scene>;
const commands: [string, (at: Scene) => Promise<number>][] = [
  ['add', at => runAdd(['new-worker', '--like', 'worker', '--dry-run'], at.io, at.add)],
  ['remove', at => runRemove(['worker', '--dry-run'], at.io, at.down)],
  ['restart', at => runRestart(['worker', '--dry-run'], at.io, at.restart)],
  ['swap', at => runSwap(['worker', 'lite-preset', '--dry-run'], at.io, {
    home: at.home, now: NOW, sources: at.restart, ownerSeatStore: store,
    credentialProbe: () => 'absent', profileCheckRuns: false, secretStore: null,
    presetRestart: forbidden,
  })],
  ['up', at => runUp(['worker', '--dry-run'], at.io, {
    home: at.home, ownerSeatStore: store, now: () => NOW, sessionRunning: () => false,
    sessionState: () => 'absent', agents: () => [], launch: at.launch, doctor: at.doctor,
    standing: () => ({ kind: 'none' }), machine: at.restart.machine,
  })],
  ['down', at => runDown(['--dry-run'], at.io, at.down)],
  ['status', at => runStatus([], at.io, {
    home: at.home, ownerSeatStore: store, now: () => NOW,
    live: () => ({ running: true, agents: [], workspaces: [], screens: {} }),
    branch: () => 'main', standing: () => ({ kind: 'none' }), alive: () => false,
  })],
  ['config set', at => runConfig(['set', 'project', 'renamed'], at.io, {
    home: at.home, ownerSeatStore: store, now: () => NOW,
  })],
];
function pending(home: string): string[] {
  const folder = join(home, '.config/team/action-requests');
  return existsSync(folder) ? readdirSync(folder) : [];
}
for (const [command, run] of commands) {
  test(`Lite off: ${command} retains its refusal without a grant or owner`, async () => {
    const at = scene(false);
    const before = readFileSync(at.file, 'utf8');
    expect(await run(at), at.io.out + at.io.err).not.toBe(0);
    expect(readFileSync(at.file, 'utf8')).toBe(before);
    expect(pending(at.home)).toEqual([]);
  });
  test(`Lite on: ${command} runs without an owner card, grant or approval`, async () => {
    const at = scene(true);
    const before = readFileSync(at.file, 'utf8');
    const code = await run(at);
    // Status preserves its diagnostic exit 1 for the deliberately absent running seats.
    if (command === 'status') {
      expect(code, at.io.out + at.io.err).toBe(1);
      expect(at.io.out).toContain('2 differences');
      expect(at.io.err).not.toContain('not yours to read');
    } else expect(code, at.io.out + at.io.err).toBe(0);
    expect(pending(at.home)).toEqual([]);
    expect(at.io.out + at.io.err).not.toMatch(/owner-seat request|then run:.*--approval|owner NOT notified/);
    if (command === 'config set') expect(readFileSync(at.file, 'utf8')).toContain('project: renamed');
    else expect(readFileSync(at.file, 'utf8')).toBe(before);
  });
}

for (const flag of ['--request', '--approval'] as const) {
  test(`Lite on: add ${flag} creates no owner request or approval wait`, async () => {
    const at = scene(true);
    const args = ['new-worker', '--like', 'worker', '--dry-run', flag];
    if (flag === '--approval') args.push('oa_0123456789abcdef01234567');
    expect(await runAdd(args, at.io, at.add), at.io.out + at.io.err).toBe(0);
    expect(pending(at.home)).toEqual([]);
    expect(at.io.out + at.io.err).not.toMatch(/owner-seat request|then run:.*--approval|owner NOT notified/);
  });
}

test('Lite setting readers: default, machine, entity and explicit environment override', async () => {
  const { readLite } = await import('../src/lite.ts');
  const at = scene(false);
  expect(readLite({ home: at.home, env: {} }).on).toBe(false);
  writeFileSync(join(at.home, '.config/team/config.yaml'), 'lite: true\n');
  expect(readLite({ home: at.home, env: {} })).toMatchObject({ on: true, reason: 'lite', source: 'machine' });
  expect(readLite({ home: at.home, env: { TEAMCLI_LITE: '0' } }).on).toBe(false);
  writeFileSync(join(at.home, '.config/team/config.yaml'), 'lite: false\n');
  mkdirSync(join(at.home, '.config/team/entities'));
  writeFileSync(join(at.home, '.config/team/entities/fixture.yaml'), 'lite: true\n');
  expect(readLite({ home: at.home, entity: 'fixture', env: {} })).toMatchObject({ on: true, source: 'entity' });
  expect(readLite({ home: at.home, entity: 'fixture', team: { lite: false }, env: {} }).on).toBe(false);
  expect(readLite({ home: at.home, team: { lite: false }, env: { TEAMCLI_LITE: '1' } })).toMatchObject({ on: true, source: 'env' });
});

test('Lite emits one explanatory line per process, not per enforcement call', async () => {
  const { noteLiteOnce, resetLiteLogForTests } = await import('../src/lite.ts');
  const at = scene(true);
  const lines: string[] = [];
  resetLiteLogForTests();
  for (let n = 0; n < 4; n++) noteLiteOnce({ home: at.home, env: { TEAMCLI_LITE: '1' } }, { stderr: text => lines.push(text) });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('lite');
  resetLiteLogForTests();
});

test('Lite preserves the protected-checkout landing guard', async () => {
  const { protectedLanding } = await import('../src/worktree/place.ts');
  const at = scene(true);
  expect(protectedLanding(at.root, '.agents/worktrees/unsafe', ['.'])).toBe('.');
  expect(readFileSync(at.file, 'utf8')).toContain('project: fixture');
});

test('Lite preserves cleanup refusal for a path outside the owned scratch folder', async () => {
  const { removeSeatTemp, seatTempOf } = await import('../src/launch/seat-temp.ts');
  const at = scene(true);
  const scratch = seatTempOf(at.home, at.root, 'fixture', 'worker');
  await expect(removeSeatTemp({ ...scratch, path: at.root })).rejects.toThrow();
  expect(existsSync(at.file)).toBe(true);
});

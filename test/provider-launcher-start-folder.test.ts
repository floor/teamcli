// A legacy DeepSeek script seat falls back from Claude channels, so it must start in the
// verified lobby root (which already exists and is pre-trusted) rather than a nonexistent
// `<lobby>/<seat>` subfolder that would make the terminal host fall back to $HOME.
// A shipped `claude-code` provider launcher seat for vendor `deepseek` proves the channel,
// keeps its own `<lobby>/<seat>` subfolder, and carries the channel flag.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { upPlan, type Step, type UpSeat } from '../src/launch/plan.ts';
import { channelLaunchFallback, channelLobbyFolder } from '../src/mcp/launch-config.ts';
import type { SecretStore } from '../src/secrets/store.ts';
import { seatStart } from '../src/worktree/place.ts';

const FLAG = '--dangerously-load-development-channels';
const SESSION = 'synthetic-session';
const LEGACY_DEEPSEEK = 'zsh ~/.config/team/floor/tools/as-account.sh zsh ~/.config/team/floor/tools/claude-deepseek.sh --dangerously-skip-permissions';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function syntheticWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'provider-start-folder-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(home, '.config', 'team', 'entities', 'demo'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(home, '.config', 'team', 'entities', 'demo', 'accounts.yaml'),
    `format: 1\naccounts:\n  deepseek:\n    provider: deepseek\n    endpoint: https://api.deepseek.com/anthropic\n    keychain: deepseek-api-key\n    default_model: deepseek-flash\n    effort_default: high\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1
project: synthetic-project
entity: demo
session: ${SESSION}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
  - ${base}/worktrees
workspace:
  mode: worktree
  base: main
  path: ../worktrees/{task}
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --dangerously-skip-permissions
  - name: ds-legacy
    role: tester
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.0"
    cwd: .
    model_from: launcher
    launch: ${LEGACY_DEEPSEEK}
  - name: ds-shipped
    role: tester
    cli: claude-code
    vendor: deepseek
    launcher: claude-code
    launch: claude
    model: DeepSeek Flash
    version: "4.0"
    cwd: .
`,
  );
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  return { home, root, lobby, team: loaded.team };
}

const fakeStore: SecretStore = {
  read: async () => ({ ok: true, value: 'synthetic-key' }),
  lookupCommand: (name) => ({ ok: true, command: `printf synthetic-${typeof name === 'string' ? name : name.keychain}` }),
};

function createStepOf(steps: readonly Step[], name: string) {
  for (const step of steps) {
    if (step.do?.do === 'create' && step.do.seat === name) return step.do;
  }
  throw new Error(`no create step for ${name}`);
}

function launchStepOf(steps: readonly Step[], name: string) {
  for (const step of steps) {
    if (step.do?.do === 'launch' && step.do.seat === name) return step.do;
  }
  throw new Error(`no launch step for ${name}`);
}

test('legacy DeepSeek script seat starts in the verified lobby root, never a nonexistent subfolder', () => {
  const w = syntheticWorld();
  const seat = w.team.seats.find((s) => s.name === 'ds-legacy')!;
  expect(channelLaunchFallback(w.team, seat, w.root, w.home)).toContain('shipped Claude Code provider launcher');

  const start = seatStart(w.team, seat, w.root, w.home, w.lobby);
  expect('problem' in start).toBe(false);
  if ('problem' in start) return;
  expect(start.cwd).toBe(w.lobby);
  expect(existsSync(start.cwd)).toBe(true);
  expect(start.lobby).toBe(true);

  const canonicalCwd = channelLobbyFolder(w.lobby, seat, w.team, w.root, w.home);
  expect(canonicalCwd).toBe(w.lobby);

  const upSeat: UpSeat = {
    name: seat.name,
    cli: seat.cli,
    launch: seat.launch,
    cwd: canonicalCwd,
    lobby: true,
    label: seat.name,
    displayAgent: 'DeepSeek Flash 4.0',
    model: seat.model,
    version: seat.version,
    rules: 'rules',
    repairLine: '',
    stopped: false,
  };
  const steps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team: w.team,
    seats: [upSeat],
    watchLabel: 'Watch',
    watchAlive: true,
  });
  expect(createStepOf(steps, seat.name).cwd).toBe(w.lobby);
  expect(launchStepOf(steps, seat.name).channel).toBeUndefined();
});

test('shipped claude-code provider launcher for deepseek keeps its own lobby subfolder and channel flag', () => {
  const w = syntheticWorld();
  const seat = w.team.seats.find((s) => s.name === 'ds-shipped')!;
  expect(channelLaunchFallback(w.team, seat, w.root, w.home)).toBeUndefined();

  const start = seatStart(w.team, seat, w.root, w.home, w.lobby);
  expect('problem' in start).toBe(false);
  if ('problem' in start) return;
  const expectedSubfolder = join(w.lobby, seat.name);
  expect(start.cwd).toBe(expectedSubfolder);
  expect(start.lobby).toBe(true);

  const canonicalCwd = channelLobbyFolder(w.lobby, seat, w.team, w.root, w.home);
  expect(canonicalCwd).toBe(expectedSubfolder);

  const upSeat: UpSeat = {
    name: seat.name,
    cli: seat.cli,
    launch: seat.launch,
    launcher: seat.launcher,
    vendor: seat.vendor,
    role: seat.role,
    cwd: canonicalCwd,
    lobby: true,
    label: seat.name,
    displayAgent: 'DeepSeek Flash 4.0',
    model: seat.model,
    version: seat.version,
    rules: 'rules',
    repairLine: '',
    stopped: false,
  };
  const steps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team: w.team,
    seats: [upSeat],
    watchLabel: 'Watch',
    watchAlive: true,
    secretStore: fakeStore,
  });
  expect(createStepOf(steps, seat.name).cwd).toBe(expectedSubfolder);
  const launch = launchStepOf(steps, seat.name);
  expect(launch.channel).toBeDefined();
  expect(launch.command).toContain(FLAG);
  expect(launch.command).toContain('ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic');
});

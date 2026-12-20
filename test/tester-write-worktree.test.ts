// Red-then-green tests for tester seats with `access: write` doing conversion work in
// assigned worktrees under the entity `{worktrees}` folder, while default read-only tester
// seats keep their strict read-only launch flags and receive no `{worktrees}` grant.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateTeamFile } from '../src/file/validate.ts';
import { operatorLaunchDirectories } from '../src/launch/allowed-dirs.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { upPlan } from '../src/launch/plan.ts';
import { parseToml } from '../src/launch/toml.ts';
import { shippedClaudeSettings, shippedEnv, shippedLauncher } from '../src/launchers/shipped.ts';

const made: string[] = [];
const ambientGrokHome = process.env.GROK_HOME;

function tempDir(prefix = 'tester-write-'): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(path);
  return path;
}

afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

afterAll(() => {
  if (ambientGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = ambientGrokHome;
});

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function makeRepoWithCommit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
}

function makeHost(home: string, runs: string[]): Host {
  return {
    home,
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: (_s, _cwd, label) => ({ workspace: `ws-${label}`, pane: `pane-${label}` }),
    paneRun: (_s, pane, command) => { if (pane === 'pane-tester-grok') runs.push(command); return true; },
    typeLine: () => false,
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => [],
    classify: () => 'idle',
    sleep: async () => {},
    now: () => 0,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: () => {},
    log: () => {},
  };
}

describe('Tester seat write access in assigned worktrees', () => {
  test('default tester role stays read-only across shipped launchers and receives no {worktrees} grant', () => {
    expect(shippedLauncher('claude-code', { role: 'tester' })!.argv).toContain('dontAsk');
    expect(shippedClaudeSettings('claude-code', 'tester')).toBeDefined();
    expect(shippedLauncher('grok-build', { role: 'tester' })!.argv).toContain('dontAsk');
    expect(shippedEnv('vibe', { role: 'tester' })).toContain('VIBE_TOOLS__WRITE_FILE__PERMISSION=never');
    expect(shippedEnv('vibe', { role: 'tester' })).toContain('VIBE_OUTSIDE_WORKDIR=deny');
  });

  test('vibe tester with access: write drops WRITE_FILE/EDIT_FILE denials and VIBE_OUTSIDE_WORKDIR=deny', () => {
    const env = shippedEnv('vibe', { role: 'tester', access: 'write', model: 'Mistral Large', version: '4' });
    expect(env).not.toContain('VIBE_TOOLS__WRITE_FILE__PERMISSION=never');
    expect(env).not.toContain('VIBE_TOOLS__EDIT__PERMISSION=never');
    expect(env).not.toContain('VIBE_OUTSIDE_WORKDIR=deny');
    // Builder without explicit access: write keeps VIBE_OUTSIDE_WORKDIR=deny
    expect(shippedEnv('vibe', { role: 'builder', model: 'Mistral Large', version: '4' })).toContain('VIBE_OUTSIDE_WORKDIR=deny');
  });

  test('tester with access: write gets entity {worktrees} (and linked worktree git common dir on Grok) without briefs or main checkout', async () => {
    const base = tempDir();
    const home = join(base, 'home');
    const entityRoot = join(home, 'Code', 'acme');
    const worktreesDir = join(entityRoot, 'worktrees');
    const seatWt = join(worktreesDir, 'tester-grok');
    const otherRepo = join(entityRoot, 'material');
    const otherWt = join(worktreesDir, 'material-pw-batch-07');
    const briefsDir = join(entityRoot, 'briefs');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  root: ${entityRoot}\n  worktrees: ${worktreesDir}\n`);
    mkdirSync(worktreesDir, { recursive: true });
    mkdirSync(briefsDir, { recursive: true });
    mkdirSync(grokHome, { recursive: true });
    process.env.GROK_HOME = grokHome;

    makeRepoWithCommit(entityRoot);
    mkdirSync(join(entityRoot, '.agents'), { recursive: true });
    git(entityRoot, ['worktree', 'add', '-b', 'tester-branch', seatWt]);
    makeRepoWithCommit(otherRepo);
    git(otherRepo, ['worktree', 'add', '-b', 'batch-07', otherWt]);

    const yaml = `format: 1
project: acme
entity: acme
briefs: ${briefsDir}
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

  - role: tester
    name: tester-grok
    label: tester-grok
    cli: grok
    vendor: xai
    model: Grok
    version: "4.7"
    access: write
    launch: grok
    launcher: grok-build

  - role: tester
    name: tester-ro
    label: tester-ro
    cli: grok
    vendor: xai
    model: Grok
    version: "4.7"
    launch: grok
    launcher: grok-build
`;
    const validated = validateTeamFile(yaml, { home });
    if (!validated.ok) throw new Error(validated.errors.map((e) => e.message).join('; '));
    const team = validated.team;

    // Default read-only tester receives no {worktrees} grant.
    expect(operatorLaunchDirectories(home, entityRoot, team, 'tester-ro').readWrite).toEqual([]);
    // Tester with access: write receives {worktrees} (and worktreeContainers), NOT briefs or entity root .git.
    const dirs = operatorLaunchDirectories(home, entityRoot, team, 'tester-grok');
    expect(dirs.readWrite).toEqual([worktreesDir]);
    expect(dirs.worktreeContainers).toEqual([worktreesDir]);
    expect(dirs.readWrite).not.toContain(briefsDir);
    expect(dirs.readWrite).not.toContain(join(entityRoot, '.git'));

    const seat = team.seats.find((s) => s.name === 'tester-grok')!;
    const runs: string[] = [];
    const plan = upPlan({
      root: entityRoot,
      home,
      team,
      session: 'acme',
      sessionRunning: true,
      watchLabel: 'watch',
      seats: [{
        name: seat.name,
        label: seat.label,
        cli: seat.cli,
        cwd: seatWt,
        worktree: seatWt,
        launch: seat.launch,
        launcher: seat.launcher,
        access: seat.access,
        rules: 'Stay within your sandbox.',
        role: seat.role,
        vendor: seat.vendor,
        model: seat.model,
        version: seat.version,
        repairLine: seat.launch,
        stopped: false,
      }],
    });
    await executePlan(plan, 'acme', makeHost(home, runs));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain('--always-approve');
    expect(runs[0]).not.toContain('--deny');

    const toml = parseToml(readFileSync(join(grokHome, 'sandbox.toml'), 'utf8')) as {
      profiles: Record<string, { read_write: string[] }>;
    };
    const readWrite = toml.profiles['team-seat-acme-tester-grok']!.read_write;
    const otherCommon = realpathSync(join(otherRepo, '.git'));
    expect(readWrite).toContain(realpathSync(worktreesDir));
    expect(readWrite).toContain(otherCommon);
    expect(readWrite).not.toContain(realpathSync(otherRepo));
    expect(readWrite).not.toContain(realpathSync(briefsDir));
  });
});

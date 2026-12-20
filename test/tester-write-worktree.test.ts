// Red-then-green tests for per-seat assigned `worktrees` on non-operator `access: write` seats:
// grants ONLY the named worktree(s) and their verified linked Git metadata (never `{worktrees}`,
// sibling worktrees, nested `{worktrees}/briefs`, the team root `.git`, or main checkouts).
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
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

function covers(grants: readonly string[], target: string): boolean {
  const realTarget = realpathSync(target);
  return grants.some((grant) => {
    let realGrant: string;
    try { realGrant = realpathSync(grant); } catch { realGrant = grant; }
    const tail = relative(realGrant, realTarget);
    return tail === '' || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`));
  });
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

describe('Tester seat scoped worktrees with access: write', () => {
  test('default tester stays read-only and Vibe keeps VIBE_OUTSIDE_WORKDIR=deny', () => {
    expect(shippedLauncher('claude-code', { role: 'tester' })!.argv).toContain('dontAsk');
    expect(shippedClaudeSettings('claude-code', 'tester')).toBeDefined();
    expect(shippedLauncher('grok-build', { role: 'tester' })!.argv).toContain('dontAsk');
    expect(shippedEnv('vibe', { role: 'tester' })).toContain('VIBE_TOOLS__WRITE_FILE__PERMISSION=never');
    expect(shippedEnv('vibe', { role: 'tester', access: 'write' })).toContain('VIBE_OUTSIDE_WORKDIR=deny');
  });

  test('schema rejects path traversal or slashes in seat.worktrees', () => {
    const baseYaml = (entry: string) => `format: 1
project: acme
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
    worktrees:
      - ${entry}
    launch: grok
    launcher: grok-build
`;
    expect(validateTeamFile(baseYaml('../escape')).ok).toBe(false);
    expect(validateTeamFile(baseYaml('sub/dir')).ok).toBe(false);
    expect(validateTeamFile(baseYaml('material-pw-batch-07')).ok).toBe(true);
  });

  test('non-operator access: write gets ONLY named worktrees and their git metadata, never {worktrees}, nested briefs, sibling worktrees, team root .git, or main checkout', async () => {
    const base = tempDir();
    const home = join(base, 'home');
    const entityRoot = join(home, 'Code', 'acme');
    const worktreesDir = join(entityRoot, 'worktrees');
    const seatDir = join(base, 'seat-tester-grok');
    const otherRepo = join(entityRoot, 'material');
    const assignedWt = join(worktreesDir, 'material-pw-batch-07');
    const siblingOtherWt = join(worktreesDir, 'material-pw-batch-08');
    const siblingRootWt = join(worktreesDir, 'acme-root-sibling');
    const nestedBriefs = join(worktreesDir, 'briefs');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  root: ${entityRoot}\n  worktrees: ${worktreesDir}\n`);
    mkdirSync(worktreesDir, { recursive: true });
    mkdirSync(seatDir, { recursive: true });
    mkdirSync(nestedBriefs, { recursive: true });
    mkdirSync(grokHome, { recursive: true });
    process.env.GROK_HOME = grokHome;

    makeRepoWithCommit(entityRoot);
    mkdirSync(join(entityRoot, '.agents'), { recursive: true });
    git(entityRoot, ['worktree', 'add', '-b', 'root-sib', siblingRootWt]);
    makeRepoWithCommit(otherRepo);
    git(otherRepo, ['worktree', 'add', '-b', 'batch-07', assignedWt]);
    git(otherRepo, ['worktree', 'add', '-b', 'batch-08', siblingOtherWt]);

    const yaml = `format: 1
project: acme
entity: acme
briefs: ${nestedBriefs}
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
    worktrees:
      - material-pw-batch-07
      - briefs
      - acme-root-sibling
    launch: grok
    launcher: grok-build

  - role: tester
    name: tester-ro
    label: tester-ro
    cli: grok
    vendor: xai
    model: Grok
    version: "4.7"
    worktrees:
      - material-pw-batch-07
    launch: grok
    launcher: grok-build
`;
    const validated = validateTeamFile(yaml, { home });
    if (!validated.ok) throw new Error(validated.errors.map((e) => e.message).join('; '));
    const team = validated.team;

    // Default read-only tester receives nothing even if worktrees is listed.
    expect(operatorLaunchDirectories(home, entityRoot, team, 'tester-ro').readWrite).toEqual([]);

    // Non-operator access: write gets ONLY material-pw-batch-07 (briefs and acme-root-sibling rejected).
    const dirs = operatorLaunchDirectories(home, entityRoot, team, 'tester-grok');
    expect(dirs.readWrite).toEqual([realpathSync(assignedWt)]);
    expect(dirs.worktreeContainers).toEqual([]);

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
        cwd: seatDir,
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
    const rw = toml.profiles['team-seat-acme-tester-grok']!.read_write;
    const otherCommon = realpathSync(join(otherRepo, '.git'));

    // Effective access checks (ancestor-aware!) after expansion and settlement:
    expect(covers(rw, assignedWt)).toBe(true);
    expect(covers(rw, otherCommon)).toBe(true);
    expect(covers(rw, worktreesDir)).toBe(false);
    expect(covers(rw, nestedBriefs)).toBe(false);
    expect(covers(rw, siblingOtherWt)).toBe(false);
    expect(covers(rw, siblingRootWt)).toBe(false);
    expect(covers(rw, join(entityRoot, '.git'))).toBe(false);
    expect(covers(rw, otherRepo)).toBe(false);
  });
});

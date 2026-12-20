// Red-then-green tests for Grok seat friction:
// 1. Builder/operator grok-build seats avoid Bash --deny CLI rules (which make Grok's
//    always-approve prompt on every compound command) and enforce git-push denial per simple
//    command via a guarded seat-owned PreToolUse hook matching Bash|run_terminal_command.
// 2. Linked worktrees (newly created or granted via operator/directory readWrite) receive
//    sandbox read_write grants for their git common dir (needed for packed-refs.lock on
//    branch deletion, plus objects, refs, logs, and worktree admin dir), never the main checkout.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateTeamFile } from '../src/file/validate.ts';
import { githubAppLaunchEnv } from '../src/github-app/launch.ts';
import { commandGuardScriptPath, refusedByGrokPushGuard } from '../src/launch/command-guard.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { gitIdentityFor } from '../src/launch/git-identity.ts';
import { grokSandboxOf, settleGrokSandbox, withGrokWorktreeGitGrants } from '../src/launch/grok-sandbox.ts';
import { upPlan } from '../src/launch/plan.ts';
import { parseToml } from '../src/launch/toml.ts';
import { shippedLauncher } from '../src/launchers/shipped.ts';

const made: string[] = [];
const ambientGrokHome = process.env.GROK_HOME;

function tempDir(prefix = 'grok-friction-'): string {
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

function makeHost(home: string, runs: string[], said: string[]): Host {
  return {
    home,
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: (_s, _cwd, label) => ({ workspace: `ws-${label}`, pane: `pane-${label}` }),
    paneRun: (_s, pane, command) => { if (pane === 'pane-grok-worker') runs.push(command); return true; },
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
    say: (line) => { said.push(line); },
    log: () => {},
  };
}

function makeTeam(role: 'builder' | 'operator' | 'reviewer', seatCwdRel?: string, entity?: string) {
  const yaml = `format: 1
project: acme
${entity === undefined ? '' : `entity: ${entity}\n`}coordinator: lead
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

  - role: ${role}
    name: grok-worker
    label: grok-worker
    cli: grok
    vendor: xai
    model: Grok
    version: "4.7"
${seatCwdRel === undefined ? '' : `    cwd: ${seatCwdRel}\n`}    launch: grok
    launcher: grok-build
`;
  const validated = validateTeamFile(yaml);
  if (!validated.ok) throw new Error(validated.errors.map((e) => e.message).join('; '));
  return validated.team;
}

describe('Fault 1: Grok compound commands do not prompt while git push stays denied', () => {
  test('shipped grok-build builder and operator seats use --always-approve without Bash --deny flags', () => {
    for (const role of ['builder', 'operator'] as const) {
      const def = shippedLauncher('grok-build', { role, version: '4.7' });
      expect(def).not.toBeNull();
      expect(def!.argv).toContain('--always-approve');
      expect(def!.argv).not.toContain('--deny');
    }
    // Read-only seats stay on dontAsk with explicit denials unchanged.
    const reviewer = shippedLauncher('grok-build', { role: 'reviewer', version: '4.7' });
    expect(reviewer!.argv).toContain('--permission-mode');
    expect(reviewer!.argv).toContain('dontAsk');
    expect(reviewer!.argv).toContain('Bash(git push*)');
  });

  test('launching a grok-build builder installs a PreToolUse push-guard hook matching run_terminal_command and Bash that allows compound commands and denies git push', async () => {
    const base = tempDir();
    const home = join(base, 'home');
    const root = join(base, 'project');
    const seatCwd = join(root, 'seat');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(seatCwd, { recursive: true });
    mkdirSync(grokHome, { recursive: true });
    process.env.GROK_HOME = grokHome;

    const team = makeTeam('builder', 'seat');
    const seat = team.seats.find((s) => s.name === 'grok-worker')!;
    const runs: string[] = [];
    const said: string[] = [];

    const plan = upPlan({
      root,
      home,
      team,
      session: 'acme',
      sessionRunning: true,
      watchLabel: 'watch',
      seats: [{
        name: seat.name,
        label: seat.label,
        cli: seat.cli,
        cwd: seatCwd,
        launch: seat.launch,
        launcher: seat.launcher,
        rules: 'Stay within your sandbox.',
        role: seat.role,
        vendor: seat.vendor,
        model: seat.model,
        version: seat.version,
        repairLine: seat.launch,
        stopped: false,
      }],
    });
    await executePlan(plan, 'acme', makeHost(home, runs, said));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain('--always-approve');
    expect(runs[0]).not.toContain('--deny');
    // Layer 2: parse-free GIT_CONFIG pushInsteadOf in launch environment
    expect(runs[0]).toContain('GIT_CONFIG_COUNT=5');
    expect(runs[0]).toContain('GIT_CONFIG_KEY_2=url.refused-push:.pushInsteadOf');
    expect(runs[0]).toContain('GIT_CONFIG_VALUE_2=https://');
    expect(runs[0]).toContain('GIT_CONFIG_KEY_3=url.refused-push:.pushInsteadOf');
    expect(runs[0]).toContain('GIT_CONFIG_VALUE_3=ssh://');
    expect(runs[0]).toContain('GIT_CONFIG_KEY_4=url.refused-push:.pushInsteadOf');
    expect(runs[0]).toContain('GIT_CONFIG_VALUE_4=git@');

    const settingsPath = join(seatCwd, '.claude', 'settings.json');
    expect(existsSync(settingsPath)).toBe(true);
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(settings.permissions).toBeUndefined();
    const preToolUse = settings.hooks?.PreToolUse;
    expect(Array.isArray(preToolUse)).toBe(true);
    expect(preToolUse).toHaveLength(1);
    expect(preToolUse[0].matcher).toBe('Bash|run_terminal_command');
    const hookCmd: string = preToolUse[0].hooks[0].command;
    expect(preToolUse[0].hooks[0].onFailure).toBe('block');

    const runHook = (toolName: 'run_terminal_command' | 'Bash', command: string) => {
      const payload = JSON.stringify({ tool_name: toolName, tool_input: { command } });
      const res = spawnSync('sh', ['-c', hookCmd], { input: payload, encoding: 'utf8' });
      expect(res.status).toBe(0);
      return res.stdout.trim();
    };

    // Layer 1 conservative guard: allows normal compound commands and local git; denies any
    // command containing both `git` and `push` across all lines without fragile shell parsing.
    for (const allowed of [
      'cd /tmp/wt && bun run typecheck && bun test',
      'for f in a.pw.ts b.pw.ts; do\n  bun run scripts/count.ts "$f"\ndone',
      "cat <<'EOF' > /tmp/note.txt\nhello world\nEOF\necho done",
      'cd /tmp/wt && git add -A && git commit -m "fix local workflow"',
      'git -C /tmp/wt merge --ff-only origin/main',
      'git -C /tmp/wt branch -d temp-branch',
      'git -C /tmp/wt checkout HEAD -- src/a.ts',
      'team send orchestrator "all green"',
    ]) {
      expect(refusedByGrokPushGuard(allowed), allowed).toBeNull();
    }
    for (const denied of [
      'git -C /tmp/wt push --help',
      '/usr/bin/git -C /tmp/wt push --help',
      'git push',
      'git push origin main',
      'git -C /tmp/wt push origin feat',
      '/usr/bin/git push origin feat',
      '/opt/homebrew/bin/git -C /tmp/wt push',
      'env GIT_TRACE=1 git push origin feat',
      'cd /tmp/wt && git add . && git commit -m ok && git push',
      'for r in origin; do git push "$r"; done',
      "sh -c 'git push origin main'",
      'echo $(git push)',
      'echo ok && \\\ngit -C /tmp/wt push --help',
      'git -C /tmp/wt \\\npush --help',
      'cat <<EOF\n$(git push)\nEOF',
      'cat <<< foo\ngit -C /tmp/wt push --help',
      'echo "don\'t" && \\\ngit -C /tmp/wt push --help',
      '# comment \\\ngit -C /tmp/wt push --help',
    ]) {
      expect(refusedByGrokPushGuard(denied)?.rule, denied).toBe('git-push');
    }

    // Layer 2 parse-free check: GIT_CONFIG_COUNT=5 rewrites push URLs to refused-push: while fetch still works
    const gitPushEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '5',
      GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'core.sshCommand', GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'url.refused-push:.pushInsteadOf', GIT_CONFIG_VALUE_2: 'https://',
      GIT_CONFIG_KEY_3: 'url.refused-push:.pushInsteadOf', GIT_CONFIG_VALUE_3: 'ssh://',
      GIT_CONFIG_KEY_4: 'url.refused-push:.pushInsteadOf', GIT_CONFIG_VALUE_4: 'git@',
    };
    const pushUrlRepo = join(base, 'push-url-repo');
    makeRepoWithCommit(pushUrlRepo);
    for (const [remoteName, url] of [
      ['r-https', 'https://github.com/example/repo.git'],
      ['r-ssh', 'ssh://git@github.com/example/repo.git'],
      ['r-scp', 'git@github.com:example/repo.git'],
    ] as const) {
      git(pushUrlRepo, ['remote', 'add', remoteName, url]);
      const pushUrl = execFileSync('git', ['-C', pushUrlRepo, 'remote', 'get-url', '--push', remoteName], { env: gitPushEnv, encoding: 'utf8' }).trim();
      const fetchUrl = execFileSync('git', ['-C', pushUrlRepo, 'remote', 'get-url', remoteName], { env: gitPushEnv, encoding: 'utf8' }).trim();
      expect(pushUrl, remoteName).toStartWith('refused-push:');
      expect(fetchUrl, remoteName).toBe(url);
    }

    // End-to-end hook process execution for Grok's actual tool_name ("run_terminal_command") and "Bash"
    expect(runHook('run_terminal_command', 'cd /tmp/wt && for x in a b; do echo "$x"; done')).toBe('');
    expect(runHook('run_terminal_command', 'git -C /tmp/wt status')).toBe('');
    for (const [toolName, denied] of [
      ['run_terminal_command', 'git -C /tmp/wt push --help'],
      ['run_terminal_command', '/usr/bin/git -C /tmp/wt push --help'],
      ['run_terminal_command', 'cat <<< foo\ngit -C /tmp/wt push --help'],
      ['run_terminal_command', 'echo "don\'t" && \\\ngit -C /tmp/wt push --help'],
      ['run_terminal_command', '# comment \\\ngit -C /tmp/wt push --help'],
      ['Bash', 'cat <<< foo\ngit -C /tmp/wt push --help'],
    ] as const) {
      const out = runHook(toolName, denied);
      expect(out, `${toolName}: ${denied}`).not.toBe('');
      const parsed = JSON.parse(out);
      expect(parsed.hookSpecificOutput?.permissionDecision, `${toolName}: ${denied}`).toBe('deny');
    }
  });

  test('Layer 2 pushInsteadOf composes into GitHub App mode and git_identity: entity for Grok while preserving existing helpers', () => {
    const base = tempDir('grok-git-modes-');
    const home = join(base, 'home');
    mkdirSync(join(home, '.config', 'team', 'entities', 'acme'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.config', 'team', 'entities', 'acme', 'identity.yaml'), `format: 1
github:
  account: acme-bot
  author_name: Acme Bot
  author_email: bot@acme.example
  keychain: acme-keychain
  secret: acme-github-token
github_app:
  app_id: "12345"
  keychain: acme-keychain
  secret: GITHUB_APP_PRIVATE_KEY
`, { mode: 0o600 });
    const team = makeTeam('builder', 'seat', 'acme');

    // 1. GitHub App mode
    const appGrok = githubAppLaunchEnv(home, 'acme', 'grok-worker', team, { refusePush: true });
    expect(appGrok.kind).toBe('ok');
    if (appGrok.kind === 'ok') {
      expect(appGrok.envWords).toContain('GIT_CONFIG_COUNT=6');
      expect(appGrok.envWords).toContain('GIT_CONFIG_KEY_0=credential.helper');
      expect(appGrok.envWords).toContain('GIT_CONFIG_KEY_1=core.sshCommand');
      expect(appGrok.envWords).toContain('GIT_CONFIG_KEY_2=credential.https://github.com.helper');
      expect(appGrok.envWords).toContain('GIT_CONFIG_KEY_3=url.refused-push:.pushInsteadOf');
      expect(appGrok.envWords).toContain('GIT_CONFIG_VALUE_3=https://');
      expect(appGrok.envWords).toContain('GIT_CONFIG_KEY_4=url.refused-push:.pushInsteadOf');
      expect(appGrok.envWords).toContain('GIT_CONFIG_VALUE_4=ssh://');
      expect(appGrok.envWords).toContain('GIT_CONFIG_KEY_5=url.refused-push:.pushInsteadOf');
      expect(appGrok.envWords).toContain('GIT_CONFIG_VALUE_5=git@');
    }
    const appOther = githubAppLaunchEnv(home, 'acme', 'grok-worker', team);
    expect(appOther.kind).toBe('ok');
    if (appOther.kind === 'ok') {
      expect(appOther.envWords).toContain('GIT_CONFIG_COUNT=3');
      expect(appOther.envWords.join(' ')).not.toContain('refused-push:');
    }

    // 2. git_identity: entity mode
    const fakeStore = {
      name: 'synthetic',
      lookupCommand: () => ({ ok: true as const, command: 'echo ghp_synthetic_token' }),
    };
    const idGrok = gitIdentityFor(home, 'acme', fakeStore as any, { refusePush: true });
    expect('binding' in idGrok).toBe(true);
    if ('binding' in idGrok) {
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_COUNT=8');
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_KEY_1=credential.https://github.com.helper');
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_KEY_4=core.sshCommand');
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_KEY_5=url.refused-push:.pushInsteadOf');
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_VALUE_5=https://');
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_KEY_6=url.refused-push:.pushInsteadOf');
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_VALUE_6=ssh://');
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_KEY_7=url.refused-push:.pushInsteadOf');
      expect(idGrok.binding.setup).toContain('GIT_CONFIG_VALUE_7=git@');
    }
    const idOther = gitIdentityFor(home, 'acme', fakeStore as any);
    expect('binding' in idOther).toBe(true);
    if ('binding' in idOther) {
      expect(idOther.binding.setup).toContain('GIT_CONFIG_COUNT=5');
      expect(idOther.binding.setup).not.toContain('refused-push:');
    }
  });
});

describe('Fault 2: Linked worktree git writes (including packed-refs.lock) are granted in Grok sandbox', () => {
  test('a newly created linked worktree (worktreeToCreate) receives common dir and worktree admin grants without the main checkout', async () => {
    const base = tempDir();
    const home = join(base, 'home');
    const root = join(base, 'repo');
    const wt = join(base, 'seat-wt');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(grokHome, { recursive: true });
    process.env.GROK_HOME = grokHome;
    makeRepoWithCommit(root);
    mkdirSync(join(root, '.agents'), { recursive: true });

    const team = makeTeam('builder');
    const seat = team.seats.find((s) => s.name === 'grok-worker')!;
    const runs: string[] = [];
    const said: string[] = [];

    // Plan BEFORE the linked worktree exists (worktreeToCreate: true)
    const plan = upPlan({
      root,
      home,
      team,
      session: 'acme',
      sessionRunning: true,
      watchLabel: 'watch',
      seats: [{
        name: seat.name,
        label: seat.label,
        cli: seat.cli,
        cwd: wt,
        worktree: wt,
        worktreeToCreate: true,
        launch: seat.launch,
        launcher: seat.launcher,
        rules: 'Stay within your sandbox.',
        role: seat.role,
        vendor: seat.vendor,
        model: seat.model,
        version: seat.version,
        repairLine: seat.launch,
        stopped: false,
      }],
    });

    // Now create the linked worktree before executePlan runs (as add/restart does)
    git(root, ['worktree', 'add', '-b', 'seat-branch', wt]);

    await executePlan(plan, 'acme', makeHost(home, runs, said));
    expect(runs).toHaveLength(1);

    const toml = parseToml(readFileSync(join(grokHome, 'sandbox.toml'), 'utf8')) as {
      profiles: Record<string, { read_write: string[] }>;
    };
    const readWrite = toml.profiles['team-seat-acme-grok-worker']!.read_write;
    const common = realpathSync(join(root, '.git'));
    const gitDir = realpathSync(join(common, 'worktrees', 'seat-wt'));

    expect(readWrite).toContain(realpathSync(wt));
    expect(readWrite).toContain(common);
    expect(readWrite).toContain(join(common, 'objects'));
    expect(readWrite).toContain(join(common, 'refs'));
    expect(readWrite).toContain(join(common, 'logs'));
    expect(readWrite).toContain(gitDir);
    // Main checkout is never granted.
    expect(readWrite).not.toContain(realpathSync(root));
  });

  test('an operator seat granted a worktrees directory containing another repo linked worktree receives that repo common dir without the main checkout', async () => {
    const base = tempDir();
    const home = join(base, 'home');
    const entityRoot = join(home, 'Code', 'acme');
    const root = entityRoot;
    const worktreesDir = join(entityRoot, 'worktrees');
    const seatWt = join(worktreesDir, 'acme-op');
    const otherRepo = join(entityRoot, 'material');
    const otherWt = join(worktreesDir, 'material-pw-batch-02');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  root: ${entityRoot}\n  worktrees: ${worktreesDir}\n`);
    mkdirSync(worktreesDir, { recursive: true });
    mkdirSync(grokHome, { recursive: true });
    process.env.GROK_HOME = grokHome;

    makeRepoWithCommit(root);
    mkdirSync(join(root, '.agents'), { recursive: true });
    git(root, ['worktree', 'add', '-b', 'op-branch', seatWt]);

    makeRepoWithCommit(otherRepo);
    git(otherRepo, ['worktree', 'add', '-b', 'batch-02', otherWt]);

    const team = makeTeam('operator', undefined, 'acme');
    const seat = team.seats.find((s) => s.name === 'grok-worker')!;
    const runs: string[] = [];
    const said: string[] = [];

    const plan = upPlan({
      root,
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
        rules: 'Stay within your sandbox.',
        role: seat.role,
        vendor: seat.vendor,
        model: seat.model,
        version: seat.version,
        repairLine: seat.launch,
        stopped: false,
      }],
    });

    await executePlan(plan, 'acme', makeHost(home, runs, said));
    expect(runs).toHaveLength(1);

    const toml = parseToml(readFileSync(join(grokHome, 'sandbox.toml'), 'utf8')) as {
      profiles: Record<string, { read_write: string[] }>;
    };
    const readWrite = toml.profiles['team-seat-acme-grok-worker']!.read_write;
    const otherCommon = realpathSync(join(otherRepo, '.git'));

    expect(readWrite).toContain(otherCommon);
    expect(readWrite).toContain(join(otherCommon, 'objects'));
    expect(readWrite).toContain(join(otherCommon, 'refs'));
    expect(readWrite).toContain(join(otherCommon, 'logs'));
    expect(readWrite).toContain(join(otherCommon, 'worktrees'));
    // Main checkout of material is never granted.
    expect(readWrite).not.toContain(realpathSync(otherRepo));
  });

  test('granting a single linked worktree grants its common dir and own worktree folder, never the main checkout', () => {
    const base = tempDir();
    const home = join(base, 'home');
    const root = join(base, 'team-repo');
    const seatWt = join(base, 'seat-wt');
    const otherRepo = join(base, 'other-repo');
    const otherWt = join(base, 'other-wt');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(grokHome, { recursive: true });
    makeRepoWithCommit(root);
    git(root, ['worktree', 'add', '-b', 'seat-b', seatWt]);
    makeRepoWithCommit(otherRepo);
    git(otherRepo, ['worktree', 'add', '-b', 'other-b', otherWt]);

    const sandbox = grokSandboxOf({
      home, root, project: 'acme', seat: 'grok-worker', session: 'acme',
      cwd: seatWt, worktree: seatWt, grokHome,
    });
    const expanded = withGrokWorktreeGitGrants(sandbox, home, [otherWt]);
    const otherCommon = realpathSync(join(otherRepo, '.git'));
    const otherGitDir = realpathSync(join(otherCommon, 'worktrees', 'other-wt'));

    expect(expanded.readWrite).toContain(otherCommon);
    expect(expanded.readWrite).toContain(join(otherCommon, 'objects'));
    expect(expanded.readWrite).toContain(join(otherCommon, 'refs'));
    expect(expanded.readWrite).toContain(join(otherCommon, 'logs'));
    expect(expanded.readWrite).toContain(otherGitDir);
    expect(expanded.readWrite).not.toContain(realpathSync(otherRepo));
  });

  test('negative split-directory fixture: separate-git-dir under main/worktrees/admin is not treated as a linked worktree', () => {
    const base = tempDir();
    const home = join(base, 'home');
    const root = join(base, 'team-repo');
    const seatWt = join(base, 'seat-wt');
    const mainDir = join(base, 'main');
    const separateGitDir = join(mainDir, 'worktrees', 'admin');
    const splitWt = join(base, 'split-checkout');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(join(mainDir, 'worktrees'), { recursive: true });
    mkdirSync(splitWt, { recursive: true });
    mkdirSync(grokHome, { recursive: true });
    makeRepoWithCommit(root);
    git(root, ['worktree', 'add', '-b', 'seat-b', seatWt]);
    git(splitWt, ['init', `--separate-git-dir=${separateGitDir}`, '-b', 'main']);

    const sandbox = grokSandboxOf({
      home, root, project: 'acme', seat: 'grok-worker', session: 'acme',
      cwd: seatWt, worktree: seatWt, grokHome,
    });
    const expanded = withGrokWorktreeGitGrants(sandbox, home, [splitWt]);
    const mainReal = realpathSync(mainDir);

    for (const forbidden of [mainReal, join(mainReal, 'objects'), join(mainReal, 'refs'), join(mainReal, 'logs')]) {
      expect(expanded.readWrite).not.toContain(forbidden);
      expect(expanded.prepare).not.toContain(forbidden);
    }
  });

  test('reciprocal gitdir pointing to .git.old instead of .git receives no common grant', () => {
    const base = tempDir();
    const home = join(base, 'home');
    const root = join(base, 'team-repo');
    const seatWt = join(base, 'seat-wt');
    const otherRepo = join(base, 'other-repo');
    const otherWt = join(base, 'other-wt');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(grokHome, { recursive: true });
    makeRepoWithCommit(root);
    git(root, ['worktree', 'add', '-b', 'seat-b', seatWt]);
    makeRepoWithCommit(otherRepo);
    git(otherRepo, ['worktree', 'add', '-b', 'other-b', otherWt]);

    const otherCommon = realpathSync(join(otherRepo, '.git'));
    const otherGitDir = realpathSync(join(otherCommon, 'worktrees', 'other-wt'));
    writeFileSync(join(otherGitDir, 'gitdir'), `${join(realpathSync(otherWt), '.git.old')}\n`);

    const sandbox = grokSandboxOf({
      home, root, project: 'acme', seat: 'grok-worker', session: 'acme',
      cwd: seatWt, worktree: seatWt, grokHome,
    });
    const expanded = withGrokWorktreeGitGrants(sandbox, home, [otherWt]);
    expect(expanded.readWrite).not.toContain(otherCommon);
    expect(expanded.readWrite).not.toContain(otherGitDir);
  });

  test('redirected logs symlink outside common dir is omitted from readWrite and prepare across planning, direct, container, and settlement', () => {
    const base = tempDir();
    const home = join(base, 'home');
    const root = join(base, 'team-repo');
    const seatWt = join(base, 'seat-wt');
    const otherRepo = join(base, 'other-repo');
    const container = join(base, 'wt-container');
    const otherWt = join(container, 'other-wt');
    const externalArchive = join(otherRepo, 'log-archive');
    const grokHome = join(base, 'grok-home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(container, { recursive: true });
    mkdirSync(grokHome, { recursive: true });
    makeRepoWithCommit(root);
    git(root, ['worktree', 'add', '-b', 'seat-b', seatWt]);
    makeRepoWithCommit(otherRepo);
    mkdirSync(externalArchive, { recursive: true });
    const otherCommon = realpathSync(join(otherRepo, '.git'));
    rmSync(join(otherCommon, 'logs'), { recursive: true, force: true });
    symlinkSync(externalArchive, join(otherCommon, 'logs'));
    git(otherRepo, ['worktree', 'add', '-b', 'other-b', otherWt]);

    const archiveReal = realpathSync(externalArchive);
    // 1. Planning path (grokSandboxOf directly on otherWt)
    const planned = grokSandboxOf({
      home, root: otherRepo, project: 'acme', seat: 'grok-worker', session: 'acme',
      cwd: otherWt, worktree: otherWt, grokHome,
    });
    expect(planned.readWrite).not.toContain(archiveReal);
    expect(planned.prepare).not.toContain(archiveReal);

    // 2. Direct expansion + settlement
    const seatSandbox = grokSandboxOf({
      home, root, project: 'acme', seat: 'grok-worker', session: 'acme',
      cwd: seatWt, worktree: seatWt, grokHome,
    });
    const directExpanded = withGrokWorktreeGitGrants(seatSandbox, home, [otherWt]);
    expect(directExpanded.readWrite).toContain(otherCommon);
    expect(directExpanded.readWrite).not.toContain(archiveReal);
    expect(directExpanded.prepare).not.toContain(archiveReal);
    const directSettled = settleGrokSandbox(directExpanded);
    expect(directSettled.ok).toBe(true);
    if (directSettled.ok) expect(directSettled.sandbox.readWrite).not.toContain(archiveReal);

    // 3. Explicit container expansion + settlement
    const containerExpanded = withGrokWorktreeGitGrants(seatSandbox, home, [container], [container]);
    expect(containerExpanded.readWrite).toContain(otherCommon);
    expect(containerExpanded.readWrite).not.toContain(archiveReal);
    expect(containerExpanded.prepare).not.toContain(archiveReal);
    const containerSettled = settleGrokSandbox(containerExpanded);
    expect(containerSettled.ok).toBe(true);
    if (containerSettled.ok) expect(containerSettled.sandbox.readWrite).not.toContain(archiveReal);
  });

  test('customized private .claude/settings.json with guard flag, custom interpreter, or extra timeout property is refused and unchanged byte-for-byte', async () => {
    const script = commandGuardScriptPath()!;
    for (const [label, customDoc] of [
      ['custom-command', {
        hooks: {
          PreToolUse: [{
            matcher: 'Bash|run_terminal_command',
            hooks: [{ type: 'command', command: '/usr/local/bin/my-hook --grok-push-guard', onFailure: 'block' }],
          }],
        },
      }],
      ['custom-interpreter', {
        hooks: {
          PreToolUse: [{
            matcher: 'Bash|run_terminal_command',
            hooks: [{
              type: 'command',
              command: `/tmp/custom-runner ${script} --project acme --root /tmp/p --home /tmp/h --session acme --seat grok-worker --grok-push-guard`,
              onFailure: 'block',
            }],
          }],
        },
      }],
      ['extra-timeout', {
        hooks: {
          PreToolUse: [{
            matcher: 'Bash|run_terminal_command',
            hooks: [{
              type: 'command',
              command: '/bin/sh /tmp/seat-programs/runner.sh command-guard --project acme --root /tmp/p --home /tmp/h --session acme --seat grok-worker --grok-push-guard',
              onFailure: 'block',
              timeout: 10,
            }],
          }],
        },
      }],
    ] as const) {
      const base = tempDir(`grok-custom-${label}-`);
      const home = join(base, 'home');
      const root = join(base, 'project');
      const seatCwd = join(root, 'seat');
      const grokHome = join(base, 'grok-home');
      mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
      mkdirSync(join(root, '.agents'), { recursive: true });
      mkdirSync(join(seatCwd, '.claude'), { recursive: true, mode: 0o700 });
      mkdirSync(grokHome, { recursive: true });
      process.env.GROK_HOME = grokHome;

      const settingsPath = join(seatCwd, '.claude', 'settings.json');
      const before = `${JSON.stringify(customDoc, null, 2)}\n`;
      writeFileSync(settingsPath, before, { mode: 0o600 });

      const team = makeTeam('builder', 'seat');
      const seat = team.seats.find((s) => s.name === 'grok-worker')!;
      const runs: string[] = [];
      const said: string[] = [];
      const plan = upPlan({
        root, home, team, session: 'acme', sessionRunning: true, watchLabel: 'watch',
        seats: [{
          name: seat.name, label: seat.label, cli: seat.cli, cwd: seatCwd,
          launch: seat.launch, launcher: seat.launcher, rules: 'Stay within your sandbox.',
          role: seat.role, vendor: seat.vendor, model: seat.model, version: seat.version,
          repairLine: seat.launch, stopped: false,
        }],
      });
      await executePlan(plan, 'acme', makeHost(home, runs, said));
      expect(runs, label).toHaveLength(0);
      expect(readFileSync(settingsPath, 'utf8'), label).toBe(before);
    }
  });
});

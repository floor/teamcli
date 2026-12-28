import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codex } from '../src/cli/codex.ts';
import { which } from '../src/process.ts';

test('Codex starts in a linked worktree without granting the shared Git directory', () => {
  const box = realpathSync(mkdtempSync(join(tmpdir(), 't1-git-')));
  const root = join(box, 'root');
  const cwd = join(box, 'linked');
  const gitDir = join(root, '.git');
  const env = { ...process.env, XDG_CONFIG_HOME: join(box, 'config'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => {
    const run = spawnSync('git', args, { env, encoding: 'utf8' });
    expect(run.stderr && run.status !== 0 ? run.stderr : run.status).toBe(0);
    return run.stdout.trim();
  };
  const who = ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid'];
  git('init', '-q', '-b', 'main', root);
  git('-C', root, ...who, 'commit', '--allow-empty', '-qm', 'initial');
  git('-C', root, 'worktree', 'add', '-q', '-b', 'seat/test', cwd);
  function profile(write: string[]) {
    const args = codex.argv({
      cwd, write, gitDir, read: [root], promptFile: '/in', socket: '/socket', bypass: false,
      conversation: { id: 'test', resume: false },
      recipe: { lab: 'test', cli: 'codex', model: 'test', account: 'test' },
      role: { name: 'builder', dir: cwd, brief: '', read: [], write: ['worktree'], run: ['git'], deny: [], extra: {}, ssh: false },
    });
    return args.find(s => s.startsWith('permissions.team.filesystem='))!;
  }
  const permissions = profile([cwd]);
  if (process.platform === 'linux') {
    expect(permissions).toContain(JSON.stringify(cwd) + '="write"');
    expect(permissions).not.toContain(gitDir);
    expect(permissions).toContain(JSON.stringify(':root') + '="read"');
    if (which('codex')) {
      writeFileSync(join(cwd, 'AGENTS.md'), 'linked instructions');
      const read = spawnSync('codex', ['sandbox', '-P', 'team', '-c', permissions, '--', 'cat', 'AGENTS.md'],
        { cwd, env: { ...env, TMPDIR: cwd }, encoding: 'utf8', timeout: 10000 });
      expect(read.stderr).toBe('');
      expect(read.status).toBe(0);
      expect(read.stdout).toBe('linked instructions');
    }
    return;
  }
  for (const name of ['worktrees/linked/index.lock', 'objects', 'refs/heads/seat/test', 'refs/heads/seat/test.lock', 'logs/refs/heads/seat/test']) {
    expect(permissions).toContain(JSON.stringify(join(gitDir, name)) + '="write"');
  }
  for (const name of ['', 'config', 'hooks', 'refs/heads', 'refs/heads/main', 'worktrees', 'worktrees/linked', 'worktrees/linked/HEAD', 'worktrees/linked/gitdir']) {
    expect(permissions).not.toContain(JSON.stringify(join(gitDir, name)) + '="write"');
  }
  expect(profile([])).not.toContain(gitDir);
  if (process.platform === 'darwin' && which('codex')) {
    const sandbox = (...args: string[]) => {
      const result = spawnSync('codex', ['sandbox', '-P', 'team', '-c', permissions, '--', 'git', ...args],
        { cwd, env: { ...env, TMPDIR: cwd }, encoding: 'utf8', timeout: 10000 });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    };
    writeFileSync(join(cwd, 'example'), 'test');
    sandbox('add', '--', 'example');
    sandbox(...who, 'commit', '-qm', 'linked');
    expect(git('-C', cwd, 'show', 'HEAD:example')).toBe('test');
    expect(git('-C', root, 'log', '-1', '--format=%s')).toBe('initial');
    for (const name of ['refs/heads/main.lock', 'config.lock', 'worktrees/linked/gitdir.lock']) {
      const probe = spawnSync('codex', ['sandbox', '-P', 'team', '-c', permissions, '--', 'touch', join(gitDir, name)],
        { cwd, env: { ...env, TMPDIR: cwd }, encoding: 'utf8', timeout: 10000 });
      expect(probe.status).toBe(1);
      expect(probe.stderr).toMatch(/not permitted|permission denied/i);
    }
  }
  writeFileSync(join(gitDir, 'worktrees/linked/HEAD'), 'ref: refs/heads/../../config\n');
  expect(profile([cwd])).not.toContain(gitDir);
}, 30000);

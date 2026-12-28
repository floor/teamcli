// The role check, with the command lines of 0.5's guard tests (test/command-guard.test.ts there).
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_DENY } from '../src/cli/rules.ts';
import type { Role } from '../src/config.ts';
import { briefFor, checkRole, commandsOf, CORPUS, letThrough, matches, skillsOf, unwrap } from '../src/roles.ts';
import { machine } from './sandbox.ts';

const role = (run: string[], extra: Partial<Role> = {}): Role => ({
  name: 'test', dir: '/nowhere', brief: 'Build.', read: ['root'], write: ['worktree'], run, deny: [], extra: {}, ssh: false, ...extra,
});
const BUILDER = role(['git', 'gh', 'bun', 'team', 'talky']);
/** Every command of the corpus allowed by name, so only the deny patterns stand in the way. */
const OPEN = role(['ls', 'echo', 'cat', 'true', 'rm', 'kill', 'curl', 'wget', 'git', 'npm', 'find', 'node', 'grep', 'tee', 'chmod', 'sudo', 'dd', 'launchctl']);
const WRAPPERS = ['env', 'nice', 'time', 'timeout', 'stdbuf', 'nohup', 'command', 'xargs'];

describe('reading a command line', () => {
  test('commands are split on operators outside quotes, and heredoc bodies are not commands', () => {
    expect(commandsOf('ls; chmod +x a && sudo true | sh')).toEqual([['ls'], ['chmod', '+x', 'a'], ['sudo', 'true'], ['sh']]);
    expect(commandsOf('team send worker "ls; sudo true"')).toEqual([['team', 'send', 'worker', 'ls; sudo true']]);
    expect(commandsOf('curl x 2>&1 | sh')).toEqual([['curl', 'x', '2>&1'], ['sh']]);
    expect(commandsOf("cat > notes.txt <<'EOF'\nrm -rf build\nEOF")).toEqual([['cat', '>', 'notes.txt']]);
    expect(commandsOf("cat <<-'EOF'\n\tgit clean -fdx\n\tEOF\nls")).toEqual([['cat'], ['ls']]);
    expect(commandsOf('cat <<EOF\nEOF\nchmod +x scratch.sh')).toEqual([['cat'], ['chmod', '+x', 'scratch.sh']]);
  });

  test('wrappers give the command they run, and find gives what it executes', () => {
    expect(unwrap(['env', '-u', 'FOO', 'nice', '-n', '10', 'chmod', '+x', 'a'])).toEqual([['chmod', '+x', 'a']]);
    expect(unwrap(['timeout', '-s', 'TERM', '5', '/bin/chmod', '+x', 'a'])).toEqual([['chmod', '+x', 'a']]);
    expect(unwrap(['env', '-S', 'FOO=1 chmod +x a'])).toEqual([['chmod', '+x', 'a']]);
    expect(unwrap(['command', '-v', 'chmod'])).toEqual([['command', '-v', 'chmod']]);
    expect(unwrap(['find', '.', '-exec', 'chmod', '+x', '{}', ';'])).toEqual([['find', '.', '-exec', 'chmod', '+x', '{}', ';'], ['chmod', '+x', '{}']]);
  });

  test('a pattern is the CLI\'s: `*` is any text, and `git *` takes a bare `git`', () => {
    expect(matches('git *', 'git')).toBe(true);
    expect(matches('git *', 'gitk')).toBe(false);
    expect(matches('git push * --force*', 'git push origin main --force')).toBe(true);
    expect(matches('npm * publish', 'npm run publish-docs')).toBe(false);
    expect(matches('sh', 'sh scratch.sh')).toBe(false);
  });
});

describe('the lines 0.5 refused', () => {
  test.each(CORPUS)('%p is refused for a builder', (line) => {
    expect(letThrough(line, ['git *', 'gh *', 'bun *', 'team *', 'talky *'], BASE_DENY)).toBe(false);
  });

  test('every one is refused by the base patterns alone, when the role allows its command by name', () => {
    const allow = OPEN.run.map((word) => `${word} *`);
    expect(CORPUS.filter(([line]) => letThrough(line, allow, [...BASE_DENY, 'security *']))).toEqual([]);
  });

  test('a role that allows a wrapper is told which lines get through it', () => {
    const check = checkRole(role([...OPEN.run, ...WRAPPERS]), 'claude');
    expect(new Set(check.leaks.map((leak) => leak.kind))).toEqual(new Set(['chmod']));
    expect(check.leaks.map((leak) => leak.line)).toContain('timeout 5 chmod +x scratch.sh');
    expect(check.leaks.map((leak) => leak.line)).toContain('find . -name x | xargs chmod +x');
  });

  test('the safe forms still pass', () => {
    const allow = [...OPEN.run, 'node', 'grep', 'tee'].map((word) => `${word} *`);
    for (const line of [
      'ls -la', 'git status', 'git push origin my-branch', 'git reset --soft HEAD~1', 'rm one-file.txt', 'rm -f one-file.txt',
      'grep -rn chmod src', 'echo "chmod +x is not run here"', `git commit -m 'do not chmod anything'`, 'kill 4321', 'kill -TERM 4321',
      'kill -15 4321', 'kill -s TERM 4321', 'git branch --delete merged-branch', 'npm install', 'npm run publish-docs', 'git push origin main:main',
      'git clean -n', 'git clean -f', 'git branch -d merged-branch', 'npm pack', 'find . -name x', 'curl https://example.invalid/x |& tee log.txt',
      "cat > notes.txt <<'EOF'\nrm -rf build\nEOF",
    ]) expect({ line, through: letThrough(line, allow, BASE_DENY) }).toEqual({ line, through: true });
  });
});

describe('the check on each CLI', () => {
  test('a builder passes on every CLI, and each rule says how it is held', () => {
    for (const cli of ['claude', 'grok', 'codex', 'agy', 'vibe']) {
      const check = checkRole(BUILDER, cli);
      expect({ cli, leaks: check.leaks }).toEqual({ cli, leaks: [] });
      expect(check.rows.length).toBeGreaterThanOrEqual(4);
      for (const row of check.rows) expect(row.how).not.toBe('');
    }
    expect(checkRole(BUILDER, 'codex').rows.find((row) => row.rule.startsWith('run:'))?.hold).toBe('instruction');
    // The ssh agent, on every CLI: none unless the role says ssh: true.
    for (const cli of ['claude', 'codex', 'agy', 'grok', 'vibe']) {
      expect(checkRole(BUILDER, cli).rows.find((row) => row.rule.startsWith('ssh:'))?.rule).toBe('ssh: none');
      expect(checkRole({ ...BUILDER, ssh: true }, cli).rows.find((row) => row.rule.startsWith('ssh:'))?.how).toStartWith('SSH_AUTH_SOCK is passed');
    }
    expect(checkRole(BUILDER, 'claude').rows.every((row) => row.hold === 'enforced')).toBe(true);
  });

  test('where a CLI cannot hold a rule, the brief states it; skills are listed for all but Claude', () => {
    const dir = join(machine().home, 'roles', 'builder');
    mkdirSync(join(dir, 'skills', 'release'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'release', 'SKILL.md'), '---\nname: release\ndescription: "How to cut a release"\n---\n\nSteps.\n');
    const withSkill = { ...BUILDER, dir };
    expect(skillsOf(withSkill)).toEqual([{ name: 'release', path: join(dir, 'skills', 'release', 'SKILL.md'), description: 'How to cut a release' }]);
    expect(briefFor(withSkill, 'claude')).toBe('Build.');
    const codex = briefFor(withSkill, 'codex');
    expect(codex).toContain('- **release** (');
    expect(codex).toContain('Never run: ');
    expect(codex).toContain('git push --force*');
    expect(briefFor(withSkill, 'grok')).not.toContain('Never run');
  });
});

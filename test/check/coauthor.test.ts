import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBody, runCheck } from '../../src/check/run.ts';
import { loadConfig } from '../../src/commands/check.ts';
import { commits } from '../../src/commands/commits.ts';
import { createRepository, type Repository } from './repository.ts';

/** This repository's own team file, the one CI checks with. */
const TEAM_FILE = fileURLToPath(new URL('../../.github/policy.yaml', import.meta.url));

/** The rule as `check` prints it: the pattern's source, byte for byte. */
let RULE: string;

/** The notice this repository's own team file carries: it still spells the lead `coordinator:`. */

/** A signature of the file's coordinator seat, which passes the signature rule. */
const SIGNATURE = 'Agent: Claude Opus 5.5 · coordinator';

const ALLOWED = [
  'Co-authored-by: Claude <noreply@anthropic.com>',
  'Co-authored-by: Codex <noreply@openai.com>',
  'Co-authored-by: Cursor Agent <cursoragent@cursor.com>',
  'Co-authored-by: gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>',
];
const exactCases: Array<{ line: string; hash: string }> = [];
const nearMisses: Array<{ line: string; hash: string }> = [];
let tester = '';
let seatNamed = '';

type Name = 'old' | 'upper' | 'lower' | 'mixed' | 'shout' | 'mention' | 'normal' | 'merge';

/** Each spelling of the trailer, and the commit that carries it. */
const TRAILERS = [
  { name: 'upper', spelling: 'Co-authored-by', subject: 'feat: a trailer in its usual case' },
  { name: 'lower', spelling: 'co-authored-by', subject: 'feat: the trailer in lower case' },
  { name: 'mixed', spelling: 'Co-Authored-By', subject: 'feat: the trailer in mixed case' },
  { name: 'shout', spelling: 'CO-AUTHORED-BY', subject: 'feat: the trailer in capitals' },
] as const;

const coauthor = (spelling: string) => `${spelling}: Someone <someone@example.com>`;

let repo: Repository;
let home: string;
const hash = {} as Record<Name, string>;

beforeAll(() => {
  repo = createRepository();
  home = mkdtempSync(join(tmpdir(), 'team-coauthor-home-'));
  const loaded = loadConfig(repo.path, TEAM_FILE, home);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const pattern = loaded.config.forbiddenPublic.find(source => source.includes('[Cc][Oo]-[Aa]'));
  if (pattern === undefined) throw new Error('the checking policy must keep a co-author prohibition');
  RULE = `forbidden pattern ${pattern}`;
  hash.old = repo.commit('chore: the base, always skipped');

  for (const { name, spelling, subject } of TRAILERS) {
    hash[name] = repo.commit(`${subject}\n\n${SIGNATURE}\n${coauthor(spelling)}`);
  }

  hash.mention = repo.commit(
    [
      'feat: the words in a sentence',
      '',
      'We discussed the co-authored-by line in review,',
      'co-authored-by mentions in prose stay prose.',
      '',
      SIGNATURE,
    ].join('\n'),
  );
  hash.normal = repo.commit(`feat: a clean one\n\n${SIGNATURE}`);

  repo.git('switch', '--quiet', '-c', 'side', hash.old);
  repo.commit(`feat: on the side\n\n${SIGNATURE}`);
  repo.git('switch', '--quiet', 'main');
  repo.git('merge', '--quiet', '--no-ff', '--no-gpg-sign', '-m', `Merge side\n\n${coauthor('Co-authored-by')}`, 'side');
  hash.merge = repo.git('rev-parse', 'HEAD');
  for (const line of ALLOWED) {
    exactCases.push({ line, hash: repo.commit(`test: an exact vendor trailer\n\n${SIGNATURE}\n${line}`, undefined, true) });
    for (const miss of [
      line.replace('Co-authored-by:', 'co-authored-by:'),
      line.replace('Co-authored-by:', 'Co-Authored-By:'),
      line.replace(/: (.)/, (_prefix, name: string) => ': ' + (name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase())),
      line.replace(' <', ' Extra <'),
      line.replace('<', '<other+'),
      line + ' extra',
      line + ' ',
      ' ' + line,
    ]) nearMisses.push({ line: miss, hash: repo.commit(`test: an inexact vendor trailer\n\n${SIGNATURE}\n${miss}`, undefined, true) });
  }
  tester = repo.commit(`test: credit a second agent\n\n${SIGNATURE}\nAgent: Grok 4.7 · tester`);
  seatNamed = repo.commit(`test: reject a seat in a co-author\n\n${SIGNATURE}\nCo-authored-by: Someone (worker-sample, Grok 4.7) <noreply@anthropic.com>`);
});

afterAll(() => {
  repo.remove();
  rmSync(home, { recursive: true, force: true });
});

/** The command as CI runs it: this repository's file, on a commit of the temporary repository. */
async function run(argv: string[]) {
  let stdout = '';
  let stderr = '';
  const io = {
    stdout: (text: string) => void (stdout += text),
    stderr: (text: string) => void (stderr += text),
    cwd: repo.path,
    env: {},
    stdinIsTTY: false,
  };
  const code = await commits(['check', ...argv], io, (cwd, file) => loadConfig(cwd, file, home));
  return { code, stdout, stderr };
}

/** One named commit, with the file's `since` overridden: its hash is not in the temporary repository. */
const runOne = (name: Name) => run([hash[name], '--since', hash.old, '--file', TEAM_FILE]);

describe('a Co-authored-by trailer in this repository', () => {
  test('each of the four exact vendor lines passes', () => {
    const loaded = loadConfig(repo.path, TEAM_FILE, home);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    for (const sample of exactCases) {
      const report = runCheck({ ...loaded.config, since: undefined }, { cwd: repo.path, ref: sample.hash });
      expect(report.commits[0]?.findings, sample.line).toEqual([]);
      expect(report.ok, sample.line).toBe(true);
    }
  });

  test('case, name, address, suffix and whitespace near misses are refused', () => {
    const loaded = loadConfig(repo.path, TEAM_FILE, home);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    for (const sample of nearMisses) {
      const report = runCheck({ ...loaded.config, since: undefined }, { cwd: repo.path, ref: sample.hash });
      expect(report.commits[0]?.findings.some(f => f.kind === 'forbidden'), sample.line).toBe(true);
      expect(report.ok, sample.line).toBe(false);
    }
  });

  test('body checks preserve exact exceptions and refuse trailing text or whitespace', () => {
    const loaded = loadConfig(repo.path, TEAM_FILE, home);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    const signature = '**Agent:** Claude Opus 5.5 · coordinator';
    for (const line of ALLOWED) {
      expect(checkBody(loaded.config, `${line}\n\n${signature}`)).toEqual([]);
      for (const suffix of [' extra', ' ', '\t']) {
        expect(checkBody(loaded.config, `${line}${suffix}\n\n${signature}`).some(f => f.kind === 'forbidden')).toBe(true);
      }
    }
  });

  test('the policy records Grok as a tester for a second Agent trailer', async () => {
    const loaded = loadConfig(repo.path, TEAM_FILE, home);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    expect(loaded.config.ledger).toContainEqual({ display: 'Grok 4.7', model: 'Grok', version: '4.7', role: 'tester' });
    const ran = await run([tester, '--since', hash.old, '--file', TEAM_FILE]);
    expect(ran.code, ran.stdout + ran.stderr).toBe(0);
  });

  test('a seat name in a co-author line is refused', async () => {
    const ran = await run([seatNamed, '--since', hash.old, '--file', TEAM_FILE]);
    expect(ran.code, ran.stdout + ran.stderr).toBe(1);
  });

  for (const { name, spelling, subject } of TRAILERS) {
    test(`is refused in ${spelling}, and the commit and the rule are named`, async () => {
      const result = await runOne(name);
      expect(result).toEqual({
        code: 1,
        stdout: [
          'COMMIT      STATUS   DETAIL',
          `${hash[name].slice(0, 10)}  refused  ${subject}`,
          `difference: commit ${hash[name].slice(0, 10)} "${subject}", line 4: ${RULE} — "${coauthor(spelling)}"`,
          '  repair: rewrite the commit message so the line no longer matches (git rebase --interactive, then reword)',
          '  who: any seat',
          'team commits check: 1 commit checked: 1 commit refused',
          '',
        ].join('\n'),
        stderr: '',
      });
    });
  }

  test('the signature still passes: the only finding is the forbidden trailer', () => {
    const loaded = loadConfig(repo.path, TEAM_FILE, home);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    const report = runCheck(
      { ...loaded.config, since: undefined },
      { cwd: repo.path, ref: hash.upper },
    );
    expect(report.commits[0]?.findings.map((finding) => finding.kind)).toEqual(['forbidden']);
    expect(report.ok).toBe(false);
  });

  test('the words mid-sentence, even at the start of a line, are not a trailer', async () => {
    const result = await runOne('mention');
    expect(result).toEqual({
      code: 0,
      stdout: [
        'COMMIT      STATUS  DETAIL',
        `${hash.mention.slice(0, 10)}  ok      feat: the words in a sentence`,
        'team commits check: 1 commit checked: ok',
        '',
      ].join('\n'),
      stderr: '',
    });
  });

  test('a clean commit passes', async () => {
    const result = await runOne('normal');
    expect(result).toEqual({
      code: 0,
      stdout: [
        'COMMIT      STATUS  DETAIL',
        `${hash.normal.slice(0, 10)}  ok      feat: a clean one`,
        'team commits check: 1 commit checked: ok',
        '',
      ].join('\n'),
      stderr: '',
    });
  });

  test('a merge carrying the trailer is refused too, though a merge needs no signature', async () => {
    const result = await runOne('merge');
    expect(result).toEqual({
      code: 1,
      stdout: [
        'COMMIT      STATUS   DETAIL',
        `${hash.merge.slice(0, 10)}  refused  Merge side`,
        `difference: commit ${hash.merge.slice(0, 10)} "Merge side", line 3: ${RULE} — "Co-authored-by: Someone <someone@example.com>"`,
        '  repair: rewrite the commit message so the line no longer matches (git rebase --interactive, then reword)',
        '  who: any seat',
        'team commits check: 1 commit checked, 1 by a human or a merge: 1 commit refused',
        '',
      ].join('\n'),
      stderr: '',
    });
  });
});

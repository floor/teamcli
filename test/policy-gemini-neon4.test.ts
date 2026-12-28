// Regression tests for this repository's own checking policy: the Gemini Neon 4 builder
// signer and the single co-author exception its GitHub-assisted commits require. The
// coupling is mechanical: the exact bot line is admitted only beside its exact paired
// signature in one final trailer block, exactly once per message — duplicates, prose
// occurrences, other signatures and pull request bodies keep the ban. The ledger, the
// pairing of model, version and role, and every other forbidden pattern are unchanged.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forbiddenPatterns, type CheckConfig } from '../src/check/config.ts';
import { checkSignature, findForbidden, splitLines } from '../src/check/message.ts';
import { applyCoauthorExceptions } from '../src/check/message.ts';
import { readPolicyFile } from '../src/check/policy.ts';
import { renderings } from '../src/check/signature.ts';

const REPO = join(import.meta.dir, '..');
const CLI = join(REPO, 'src/cli.ts');

/** The exact attribution GitHub appends to gemini-code-assist commits, canonical bytes. */
const BOT_LINE = [
  'Co-authored-by: gemini-code-assist[bot] ',
  '<176961590+gemini-code-assist[bot]@users.noreply.github.com>',
].join('');
const PAIRED_SIGNATURE = 'Agent: Gemini Neon 4 · builder';

const created: string[] = [];
afterEach(() => {
  for (const root of created.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'team-policy-neon4-'));
  created.push(root);
  return root;
}

function policy(): { config: CheckConfig } {
  const read = readPolicyFile(REPO, '.github/policy.yaml');
  if (read === null || !read.ok) throw new Error(`the repository policy did not parse: ${JSON.stringify(read)}`);
  return { config: read.config };
}

/** The final trailer block as git reads it: the last paragraph, only when every one of
 *  its lines is a trailer (a token without spaces, a colon, a value). Byte exact —
 *  no trailing-space trimming, because git reads raw bytes and so does the exception. */
function gitTrailersOf(message: string): string[] {
  const lines = message.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === '') end--;
  let start = end;
  while (start > 0 && lines[start - 1]!.trim() !== '') start--;
  const block = lines.slice(start, end);
  const shaped = block.every((line) => /^[^ :\t]+: \S/.test(line));
  return shaped ? block : [];
}

/** Every finding a commit message would raise, with git's own reading of its trailers. */
function commitFindings(message: string) {
  const { config } = policy();
  const lines = splitLines(message);
  const trailers = gitTrailersOf(message);
  return [
    ...applyCoauthorExceptions(findForbidden(lines, forbiddenPatterns(config)), { lines, trailers, exceptions: config.coauthorExceptions }),
    ...checkSignature({ lines, rule: config.commits, ledger: config.ledger, trailers }),
  ];
}

/** subject, one final trailer block, exactly as the assisted commits lay it out. */
function withTrailerBlock(trailer: string): string {
  return `chore: candidate\n\n${trailer}\n`;
}

describe('the repository policy admits Gemini Neon 4 as a builder', () => {
  test('the ledger renders the new signature and keeps the identities admitted before', () => {
    const { config } = policy();
    const accepted = renderings(config.commits.template, config.ledger);
    expect(accepted.has(PAIRED_SIGNATURE)).toBe(true);
    expect(accepted.has('Agent: GLM 5.3 · reviewer')).toBe(true);
    expect(accepted.has('Agent: Gemini 4 Argon · builder')).toBe(true);
  });

  test('the policy declares exactly one co-author exception, paired with that signer', () => {
    const { config } = policy();
    expect(config.coauthorExceptions).toEqual([{ coauthor: BOT_LINE, signature: PAIRED_SIGNATURE }]);
  });

  test('a policy whose exception pairs a signature no signer renders does not load', () => {
    const text = readFileSync(join(REPO, '.github/policy.yaml'), 'utf8').replace(
      `signature: "${PAIRED_SIGNATURE}"`,
      'signature: "Agent: Nobody 9 · builder"',
    );
    const root = scratch();
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(join(root, '.github/policy.yaml'), text);
    const read = readPolicyFile(root, '.github/policy.yaml');
    expect(read === null || !read.ok).toBe(true);
  });

  test('other Gemini Neon roles stay unknown: the model, version and role must pair', () => {
    const findings = commitFindings(withTrailerBlock(`${BOT_LINE}\nAgent: Gemini Neon 4 · reviewer`));
    expect(findings.some((finding) => finding.kind === 'signature-unknown')).toBe(true);
  });

  test('the exact bot line beside its paired signature in one final trailer block passes', () => {
    expect(commitFindings(withTrailerBlock(`${BOT_LINE}\n${PAIRED_SIGNATURE}`))).toEqual([]);
  });

  test('a second Agent trailer beside the pairing stays forbidden, whatever it signs', () => {
    for (const dual of [
      `${BOT_LINE}\nAgent: GLM 5.3 · reviewer\n${PAIRED_SIGNATURE}`,
      `${BOT_LINE}\n${PAIRED_SIGNATURE}\n${PAIRED_SIGNATURE}`,
    ]) {
      const findings = commitFindings(withTrailerBlock(dual));
      expect(findings.some((finding) => finding.kind === 'forbidden' && finding.text === BOT_LINE)).toBe(true);
    }
  });
});

describe('the co-author exception is mechanically coupled to its pairing', () => {
  test('the exact bot line with any other signature stays forbidden', () => {
    const findings = commitFindings(withTrailerBlock(`${BOT_LINE}\nAgent: GLM 5.3 · reviewer`));
    expect(findings.some((finding) => finding.kind === 'forbidden' && finding.text === BOT_LINE)).toBe(true);
  });

  test('the exact bot line outside the final trailer block stays forbidden', () => {
    const findings = commitFindings(`chore: candidate\n\n${BOT_LINE}\n\n${PAIRED_SIGNATURE}\n`);
    expect(findings.some((finding) => finding.kind === 'forbidden' && finding.text === BOT_LINE)).toBe(true);
  });

  test('a duplicated bot line stays forbidden, wherever the copies sit', () => {
    const findings = commitFindings(`chore: candidate\n\n${BOT_LINE}\n${BOT_LINE}\n${PAIRED_SIGNATURE}\n`);
    expect(findings.filter((finding) => finding.kind === 'forbidden' && finding.text === BOT_LINE).length).toBe(2);
  });

  test('a bot line with a trailing space does not match the exception', () => {
    const findings = commitFindings(withTrailerBlock(`${BOT_LINE} \n${PAIRED_SIGNATURE}`));
    expect(findings.some((finding) => finding.kind === 'forbidden')).toBe(true);
  });

  test('arbitrary co-authors, wrong ids, wrong capitalization and truncation stay forbidden', () => {
    for (const bad of [
      'Co-authored-by: Someone Else <else@example.com>',
      'Co-authored-by: gemini-code-assist[bot] <176961591+gemini-code-assist[bot]@users.noreply.github.com>',
      'Co-authored-by: gemini-code-assist[bot]',
      'CO-AUTHORED-BY: gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>',
      'co-authored-by: gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>',
      `${BOT_LINE} and more`,
    ]) {
      const findings = commitFindings(withTrailerBlock(`${bad}\n${PAIRED_SIGNATURE}`));
      expect(findings.some((finding) => finding.kind === 'forbidden' && finding.text === bad)).toBe(true);
    }
  });

  test('pull request bodies never receive the exception', () => {
    const { config } = policy();
    const body = `Release notes\n\n${BOT_LINE}\n\n**Agent:** Gemini Neon 4 · builder`;
    const lines = splitLines(body);
    const findings = applyCoauthorExceptions(findForbidden(lines, forbiddenPatterns(config)), { lines, exceptions: config.coauthorExceptions });
    expect(findings.some((finding) => finding.kind === 'forbidden' && finding.text === BOT_LINE)).toBe(true);
  });

  test('without the exception every signature faces the same co-author ban as before', () => {
    const findings = commitFindings(withTrailerBlock('Co-authored-by: Someone Else <else@example.com>\nAgent: GLM 5.3 · reviewer'));
    expect(findings.some((finding) => finding.kind === 'forbidden')).toBe(true);
    expect(commitFindings(withTrailerBlock('Agent: GLM 5.3 · reviewer'))).toEqual([]);
  });
});

describe('the re-authored 0.5.27 candidate form passes the checker against this policy', () => {
  test('end to end, with an isolated home and the real CLI', () => {
    const home = scratch();
    const root = scratch();
    const git = (...args: string[]): void => {
      const run = Bun.spawnSync(['git', ...args], { cwd: root, env: { ...process.env, HOME: home } });
      if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr.toString()}`);
    };
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(join(root, 'README.md'), 'Synthetic repository.\n');
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=agent@example.com', '-c', 'user.name=Agent', 'commit', '-q', '-m', 'chore: base\n\nAgent: GLM 5.3 · reviewer\n');
    const base = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root }).stdout.toString().trim();
    writeFileSync(join(root, '.github/policy.yaml'), readFileSync(join(REPO, '.github/policy.yaml'), 'utf8'));
    // The exact trailer block of the unpublished 0.5.27 candidate, in the re-authored
    // form it will carry once this policy lands: a non-exempt agent author, the
    // required bot attribution directly above the builder signature, one final block.
    writeFileSync(join(root, 'candidate.txt'), '0.5.27\n');
    git('add', '-A');
    git('-c', 'user.email=agent@example.com', '-c', 'user.name=Agent', 'commit', '-q', '-m', `chore: candidate 0.5.27\n\n${BOT_LINE}\n${PAIRED_SIGNATURE}\n`);

    const run = (args: string[]): { code: number; out: string } => {
      const result = Bun.spawnSync([process.execPath, CLI, ...args], {
        cwd: root,
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, 'config'),
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      });
      return { code: result.exitCode ?? -1, out: result.stdout.toString() + result.stderr.toString() };
    };

    // --since overrides the policy's history marker, which names a commit of this
    // repository and cannot exist in the synthetic one; every rule under test —
    // the signers, the pairing and the coupled co-author exception — is read from
    // the repository's own policy file, byte for byte.
    const args = ['check', `${base}..HEAD`, '--since', base, '--file', '.github/policy.yaml'];
    const passing = run(args);
    expect(passing.code).toBe(0);
    expect(passing.out).toContain('ok');

    writeFileSync(join(root, 'tamper.txt'), 'tamper\n');
    git('add', '-A');
    git('-c', 'user.email=agent@example.com', '-c', 'user.name=Agent', 'commit', '-q', '-m', `chore: tamper\n\n${BOT_LINE}\nAgent: GLM 5.3 · reviewer\n`);
    const coupled = run(args);
    expect(coupled.code).not.toBe(0);
    expect(coupled.out).toContain('forbidden pattern');

    // A human-authored commit keeps the co-author ban even with the full pairing:
    // the exception belongs to signed agent work only. The human address is read
    // from the policy's own humans list, never spelled out here. Checked on that
    // commit alone.
    const humanEmail = policy().config.humans[0] ?? 'human@example.invalid';
    writeFileSync(join(root, 'human.txt'), 'human\n');
    git('add', '-A');
    git('-c', `user.email=${humanEmail}`, '-c', 'user.name=Owner', 'commit', '-q', '-m', `chore: human\n\n${BOT_LINE}\n${PAIRED_SIGNATURE}\n`);
    const human = run(['check', 'HEAD^..HEAD', '--since', 'HEAD^', '--file', '.github/policy.yaml']);
    expect(human.code).not.toBe(0);
    expect(human.out).toContain('forbidden pattern');

    // A human-authored commit with the bot line but WITHOUT its paired signature keeps
    // the ban, and so does a merge commit even with the full pairing.
    writeFileSync(join(root, 'lonely.txt'), 'lonely\n');
    git('add', '-A');
    git('-c', `user.email=${humanEmail}`, '-c', 'user.name=Owner', 'commit', '-q', '-m', `chore: lonely\n\n${BOT_LINE}\n`);
    const lonely = run(['check', 'HEAD^..HEAD', '--since', 'HEAD^', '--file', '.github/policy.yaml']);
    expect(lonely.code).not.toBe(0);
    expect(lonely.out).toContain('forbidden pattern');

    git('checkout', '-q', '-b', 'merge-side', 'HEAD~2');
    writeFileSync(join(root, 'side.txt'), 'side\n');
    git('add', '-A');
    git('-c', 'user.email=agent@example.com', '-c', 'user.name=Agent', 'commit', '-q', '-m', 'chore: side\n\nAgent: GLM 5.3 · reviewer\n');
    git('checkout', '-q', '-');
    git('-c', 'user.email=agent@example.com', '-c', 'user.name=Agent', 'merge', '-q', '--no-ff', '-m', `chore: merge\n\n${BOT_LINE}\n${PAIRED_SIGNATURE}\n`, 'merge-side');
    const merged = run(['check', 'HEAD^1..HEAD', '--since', 'HEAD^1', '--file', '.github/policy.yaml']);
    expect(merged.code).not.toBe(0);
    expect(merged.out).toContain('forbidden pattern');
  });
});

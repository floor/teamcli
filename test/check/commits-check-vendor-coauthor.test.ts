// `team commits check` and `checkBody` share one vendor co-author source (`src/file/signature.ts`):
// under a blanket `Co-authored-by:` prohibition in either a check policy or a team file, the four
// exact documented vendor lines pass, while seat-name trailers, near variants, and targeted bans
// are refused.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBody, runCheck } from '../../src/check/run.ts';
import { loadConfig } from '../../src/commands/check.ts';
import { commits } from '../../src/commands/commits.ts';
import { vendorCoAuthor } from '../../src/file/signature.ts';
import { createRepository, type Repository } from './repository.ts';

const SIGNATURE = 'Agent: Claude Opus 5.5 · builder';
const BLANKET = '^[Cc][Oo]-[Aa][Uu][Tt][Hh][Oo][Rr][Ee][Dd]-[Bb][Yy]:';
const POLICY_PATH = fileURLToPath(new URL('../../.github/policy.yaml', import.meta.url));

const EXACT_VENDORS = ['anthropic', 'openai', 'cursor', 'google'] as const;
const EXACT_LINES = EXACT_VENDORS.map((vendor) => {
  const line = vendorCoAuthor(vendor);
  if (line === null) throw new Error(`missing vendor co-author for ${vendor}`);
  return line;
});

let repo: Repository;
let home: string;
let policyFile: string;
let teamFile: string;
let targetedPolicyFile: string;
let baseHash: string;
const exactHashes: Array<{ line: string; hash: string }> = [];
const variantHashes: Array<{ line: string; hash: string }> = [];
let seatNameHash: string;

beforeAll(() => {
  repo = createRepository();
  home = mkdtempSync(join(tmpdir(), 'team-commits-vendor-coauthor-'));
  baseHash = repo.commit('chore: base');

  policyFile = join(home, 'policy.yaml');
  writeFileSync(policyFile, [
    'kind: "check-policy"',
    'project: "fixture"',
    'visibility: "public"',
    'identity:',
    '  humans: []',
    '  forbidden_public:',
    `    - ${JSON.stringify(BLANKET)}`,
    'signers:',
    '  - { display: "Claude Opus 5.5", role: "builder", model: "Claude Opus", version: "5.5" }',
    '',
  ].join('\n'));

  teamFile = join(home, 'team.yaml');
  writeFileSync(teamFile, [
    'format: 1',
    'project: fixture',
    'session: fixture',
    'visibility: public',
    'coordinator: lead',
    'operator: lead',
    'workspace:',
    '  mode: shared',
    'identity:',
    '  forbidden_public:',
    `    - ${JSON.stringify(BLANKET)}`,
    'seats:',
    '  - name: lead',
    '    role: builder',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude',
    '',
  ].join('\n'));

  targetedPolicyFile = join(home, 'targeted-policy.yaml');
  writeFileSync(targetedPolicyFile, [
    'kind: "check-policy"',
    'project: "fixture"',
    'visibility: "public"',
    'identity:',
    '  humans: []',
    '  forbidden_public:',
    '    - "noreply@openai\\\\.com"',
    'signers:',
    '  - { display: "Claude Opus 5.5", role: "builder", model: "Claude Opus", version: "5.5" }',
    '',
  ].join('\n'));

  for (const line of EXACT_LINES) {
    exactHashes.push({
      line,
      hash: repo.commit(`feat: exact vendor co-author\n\n${SIGNATURE}\n${line}`, undefined, true),
    });
    for (const variant of [
      line.replace('Co-authored-by:', 'co-authored-by:'),
      line.replace('Co-authored-by:', 'Co-Authored-By:'),
      line.replace(/: (.)/, (_m, c: string) => `: ${c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()}`),
      line.replace(' <', ' Extra <'),
      line.replace('<', '<other+'),
      `${line} extra`,
      `${line} `,
      ` ${line}`,
    ]) {
      variantHashes.push({
        line: variant,
        hash: repo.commit(`feat: near variant co-author\n\n${SIGNATURE}\n${variant}`, undefined, true),
      });
    }
  }
  seatNameHash = repo.commit(
    `feat: seat-name co-author\n\n${SIGNATURE}\nCo-authored-by: Someone (worker-sample, Grok 4.7) <noreply@anthropic.com>`,
    undefined,
    true,
  );
});

afterAll(() => {
  repo.remove();
  rmSync(home, { recursive: true, force: true });
});

async function runCommitsCheck(hash: string, file: string) {
  let stdout = '';
  let stderr = '';
  const code = await commits(
    ['check', hash, '--since', baseHash, '--file', file],
    {
      stdout: (s) => void (stdout += s),
      stderr: (s) => void (stderr += s),
      cwd: repo.path,
      env: {},
      stdinIsTTY: false,
    },
    (cwd, f) => loadConfig(cwd, f, home),
  );
  return { code, stdout, stderr };
}

describe('commits check applies shared vendor co-author exceptions under blanket prohibitions', () => {
  test('the four exact vendor co-author lines pass under a blanket policy file and team file', async () => {
    for (const file of [policyFile, teamFile]) {
      for (const sample of exactHashes) {
        const res = await runCommitsCheck(sample.hash, file);
        expect(res.code, `${file} / ${sample.line}\n${res.stdout}${res.stderr}`).toBe(0);
      }
    }
  });

  test('a seat-name co-author line fails under the blanket policy and team file', async () => {
    for (const file of [policyFile, teamFile]) {
      const res = await runCommitsCheck(seatNameHash, file);
      expect(res.code, `${file}\n${res.stdout}${res.stderr}`).toBe(1);
      expect(res.stdout).toContain('forbidden pattern');
    }
  });

  test('every near variant (case, name, address, trailing text, leading/trailing whitespace) fails', () => {
    const loaded = loadConfig(repo.path, policyFile, home);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    for (const sample of variantHashes) {
      const report = runCheck({ ...loaded.config, since: undefined }, { cwd: repo.path, ref: sample.hash });
      expect(report.ok, sample.line).toBe(false);
      expect(report.commits[0]?.findings.some((f) => f.kind === 'forbidden'), sample.line).toBe(true);
    }
    const prSig = '**Agent:** Claude Opus 5.5 · builder';
    for (const line of EXACT_LINES) {
      expect(checkBody(loaded.config, `${line}\n\n${prSig}`)).toEqual([]);
      expect(checkBody(loaded.config, `${line} \n\n${prSig}`).some((f) => f.kind === 'forbidden')).toBe(true);
      expect(checkBody(loaded.config, ` ${line}\n\n${prSig}`).some((f) => f.kind === 'forbidden')).toBe(true);
    }
  });

  test('a targeted vendor address ban still refuses that vendor', async () => {
    const codexSample = exactHashes.find((s) => s.line.includes('noreply@openai.com'))!;
    const res = await runCommitsCheck(codexSample.hash, targetedPolicyFile);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('forbidden pattern');
  });

  test('.github/policy.yaml uses the blanket rule without duplicating the four vendor co-author addresses', () => {
    const text = readFileSync(POLICY_PATH, 'utf8');
    expect(text).not.toContain('noreply@anthropic');
    expect(text).not.toContain('noreply@openai');
    expect(text).not.toContain('cursoragent@cursor');
    expect(text).not.toContain('gemini-code-assist');
  });
});

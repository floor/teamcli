// Independent end-to-end attack tests for the lead-only `gh api` write allowance (#772):
// team-file spellings, origin URL forms, cwd/placeholder resolution, and narrowed policies.
// Synthetic fixtures under the system temp dir only; no network, no real repos or homes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalOf } from '../src/approve/approval.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { storePath, writeApproval } from '../src/store/store.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HOOK = join(ROOT, 'src', 'launch', 'command-guard-hook.ts');

const bash = (command: string, cwd?: string) => ({
  tool_name: 'Bash',
  tool_input: { command },
  ...(cwd ? { cwd } : {}),
});

function runHook(payload: unknown, args: readonly string[], cwd?: string): string {
  const result = spawnSync(process.execPath, [HOOK, ...args], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    cwd,
  });
  expect(result.status).toBe(0);
  return result.stdout;
}

const NOW = new Date('2026-12-10T10:30:00Z');

const seatList = [
  'seats:',
  '  - name: lead-seat',
  '    role: coordinator',
  '    cli: claude-code',
  '    vendor: test',
  '    model: Test',
  '    version: "1"',
  '    launch: claude',
  '    leads: true',
  '  - name: worker-seat',
  '    role: implementer',
  '    cli: claude-code',
  '    vendor: test',
  '    model: Test',
  '    version: "1"',
  '    launch: claude',
  '',
].join('\n');

const teamYaml = [
  'format: 1',
  'project: material',
  'session: test-session',
  'operator: lead-seat',
  'workspace:',
  '  mode: shared',
  seatList,
].join('\n');

// The legacy spelling: no `leads: true` mark, the top-level key names the lead.
const legacyTeamYaml = teamYaml.replace('    leads: true\n', '').replace(
  'operator: lead-seat',
  'operator: lead-seat\ncoordinator: lead-seat',
);

describe('command-guard-hook: lead-github-writes attack fixtures', () => {
  let base: string;
  let root: string;
  let home: string;

  const hookArgs = (seat: string) => [
    '--project', 'material', '--root', root, '--home', home, '--session', 'test-session', '--seat', seat,
  ];

  const PATCH = 'gh api -X PATCH repos/floor/material/issues/1492 -f status="In progress"';
  const POST = 'gh api -X POST repos/floor/material/milestones -f title=v0.6.0';

  const setup = (teamText: string = teamYaml, origin: string | null = 'https://github.com/floor/material.git') => {
    writeFileSync(join(root, '.agents', 'team.yaml'), teamText);
    if (origin !== null) execFileSync('git', ['-C', root, 'remote', 'add', 'origin', origin]);
    const checked = validateTeamFile(teamText, { home, root });
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    writeApproval(storePath('material', root, home), { approval: approvalOf(checked.team, root, NOW), file: teamText }, checked.team.seats, home, NOW);
  };

  const denyRule = (payload: unknown, seat: string, cwd?: string): string => {
    const raw = runHook(payload, hookArgs(seat), cwd);
    // An allowed call prints nothing; a refusal prints the deny JSON.
    const out = raw === '' ? null : JSON.parse(raw);
    expect(out?.hookSpecificOutput?.permissionDecision, JSON.stringify(payload)).toBe('deny');
    return out?.hookSpecificOutput?.permissionDecisionReason ?? '';
  };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-gh-attacks-')));
    root = join(base, 'repo');
    home = join(base, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '-q', root]);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  test('allows the lead named by the legacy coordinator: spelling', () => {
    setup(legacyTeamYaml);
    expect(runHook(bash(PATCH, root), hookArgs('lead-seat'), root)).toBe('');
    expect(runHook(bash(POST, root), hookArgs('lead-seat'), root)).toBe('');
  });

  test('refuses a seat when the team file names another lead', () => {
    setup(teamYaml.replaceAll('lead-seat', 'other-lead').replace('other-lead\n    role: implementer', 'lead-seat\n    role: implementer'));
    denyRule(bash(PATCH, root), 'lead-seat', root);
  });

  test('fails closed when team.yaml is missing or the origin remote is absent', () => {
    setup();
    rmSync(join(root, '.agents', 'team.yaml'));
    denyRule(bash(PATCH, root), 'lead-seat', root);
    writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml);
    execFileSync('git', ['-C', root, 'remote', 'remove', 'origin']);
    denyRule(bash(PATCH, root), 'lead-seat', root);
  });

  test('accepts the own repo in every github.com remote spelling', () => {
    setup();
    const spellings = [
      'git@github.com:floor/material.git',
      'git@github.com:floor/material',
      'ssh://git@github.com/floor/material',
      'ssh://git@github.com/floor/material.git',
      'https://github.com/floor/material',
      'https://github.com/floor/material.git/',
      'HTTPS://GITHUB.COM/Floor/Material.GIT',
      'https://github.com/floor/material.git',
    ];
    for (const url of spellings) {
      execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', url]);
      expect(runHook(bash(PATCH, root), hookArgs('lead-seat'), root), url).toBe('');
    }
  });

  test('fails closed on non-github.com and non-standard remotes', () => {
    setup();
    const foreign = [
      'https://github.com.evil.example/floor/material',
      'https://gitlab.com/floor/material.git',
      'ssh://git@github.com:22/floor/material',
      'https://github.com/floor',
      'https://github.com/floor/material/issues',
      'git@github.com:floor',
    ];
    for (const url of foreign) {
      execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', url]);
      denyRule(bash(PATCH, root), 'lead-seat', root);
      denyRule(bash(POST, root), 'lead-seat', root);
    }
  });

  test('narrows each policy value independently through the signed chain', () => {
    setup();
    const milestonesOnly = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: ['milestones'] },
      { now: NOW },
    );
    expect(milestonesOnly.ok).toBe(true);
    denyRule(bash(PATCH, root), 'lead-seat', root);
    expect(runHook(bash(POST, root), hookArgs('lead-seat'), root)).toBe('');

    const statusOnly = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: ['issue-status'] },
      { now: NOW },
    );
    expect(statusOnly.ok).toBe(true);
    expect(runHook(bash(PATCH, root), hookArgs('lead-seat'), root)).toBe('');
    denyRule(bash(POST, root), 'lead-seat', root);
  });

  test('resolves placeholders against the cwd repo, not the flag text', () => {
    setup();
    const placeholder = 'gh api -X PATCH repos/{owner}/{repo}/issues/1492 -f status=Todo';
    const nested = join(root, 'nested');
    mkdirSync(nested);
    // A plain subdir of the root checkout resolves through the parent's origin: allowed.
    expect(runHook(bash(placeholder, nested), hookArgs('lead-seat'), nested)).toBe('');
    // A nested checkout of the same repo resolves to the same origin: allowed.
    const sameRepo = join(root, 'same');
    execFileSync('git', ['init', '-q', sameRepo]);
    execFileSync('git', ['-C', sameRepo, 'remote', 'add', 'origin', 'git@github.com:floor/material.git']);
    expect(runHook(bash(placeholder, sameRepo), hookArgs('lead-seat'), sameRepo)).toBe('');
    // A nested checkout of another repo never borrows the root's allowance: refused.
    const otherRepo = join(root, 'other');
    execFileSync('git', ['init', '-q', otherRepo]);
    execFileSync('git', ['-C', otherRepo, 'remote', 'add', 'origin', 'https://github.com/floor/teamcli.git']);
    denyRule(bash(placeholder, otherRepo), 'lead-seat', otherRepo);
  });

  test('refuses a glued -H method-override header end to end', () => {
    setup();
    // `gh api -HX-Test:1` parses locally as header `X-Test:1`; the glued form is real.
    denyRule(bash('gh api -X PATCH -HX-HTTP-Method-Override:DELETE repos/floor/material/issues/1492 -f status=Done', root), 'lead-seat', root);
    denyRule(bash('gh api -X POST -H"X-Method-Override: DELETE" repos/floor/material/milestones -f title=v1', root), 'lead-seat', root);
  });

  test('refuses clustered -iH and -iX forms end to end', () => {
    setup();
    // pflag clusters `-i` with the next shorthand: `-iH<v>` is a header, `-iX<v>` a verb.
    denyRule(bash('gh api -X PATCH -iHX-HTTP-Method-Override:DELETE repos/floor/material/issues/1492 -f status=Done', root), 'lead-seat', root);
    denyRule(bash('gh api -X PATCH -iXDELETE repos/floor/material/issues/1492 -f status=Done', root), 'lead-seat', root);
    denyRule(bash('gh api -iXDELETE repos/floor/material/issues/1492', root), 'lead-seat', root);
  });

  test('refuses a non-lead even with the policy at its default and the own repo', () => {
    setup();
    denyRule(bash(PATCH, root), 'worker-seat', root);
    denyRule(bash(POST, root), 'worker-seat', root);
    denyRule(bash('gh api -X PATCH repos/{owner}/{repo}/issues/1 -f status=Done', root), 'worker-seat', root);
    denyRule(bash('gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state_reason=duplicate', root), 'worker-seat', root);
  });

  test('narrows to issue-close only, and to none, through the signed chain', () => {
    setup();
    const close = 'gh api -X PATCH repos/floor/material/issues/1492 -f state=closed -f state_reason=duplicate';
    const closeOnly = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: ['issue-close'] },
      { now: NOW },
    );
    expect(closeOnly.ok).toBe(true);
    expect(runHook(bash(close, root), hookArgs('lead-seat'), root)).toBe('');
    denyRule(bash(PATCH, root), 'lead-seat', root);
    denyRule(bash(POST, root), 'lead-seat', root);

    const none = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: [] },
      { now: new Date(NOW.getTime() + 1000) },
    );
    expect(none.ok).toBe(true);
    denyRule(bash(close, root), 'lead-seat', root);
    denyRule(bash(PATCH, root), 'lead-seat', root);
    denyRule(bash(POST, root), 'lead-seat', root);
  });

  test('narrows to each milestone value independently through the signed chain', () => {
    setup();
    const assign = 'gh api -X PATCH repos/floor/material/issues/1492 -F milestone=9';
    const closeMilestone = 'gh api -X PATCH repos/floor/material/milestones/7 -f state=closed';
    // Defaults allow both.
    expect(runHook(bash(assign, root), hookArgs('lead-seat'), root)).toBe('');
    expect(runHook(bash(closeMilestone, root), hookArgs('lead-seat'), root)).toBe('');

    const assignOnly = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: ['issue-milestone'] },
      { now: NOW },
    );
    expect(assignOnly.ok).toBe(true);
    expect(runHook(bash(assign, root), hookArgs('lead-seat'), root)).toBe('');
    denyRule(bash(closeMilestone, root), 'lead-seat', root);
    denyRule(bash(PATCH, root), 'lead-seat', root);
    denyRule(bash(POST, root), 'lead-seat', root);

    const stateOnly = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: ['milestone-state'] },
      { now: new Date(NOW.getTime() + 1000) },
    );
    expect(stateOnly.ok).toBe(true);
    expect(runHook(bash(closeMilestone, root), hookArgs('lead-seat'), root)).toBe('');
    denyRule(bash(assign, root), 'lead-seat', root);
    denyRule(bash(PATCH, root), 'lead-seat', root);
    denyRule(bash(POST, root), 'lead-seat', root);

    const none = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: [] },
      { now: new Date(NOW.getTime() + 2000) },
    );
    expect(none.ok).toBe(true);
    denyRule(bash(assign, root), 'lead-seat', root);
    denyRule(bash(closeMilestone, root), 'lead-seat', root);
  });

  test('refuses a non-lead the milestone writes too', () => {
    setup();
    denyRule(bash('gh api -X PATCH repos/floor/material/issues/1 -F milestone=9', root), 'worker-seat', root);
    denyRule(bash('gh api -X PATCH repos/floor/material/milestones/7 -f state=closed', root), 'worker-seat', root);
  });
});

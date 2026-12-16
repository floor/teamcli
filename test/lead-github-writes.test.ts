// Lead-only narrow `gh api` writes (`lead-github-writes` policy, #772):
// issue status PATCH and milestone POST on the lead's own project repository.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refusedByGuard, type LeadGithubWriteContext } from '../src/launch/command-guard.ts';
import {
  ACTIONS_COMMANDS_DEFAULT,
  LEAD_GITHUB_WRITES_DEFAULT,
  getPolicySpec,
  normalizePolicyName,
  type LeadGithubWrite,
} from '../src/policy/types.ts';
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

describe('lead-github-writes policy spec', () => {
  const spec = getPolicySpec('lead-github-writes');

  test('defaults to all five lead write kinds at entity/project/team levels and only narrows', () => {
    expect(spec).not.toBeNull();
    expect(spec?.kind).toBe('enforced');
    expect(spec?.levels).toEqual(['entity', 'project', 'team']);
    expect(spec?.defaultValue).toEqual([
      'issue-status', 'issue-close', 'issue-milestone', 'milestones', 'milestone-state',
    ]);
    expect(normalizePolicyName('lead_github_writes')).toBe('lead-github-writes');
    expect(spec?.parseValue('issue-status, issue-close, issue-milestone, milestones, milestone-state')).toEqual([
      'issue-status', 'issue-close', 'issue-milestone', 'milestones', 'milestone-state',
    ]);
    expect(spec?.parseValue(['issue-milestone', 'milestone-state'])).toEqual(['issue-milestone', 'milestone-state']);
    expect(spec?.parseValue(['issue-close'])).toEqual(['issue-close']);
    expect(spec?.parseValue(['issue-status'])).toEqual(['issue-status']);
    expect(spec?.parseValue('')).toEqual([]);
    expect(spec?.parseValue([])).toEqual([]);
    expect(spec?.parseValue('issue-status, labels')).toBeNull();
    expect(spec?.parseValue('milestones, milestones')).toBeNull();
    expect(spec?.isWithin(['issue-status'], LEAD_GITHUB_WRITES_DEFAULT)).toBe(true);
    expect(spec?.isWithin(['issue-close'], LEAD_GITHUB_WRITES_DEFAULT)).toBe(true);
    expect(spec?.isWithin(['issue-milestone', 'milestone-state'], LEAD_GITHUB_WRITES_DEFAULT)).toBe(true);
    expect(spec?.isWithin([], ['issue-status'])).toBe(true);
    expect(spec?.isWithin(LEAD_GITHUB_WRITES_DEFAULT, ['milestones'])).toBe(false);
    expect(spec?.isWithin(['issue-close'], ['issue-status', 'milestones'])).toBe(false);
    expect(spec?.isWithin(['issue-milestone'], ['issue-status', 'milestones'])).toBe(false);
    expect(spec?.isWithin(['milestone-state'], ['issue-status', 'milestones'])).toBe(false);
    expect(spec?.isWithin(['issue-status'], [])).toBe(false);
  });
});

describe('command guard: lead gh api writes', () => {
  const leadCtx: LeadGithubWriteContext = {
    ownRepo: 'floor/material',
    writes: LEAD_GITHUB_WRITES_DEFAULT,
    placeholderAllowed: true,
  };
  const none: readonly LeadGithubWrite[] = [];

  test('allows issue status PATCH on own repo in all supported CLI forms', () => {
    const allowed = [
      'gh api -X PATCH repos/floor/material/issues/1492 -f status="In progress"',
      'gh api --method PATCH repos/floor/material/issues/1492 -F status=Done',
      'gh api --method=PATCH repos/floor/material/issues/1492 --field status=Todo',
      'gh api -X=PATCH /repos/floor/material/issues/1492 --raw-field=status=Backlog',
      'gh api -XPATCH repos/FLOOR/MATERIAL/issues/42 -fstatus="In review"',
      'gh api -X PATCH --hostname github.com repos/floor/material/issues/7 -f status=Done',
      'gh api -X PATCH repos/{owner}/{repo}/issues/1492 -f status=Todo',
      'gh api -X PATCH repos/floor/material/issues/1492 -f status=Done --jq .status.name',
      'gh api -X PATCH repos/floor/material/issues/1492 -f status=Done -q .number',
      'gh api -X PATCH -H "Accept: application/vnd.github+json" repos/floor/material/issues/1492 -f status=Done',
      'gh api -X PATCH -HAccept:application/vnd.github+json repos/floor/material/issues/1492 -f status=Done',
    ];
    for (const cmd of allowed) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx), cmd).toBeNull();
    }
  });

  test('allows issue close/reopen PATCH on own repo with exact state and state_reason values', () => {
    const allowed = [
      'gh api -X PATCH repos/floor/material/issues/1492 -f state=closed -f state_reason=duplicate',
      'gh api -X PATCH repos/floor/material/issues/1492 -f state=closed -f state_reason=not_planned',
      'gh api -X PATCH repos/floor/material/issues/1492 -f state=closed -f state_reason=completed',
      'gh api -X PATCH repos/floor/material/issues/1492 -f state=open',
      'gh api -X PATCH repos/floor/material/issues/1492 -f state=open -f state_reason=reopened',
      'gh api -X PATCH repos/floor/material/issues/1492 -f state=closed -f state_reason=duplicate -f status=Duplicate',
      'gh api --method=PATCH repos/{owner}/{repo}/issues/7 -Fstate=closed --raw-field=state_reason=not_planned',
    ];
    for (const cmd of allowed) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx), cmd).toBeNull();
    }
    const closeOnly = { ...leadCtx, writes: ['issue-close'] as readonly LeadGithubWrite[] };
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state_reason=duplicate', ACTIONS_COMMANDS_DEFAULT, closeOnly)).toBeNull();
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f status=Done', ACTIONS_COMMANDS_DEFAULT, closeOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f status=Done', ACTIONS_COMMANDS_DEFAULT, closeOnly)?.rule).toBe('github-api-write');
  });

  test('refuses issue-close when policy omits it, or when state/state_reason values are outside exact sets', () => {
    const noClose = { ...leadCtx, writes: ['issue-status', 'milestones'] as readonly LeadGithubWrite[] };
    const refusedWhenNoClose = [
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state_reason=duplicate',
      'gh api -X PATCH repos/floor/material/issues/1 -f status=Done -f state=closed',
    ];
    for (const cmd of refusedWhenNoClose) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, noClose)?.rule, cmd).toBe('github-api-write');
    }
    const invalidValues = [
      'gh api -X PATCH repos/floor/material/issues/1 -f state=CLOSED',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=deleted',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=@/tmp/state',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state_reason=DUPLICATE',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state_reason=spam',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state_reason=',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state_reason=@/tmp/reason',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f body=Hacked',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f duplicate_issue_id=12',
      'gh api -X POST repos/floor/material/issues/1 -f state=closed -f state_reason=duplicate',
    ];
    for (const cmd of invalidValues) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx)?.rule, cmd).toBe('github-api-write');
    }
  });

  test('allows issue milestone PATCH on own repo with positive integer or null, and refuses invalid values or omitted policy', () => {
    const allowed = [
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=9',
      'gh api -X PATCH repos/floor/material/issues/915 -f milestone=9',
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=null',
      'gh api -X PATCH repos/floor/material/issues/915 -f milestone=null',
      'gh api --method=PATCH repos/{owner}/{repo}/issues/915 --field milestone=12',
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=9 -f status=Todo',
    ];
    for (const cmd of allowed) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx), cmd).toBeNull();
    }
    const noIssueMilestone = { ...leadCtx, writes: ['issue-status', 'issue-close', 'milestones', 'milestone-state'] as readonly LeadGithubWrite[] };
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/915 -F milestone=9', ACTIONS_COMMANDS_DEFAULT, noIssueMilestone)?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/915 -F milestone=9 -f status=Todo', ACTIONS_COMMANDS_DEFAULT, noIssueMilestone)?.rule).toBe('github-api-write');
    const refused = [
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=0',
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=-1',
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=v1',
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=NULL',
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=',
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=@/tmp/m',
      'gh api -X PATCH repos/floor/material/issues/915 -F milestone=9 -f body=Hacked',
      'gh api -X PATCH repos/floor/teamcli/issues/915 -F milestone=9',
    ];
    for (const cmd of refused) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx)?.rule, cmd).toBe('github-api-write');
    }
  });

  test('allows milestone state PATCH on own repo with open|closed only, and tightens POST milestones state to open|closed', () => {
    const allowed = [
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=closed',
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=open',
      'gh api --method=PATCH /repos/floor/material/milestones/7 -F state=closed',
      'gh api -X PATCH repos/{owner}/{repo}/milestones/7 --raw-field=state=open',
      'gh api -X POST repos/floor/material/milestones -f title=v1.0 -f state=open',
      'gh api -X POST repos/floor/material/milestones -f title=v1.0 -f state=closed',
    ];
    for (const cmd of allowed) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx), cmd).toBeNull();
    }
    const noMilestoneState = { ...leadCtx, writes: ['issue-status', 'issue-close', 'issue-milestone', 'milestones'] as readonly LeadGithubWrite[] };
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/milestones/7 -f state=closed', ACTIONS_COMMANDS_DEFAULT, noMilestoneState)?.rule).toBe('github-api-write');
    const refused = [
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=CLOSED',
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=archived',
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=',
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=@/tmp/s',
      'gh api -X PATCH repos/floor/material/milestones/7 -f title=Renamed',
      'gh api -X PATCH repos/floor/material/milestones/7 -f description=Changed',
      'gh api -X PATCH repos/floor/material/milestones/7 -f due_on=2026-12-31T00:00:00Z',
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=closed -f title=Renamed',
      'gh api -X PATCH repos/floor/material/milestones/0 -f state=closed',
      'gh api -X PATCH repos/floor/material/milestones/v1 -f state=closed',
      'gh api -X PATCH repos/floor/material/milestones/7/extra -f state=closed',
      'gh api -X PATCH repos/floor/teamcli/milestones/7 -f state=closed',
      'gh api -X POST repos/floor/material/milestones/7 -f state=closed',
      'gh api -X POST repos/floor/material/milestones -f title=v1.0 -f state=invalid',
      'gh api -X POST repos/floor/material/milestones -f title=v1.0 -f state=CLOSED',
      'gh api -X POST repos/floor/material/milestones -f title=v1.0 -f state=',
    ];
    for (const cmd of refused) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx)?.rule, cmd).toBe('github-api-write');
    }
  });

  test('allows milestone POST on own repo with explicit or implied POST and allowed fields', () => {
    const allowed = [
      'gh api -X POST repos/floor/material/milestones -f title=v0.6.0',
      'gh api repos/floor/material/milestones -f title=v0.6.0',
      'gh api repos/floor/material/milestones -f title=v0.6.0 -f description="Release" -f due_on=2026-12-31T00:00:00Z -f state=open',
      'gh api --method=POST /repos/floor/material/milestones --field=title=v1.0',
      'gh api -XPOST repos/{owner}/{repo}/milestones -Ftitle=v1.0',
    ];
    for (const cmd of allowed) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx), cmd).toBeNull();
    }
  });

  test('refuses non-lead seats and narrowed or empty policy', () => {
    const patch = 'gh api -X PATCH repos/floor/material/issues/1492 -f status=Done';
    const post = 'gh api -X POST repos/floor/material/milestones -f title=v1.0';
    expect(refusedByGuard(patch)?.rule).toBe('github-api-write');
    expect(refusedByGuard(post)?.rule).toBe('github-api-write');
    expect(refusedByGuard(patch, ACTIONS_COMMANDS_DEFAULT, null)?.rule).toBe('github-api-write');
    expect(refusedByGuard(patch, ACTIONS_COMMANDS_DEFAULT, { ...leadCtx, writes: none })?.rule).toBe('github-api-write');
    expect(refusedByGuard(post, ACTIONS_COMMANDS_DEFAULT, { ...leadCtx, writes: none })?.rule).toBe('github-api-write');
    expect(refusedByGuard(post, ACTIONS_COMMANDS_DEFAULT, { ...leadCtx, writes: ['issue-status'] })?.rule).toBe('github-api-write');
    expect(refusedByGuard(patch, ACTIONS_COMMANDS_DEFAULT, { ...leadCtx, writes: ['milestones'] })?.rule).toBe('github-api-write');
  });

  test('refuses other repos, disallowed placeholders, path traversal, and non-github.com hostnames', () => {
    const refused = [
      'gh api -X PATCH repos/floor/teamcli/issues/1 -f status=Done',
      'gh api -X POST repos/other/material/milestones -f title=v1.0',
      'gh api -X PATCH repos/floor/material/issues/1/comments -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/1/labels -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/1?foo=bar -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/../pulls/1 -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/1%2fcomments -f status=Done',
      'gh api -X POST repos/floor/material/milestones/1 -f title=v1.0',
      'gh api -X PATCH --hostname ghe.example.com repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --hostname=ghe.example.com repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH https://api.github.com/repos/floor/material/issues/1 -f status=Done',
    ];
    for (const cmd of refused) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx)?.rule, cmd).toBe('github-api-write');
    }
    expect(
      refusedByGuard(
        'gh api -X PATCH repos/{owner}/{repo}/issues/1 -f status=Done',
        ACTIONS_COMMANDS_DEFAULT,
        { ...leadCtx, placeholderAllowed: false },
      )?.rule,
    ).toBe('github-api-write');
  });

  test('refuses disallowed fields, field smuggling, --input, @file, and empty field writes', () => {
    const refused = [
      'gh api -X PATCH repos/floor/material/issues/1 -f title=Hacked',
      'gh api -X PATCH repos/floor/material/issues/1 -f body=Hacked',
      'gh api -X PATCH repos/floor/material/issues/1 -f assignees=alice',
      'gh api -X PATCH repos/floor/material/issues/1 -f labels=bug',
      'gh api -X PATCH repos/floor/material/issues/1 -f status=Done -f body=Hacked',
      'gh api -X PATCH repos/floor/material/issues/1 -f status=Done -fbody=Hacked',
      'gh api -X PATCH repos/floor/material/issues/1 -f status=@/tmp/status.txt',
      'gh api -X PATCH repos/floor/material/issues/1 -F status=@/tmp/status.txt',
      'gh api -X PATCH repos/floor/material/issues/1 --input body.json',
      'gh api -X PATCH repos/floor/material/issues/1 --input=body.json',
      'gh api -X PATCH repos/floor/material/issues/1',
      'gh api -X POST repos/floor/material/milestones -f title=v1.0 -f extra=1',
      'gh api -X POST repos/floor/material/milestones --input milestone.json',
      'gh api -X POST repos/floor/material/milestones',
    ];
    for (const cmd of refused) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx)?.rule, cmd).toBe('github-api-write');
    }
  });

  test('refuses wrong HTTP methods, repeated -X, method-override headers, graphql mutations, and always refuses DELETE', () => {
    const refusedApiWrites = [
      'gh api -X POST repos/floor/material/issues/1 -f status=Done',
      'gh api -X PUT repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH repos/floor/material/milestones -f title=v1.0',
      'gh api -X PATCH -X POST repos/floor/material/milestones -f title=v1.0',
      'gh api -X PATCH -H "X-HTTP-Method-Override: DELETE" repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -HX-HTTP-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -HX-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -H=X-HTTP-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --header=X-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      "gh api graphql -f query='mutation { updateIssue(input: {id: \"1\"}) { clientMutationId } }'",
    ];
    for (const cmd of refusedApiWrites) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx)?.rule, cmd).toBe('github-api-write');
    }
    const refusedDelete = [
      'gh api -X DELETE repos/floor/material/issues/1',
      'gh api -X DELETE repos/floor/material/milestones/1',
      'gh api -X PATCH -X DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iXDELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X POST -iXDELETE repos/floor/material/milestones -f title=v1',
      'gh api -iXDELETE repos/floor/material/issues/1',
      'gh api -iX DELETE repos/floor/material/issues/comments/1',
      'gh api -iiX=DELETE repos/floor/material/milestones/3',
    ];
    for (const cmd of refusedDelete) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx)?.rule, cmd).toBe('github-comment-delete');
      expect(refusedByGuard(cmd)?.rule, `any seat: ${cmd}`).toBe('github-comment-delete');
    }
  });

  test('refuses pflag shorthand clusters hiding override headers, verbs, fields, or unknown flags', () => {
    const refusedClusters = [
      'gh api -X PATCH -iHX-HTTP-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iH"X-HTTP-Method-Override: DELETE" repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iH "X-HTTP-Method-Override: DELETE" repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iHx-http-method-override:delete repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iHX-Method-Override:PUT repos/floor/material/issues/1 -f status=Done',
      'gh api -X POST -iHX-HTTP-Method-Override:DELETE repos/floor/material/milestones -f title=v1',
      'gh api -X POST -iH"X-Method-Override: DELETE" repos/floor/material/milestones -f title=v1',
      'gh api -X PATCH -iXPUT repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -ifbody=Hacked repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iFstatus=@/tmp/status.txt repos/floor/material/issues/1',
      'gh api -X PATCH -iZ repos/floor/material/issues/1 -f status=Done',
      "gh api graphql -ifquery='mutation { hidden }'",
    ];
    for (const cmd of refusedClusters) {
      expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, leadCtx)?.rule, cmd).toBe('github-api-write');
    }
  });
});

describe('command-guard-hook: lead-github-writes end-to-end', () => {
  let base: string;
  let root: string;
  let home: string;

  const NOW = new Date('2026-12-10T10:30:00Z');
  const teamYaml = [
    'format: 1',
    'project: material',
    'session: test-session',
    'operator: lead-seat',
    'workspace:',
    '  mode: shared',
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

  const hookArgs = (seat: string) => [
    '--project', 'material', '--root', root, '--home', home, '--session', 'test-session', '--seat', seat,
  ];

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-gh-writes-')));
    root = join(base, 'repo');
    home = join(base, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml);
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/floor/material.git']);
    const checked = validateTeamFile(teamYaml, { home, root });
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    writeApproval(storePath('material', root, home), { approval: approvalOf(checked.team, root, NOW), file: teamYaml }, checked.team.seats, home, NOW);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  test('allows lead on own repo, refuses non-lead and other repo', () => {
    const patch = 'gh api -X PATCH repos/floor/material/issues/1492 -f status="In progress"';
    const post = 'gh api -X POST repos/floor/material/milestones -f title=v0.6.0';
    const other = 'gh api -X PATCH repos/floor/teamcli/issues/1 -f status=Done';
    expect(runHook(bash(patch, root), hookArgs('lead-seat'), root)).toBe('');
    expect(runHook(bash(post, root), hookArgs('lead-seat'), root)).toBe('');
    expect(JSON.parse(runHook(bash(patch, root), hookArgs('worker-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(JSON.parse(runHook(bash(other, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    const clusterDelete = 'gh api -X PATCH -iXDELETE repos/floor/material/issues/1492 -f status=Done';
    expect(JSON.parse(runHook(bash(clusterDelete, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    const clusterHeader = 'gh api -X PATCH -iHX-HTTP-Method-Override:DELETE repos/floor/material/issues/1492 -f status=Done';
    expect(JSON.parse(runHook(bash(clusterHeader, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test('allows {owner}/{repo} placeholder only when cwd is inside the root checkout', () => {
    const placeholder = 'gh api -X PATCH repos/{owner}/{repo}/issues/1492 -f status=Todo';
    expect(runHook(bash(placeholder, root), hookArgs('lead-seat'), root)).toBe('');
    expect(JSON.parse(runHook(bash(placeholder, base), hookArgs('lead-seat'), base)).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test('respects owner-signed lead-github-writes policy narrowed to empty or without issue-close', () => {
    const closeCmd = 'gh api -X PATCH repos/floor/material/issues/1492 -f state=closed -f state_reason=duplicate';
    const milestoneAssignCmd = 'gh api -X PATCH repos/floor/material/issues/915 -F milestone=9';
    const milestoneCloseCmd = 'gh api -X PATCH repos/floor/material/milestones/7 -f state=closed';
    const statusCmd = 'gh api -X PATCH repos/floor/material/issues/1492 -f status=Done';
    expect(runHook(bash(closeCmd, root), hookArgs('lead-seat'), root)).toBe('');
    expect(runHook(bash(milestoneAssignCmd, root), hookArgs('lead-seat'), root)).toBe('');
    expect(runHook(bash(milestoneCloseCmd, root), hookArgs('lead-seat'), root)).toBe('');
    expect(JSON.parse(runHook(bash(milestoneAssignCmd, root), hookArgs('worker-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(JSON.parse(runHook(bash(milestoneCloseCmd, root), hookArgs('worker-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    const dropClose = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: ['issue-status', 'milestones'] },
      { now: NOW },
    );
    expect(dropClose.ok).toBe(true);
    expect(JSON.parse(runHook(bash(closeCmd, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(JSON.parse(runHook(bash(milestoneAssignCmd, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(JSON.parse(runHook(bash(milestoneCloseCmd, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(runHook(bash(statusCmd, root), hookArgs('lead-seat'), root)).toBe('');
    const setEmpty = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'lead-github-writes', value: [] },
      { now: new Date(NOW.getTime() + 1000) },
    );
    expect(setEmpty.ok).toBe(true);
    expect(JSON.parse(runHook(bash(statusCmd, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test('fails closed when origin remote is missing or non-github.com, or team.yaml or policy is unreadable', () => {
    const patch = 'gh api -X PATCH repos/floor/material/issues/1492 -f status=Done';
    execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', 'https://gitlab.com/floor/material.git']);
    expect(JSON.parse(runHook(bash(patch, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
    execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', 'https://github.com/floor/material.git']);
    writeFileSync(join(root, '.agents', 'team.yaml'), `${teamYaml}policies: unreadable\n`);
    const badPolicy = JSON.parse(runHook(bash(patch, root), hookArgs('lead-seat'), root)).hookSpecificOutput;
    expect(badPolicy.permissionDecision).toBe('deny');
    expect(badPolicy.permissionDecisionReason).toContain('policy could not be resolved:');
    writeFileSync(join(root, '.agents', 'team.yaml'), 'not: [valid\n');
    expect(JSON.parse(runHook(bash(patch, root), hookArgs('lead-seat'), root)).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

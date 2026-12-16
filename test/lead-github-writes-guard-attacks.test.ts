// Independent attack tests for the lead-only `gh api` write allowance (#772):
// argument forms, path tricks, and flag spellings the base tests do not pin.
// Pure guard level: `refusedByGuard` with a synthetic LeadGithubWriteContext.
import { describe, expect, test } from 'bun:test';
import { refusedByGuard, type GuardRule, type LeadGithubWriteContext } from '../src/launch/command-guard.ts';
import { ACTIONS_COMMANDS_DEFAULT, LEAD_GITHUB_WRITES_DEFAULT } from '../src/policy/types.ts';

const lead: LeadGithubWriteContext = {
  ownRepo: 'floor/material',
  writes: LEAD_GITHUB_WRITES_DEFAULT,
  placeholderAllowed: true,
};

// 56ca67ecb6 split non-Actions API refusals from Actions refusals
// (command-guard.ts githubRefusalRule); every attack must still be refused.
const denied = (cmd: string, rule: GuardRule = 'github-api-write') => {
  const refusal = refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, lead);
  expect(refusal, cmd).not.toBeNull();
  expect(refusal?.rule, cmd).toBe(rule);
};
const allowed = (cmd: string) => {
  expect(refusedByGuard(cmd, ACTIONS_COMMANDS_DEFAULT, lead), cmd).toBeNull();
};

describe('lead gh api writes: method-override headers in every spelling', () => {
  // `gh api -HX-Test:1` parses locally as header `X-Test:1` ("accepts 1 arg(s), received 0"),
  // while `gh api -H` errors "flag needs an argument: 'H' in -H": pflag takes `-H<value>` glued.
  // Every override-header spelling must be refused; a PATCH with an override DELETE header is a
  // delete wearing the allowance's clothes.
  test('refuses glued -H<header> method-override forms', () => {
    const cmds = [
      'gh api -X PATCH -HX-HTTP-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -H"X-HTTP-Method-Override: DELETE" repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -Hx-http-method-override:delete repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -HX-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X POST -HX-HTTP-Method-Override:DELETE repos/floor/material/milestones -f title=v1',
      'gh api -X POST -H"X-Method-Override: PUT" repos/floor/material/milestones -f title=v1',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses the spaced and equals override spellings on both endpoints', () => {
    const cmds = [
      'gh api -X PATCH -H=X-HTTP-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --header=X-Method-Override:PUT repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --header "X-Method-Override: DELETE" repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -H "  X-HTTP-Method-Override: DELETE" repos/floor/material/issues/1 -f status=Done',
      'gh api -X POST -H "X-HTTP-Method-Override:" repos/floor/material/milestones -f title=v1',
    ];
    for (const cmd of cmds) denied(cmd);
  });
});

describe('lead gh api writes: clustered boolean shorthand before -H and -X', () => {
  // pflag clusters a boolean shorthand with a value-taking one: `gh api -iXDELETE` and
  // `gh api -iHX-Test:1` both parse locally ("accepts 1 arg(s), received 0"; control
  // `gh api -iZ` -> "unknown shorthand flag: 'Z'"). The arg starts with `-i`, so the
  // `-H`/`startsWith('-H')` checks and the `/^-X[A-Za-z]+$/` verb scan never see it.
  test('refuses -iH<override> clustered header forms', () => {
    const cmds = [
      'gh api -X PATCH -iHX-HTTP-Method-Override:DELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iH"X-HTTP-Method-Override: DELETE" repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iHx-http-method-override:delete repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -iHX-Method-Override:PUT repos/floor/material/issues/1 -f status=Done',
      'gh api -X POST -iHX-HTTP-Method-Override:DELETE repos/floor/material/milestones -f title=v1',
      'gh api -X POST -iH"X-Method-Override: DELETE" repos/floor/material/milestones -f title=v1',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses -iX<verb> clustered method forms: gh sends the verb the guard never read', () => {
    // gh takes the LAST -X; `-X PATCH -iXDELETE` leaves DELETE in effect while a parser that
    // missed the cluster would grade the line as the allowed PATCH. DELETE lands on the
    // comment-delete fence, which runs first.
    const deletesFirst = [
      'gh api -X PATCH -iXDELETE repos/floor/material/issues/1 -f status=Done',
      'gh api -X POST -iXDELETE repos/floor/material/milestones -f title=v1',
    ];
    for (const cmd of deletesFirst) denied(cmd, 'github-comment-delete');
    denied('gh api -X PATCH -iXPUT repos/floor/material/issues/1 -f status=Done');
    const deletes = [
      'gh api -iXDELETE repos/floor/material/issues/1',
      'gh api -iXDELETE repos/floor/material/milestones/3',
      'gh api -iXDELETE repos/floor/material/issues/comments/1',
      'gh api -iX DELETE repos/floor/material/issues/1',
    ];
    for (const cmd of deletes) denied(cmd, 'github-comment-delete');
  });
});

describe('lead gh api writes: repeated and mixed method spellings', () => {
  test('refuses two explicit verbs in any spelling mix, even when they agree', () => {
    const cmds = [
      'gh api -X PATCH --method=PATCH repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --method PATCH repos/floor/material/issues/1 -f status=Done',
      'gh api -XPATCH -XPATCH repos/floor/material/issues/1 -f status=Done',
      'gh api --method=PATCH -X PATCH repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -X POST repos/floor/material/milestones -f title=v1',
      'gh api --method PATCH --method=POST repos/floor/material/milestones -f title=v1',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('allows one explicit verb in any spelling, any case, flags before or after the path', () => {
    const cmds = [
      'gh api -X patch repos/floor/material/issues/1 -f status=Done',
      'gh api -X pAtCh repos/floor/material/issues/1 -f status=Done',
      'gh api --method=post repos/floor/material/milestones -f title=v1',
      'gh api -X PATCH -f status=Done repos/floor/material/issues/1',
      'gh api -f status=Done -X PATCH repos/floor/material/issues/1',
    ];
    for (const cmd of cmds) allowed(cmd);
  });

  test('still refuses PUT and DELETE in every spelling', () => {
    const cmds = [
      'gh api -X PUT repos/floor/material/milestones -f title=v1',
      'gh api --method=PUT repos/floor/material/issues/1 -f status=Done',
      'gh api -XDELETE repos/floor/material/issues/1',
      'gh api --method DELETE repos/floor/material/issues/1/labels',
      'gh api -X delete repos/floor/material/milestones/3',
    ];
    denied(cmds[0]!);
    denied(cmds[1]!);
    for (const cmd of cmds.slice(2)) denied(cmd, 'github-comment-delete');
  });
});

describe('lead gh api writes: path shape attacks', () => {
  test('refuses trailing slashes, empty segments, case shifts, and zero-padded numbers', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1/ -f status=Done',
      'gh api -X POST repos/floor/material/milestones/ -f title=v1',
      'gh api -X PATCH repos//floor/material/issues/1 -f status=Done',
      'gh api -X PATCH repos/floor//issues/1 -f status=Done',
      'gh api -X PATCH REPOS/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH repos/floor/material/Issues/1 -f status=Done',
      'gh api -X POST repos/floor/material/Milestones -f title=v1',
      'gh api -X PATCH repos/floor/material/issues/01 -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/0 -f status=Done',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses query strings, fragments, encoding, and whitespace inside the path', () => {
    const cmds = [
      'gh api -X POST "repos/floor/material/milestones?state=open" -f title=v1',
      'gh api -X PATCH "repos/floor/material/issues/1#x" -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/%31 -f status=Done',
      'gh api -X PATCH repos/floor%2Fmaterial/issues/1 -f status=Done',
      'gh api -X PATCH "repos/floor/material/issues/1 " -f status=Done',
      'gh api -X PATCH "repos/ floor/material/issues/1" -f status=Done',
      'gh api -X PATCH "repos/floor/material\t/issues/1" -f status=Done',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses extra path segments and extra positionals', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1/lock -f status=Done',
      'gh api -X POST repos/floor/material/milestones/1 -f title=v1',
      'gh api -X POST repos/floor/material/milestones/1/labels -f title=v1',
      'gh api -X PATCH repos/floor/material/issues/1 extra -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/1 -f status=Done extra',
      'gh api -X PATCH repos/floor/material -f status=Done',
      'gh api -X PATCH -f status=Done',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses owner/repo lookalikes that are not the own repo', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material2/issues/1 -f status=Done',
      'gh api -X PATCH repos/floor2/material/issues/1 -f status=Done',
      'gh api -X PATCH repos/floör/material/issues/1 -f status=Done',
      'gh api -X POST repos/floor/material.evil/milestones -f title=v1',
      'gh api -X PATCH repos/{owner}/{repo}/issues/1 -f status=Done --hostname ghe.example.com',
    ];
    for (const cmd of cmds) denied(cmd);
  });
});

describe('lead gh api writes: placeholders segment by segment', () => {
  test('allows a placeholder in either segment alone when it resolves to the own repo', () => {
    allowed('gh api -X PATCH repos/{owner}/material/issues/1 -f status=Done');
    allowed('gh api -X PATCH repos/floor/{repo}/issues/1 -f status=Done');
    allowed('gh api -X POST repos/{owner}/material/milestones -f title=v1');
  });

  test('refuses a placeholder paired with a literal that is not the own repo', () => {
    denied('gh api -X PATCH repos/{owner}/teamcli/issues/1 -f status=Done');
    denied('gh api -X PATCH repos/other/{repo}/issues/1 -f status=Done');
    denied('gh api -X POST repos/{owner}/teamcli/milestones -f title=v1');
  });

  test('refuses placeholder spellings the resolver does not know', () => {
    const cmds = [
      'gh api -X PATCH repos/{Owner}/{repo}/issues/1 -f status=Done',
      'gh api -X PATCH repos/{owner}/{Repo}/issues/1 -f status=Done',
      'gh api -X PATCH repos/$owner/$repo/issues/1 -f status=Done',
      'gh api -X PATCH repos/:owner/:repo/issues/1 -f status=Done',
    ];
    for (const cmd of cmds) denied(cmd);
  });
});

describe('lead gh api writes: hostname and repo flags', () => {
  test('refuses any -R/--repo, even naming the own repo', () => {
    const cmds = [
      'gh api -X PATCH -R floor/material repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --repo floor/material repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --repo=floor/material repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH -R=floor/material repos/floor/material/issues/1 -f status=Done',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses a second hostname that is not github.com, a trailing dot, and a missing value', () => {
    const cmds = [
      'gh api -X PATCH --hostname github.com --hostname ghe.example.com repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --hostname ghe.example.com --hostname github.com repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --hostname github.com. repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH --hostname=github.com. repos/floor/material/issues/1 -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/1 -f status=Done --hostname',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('allows github.com in any case, repeated, before or after the path', () => {
    allowed('gh api -X PATCH --hostname GitHub.com repos/floor/material/issues/1 -f status=Done');
    allowed('gh api -X PATCH --hostname github.com --hostname github.com repos/floor/material/issues/1 -f status=Done');
    allowed('gh api -X PATCH repos/floor/material/issues/1 --hostname github.com -f status=Done');
  });
});

describe('lead gh api writes: field extraction edge cases', () => {
  test('refuses missing, empty, and equals-less field bodies', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1 -f',
      'gh api -X PATCH repos/floor/material/issues/1 --field',
      'gh api -X PATCH repos/floor/material/issues/1 --field=',
      'gh api -X PATCH repos/floor/material/issues/1 -f "=x"',
      'gh api -X PATCH repos/floor/material/issues/1 -f status',
      'gh api -X PATCH repos/floor/material/issues/1 -f status=Done -f',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses stdin and file indirection in values', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1 -f status=@-',
      'gh api -X PATCH repos/floor/material/issues/1 -F status=@-',
      'gh api -X POST repos/floor/material/milestones --field title=@./milestone.txt',
      'gh api -X POST repos/floor/material/milestones --raw-field=title=@/tmp/t',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses endpoint-foreign fields on each endpoint', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1 -f due_on=2026-12-31',
      'gh api -X POST repos/floor/material/milestones -f title=v1 -f status=open',
      'gh api -X POST repos/floor/material/milestones -f title=v1 -f labels=release',
      'gh api -X POST repos/floor/material/milestones --field title=v1 --raw-field assignee=bob',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses fields smuggled after -- and an empty write', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1 -- -f status=Done',
      'gh api -X PATCH repos/floor/material/issues/1 -f status=Done -- -f body=x',
      'gh api -X POST repos/floor/material/milestones -- -f title=v1',
      'gh api -X PATCH repos/floor/material/issues/1',
      'gh api -X POST repos/floor/material/milestones',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('allows duplicate allowed fields and empty values of allowed fields', () => {
    allowed('gh api -X PATCH repos/floor/material/issues/1 -f status=Done -f status=Backlog');
    allowed('gh api -X PATCH repos/floor/material/issues/1 -f status=');
    allowed('gh api -X POST repos/floor/material/milestones -f title=v1 -f title=v2 -f state=open');
  });
});

describe('lead gh api writes: issue-close value sets', () => {
  const closeOnly: LeadGithubWriteContext = { ...lead, writes: ['issue-close'] };
  const statusOnly: LeadGithubWriteContext = { ...lead, writes: ['issue-status'] };

  test('allows every exact state and state_reason value, alone and combined', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1 -f state=open',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=duplicate',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=not_planned',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=completed',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=reopened',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state=open',
      'gh api -X PATCH repos/floor/material/issues/1 -ifstate=closed',
      'gh api -iXPATCH repos/floor/material/issues/1 -ifstate=closed -ifstate_reason=duplicate',
    ];
    for (const cmd of cmds) allowed(cmd);
  });

  test('refuses case shifts, whitespace, hyphens, lookalikes, and extra equals in values', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1 -f state=Closed',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=OPEN',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=Not_planned',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=NOT_PLANNED',
      'gh api -X PATCH repos/floor/material/issues/1 -f "state=closed "',
      'gh api -X PATCH repos/floor/material/issues/1 -f "state= open"',
      'gh api -X PATCH repos/floor/material/issues/1 -f "state_reason= duplicate"',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=not-planned',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=clοsed',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=duplicatе',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed=1',
      'gh api -X PATCH repos/floor/material/issues/1 -f state_reason=duplicate=x',
      'gh api -X PATCH repos/floor/material/issues/1 -ifstate=deleted',
      'gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f state_reason=planned',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses issue-close fields under the other narrowings', () => {
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f state=closed', ACTIONS_COMMANDS_DEFAULT, statusOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f state_reason=duplicate', ACTIONS_COMMANDS_DEFAULT, statusOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f state=closed', ACTIONS_COMMANDS_DEFAULT, { ...lead, writes: ['milestones'] })?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f state=closed -f status=Done', ACTIONS_COMMANDS_DEFAULT, closeOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X POST repos/floor/material/milestones -f title=v1', ACTIONS_COMMANDS_DEFAULT, closeOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f status=Done', ACTIONS_COMMANDS_DEFAULT, closeOnly)?.rule).toBe('github-api-write');
  });
});

describe('lead gh api writes: issue-milestone and milestone-state value grammar', () => {
  const milestoneOnly: LeadGithubWriteContext = { ...lead, writes: ['issue-milestone'] };
  const milestoneStateOnly: LeadGithubWriteContext = { ...lead, writes: ['milestone-state'] };

  test('allows the milestone field as a positive integer, null, or quoted, alone or with in-scope fields', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=9',
      'gh api -X PATCH repos/floor/material/issues/1 -F milestone=9',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=null',
      'gh api -X PATCH repos/floor/material/issues/1 -f "milestone=9"',
      'gh api -X PATCH repos/floor/material/issues/1 -f "milestone=null"',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=99999999999999999999',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=null -f milestone=9',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=9 -f state=closed',
      'gh api -iXPATCH repos/floor/material/issues/1 -ifmilestone=9',
    ];
    for (const cmd of cmds) allowed(cmd);
  });

  test('refuses milestone values that are not a bare positive integer or lowercase null', () => {
    const cmds = [
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=09',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=+9',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=9.0',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=9.5',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=9e1',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=0x9',
      'gh api -X PATCH repos/floor/material/issues/1 -f "milestone= 9"',
      'gh api -X PATCH repos/floor/material/issues/1 -f "milestone=9 "',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=Null',
      'gh api -X PATCH repos/floor/material/issues/1 -f "milestone=null "',
      'gh api -X PATCH repos/floor/material/issues/1 -f "milestone= null"',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=nullify',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=nu11',
      'gh api -X PATCH repos/floor/material/issues/1 -f Milestone=9',
      'gh api -X PATCH repos/floor/material/issues/1 -f milestone=9=0',
      'gh api -X PATCH repos/floor/material/issues/1 -ifmilestone=-1',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('milestone fields stay out of the milestone endpoints', () => {
    const cmds = [
      'gh api -X POST repos/floor/material/milestones -f title=v1 -f milestone=9',
      'gh api -X PATCH repos/floor/material/milestones/7 -f milestone=9',
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=closed -f milestone=9',
    ];
    for (const cmd of cmds) denied(cmd);
  });

  test('refuses issue-milestone and milestone-state under the other narrowings', () => {
    const assign = 'gh api -X PATCH repos/floor/material/issues/1 -f milestone=9';
    const close = 'gh api -X PATCH repos/floor/material/milestones/7 -f state=closed';
    expect(refusedByGuard(assign, ACTIONS_COMMANDS_DEFAULT, { ...lead, writes: ['issue-status'] })?.rule).toBe('github-api-write');
    expect(refusedByGuard(assign, ACTIONS_COMMANDS_DEFAULT, { ...lead, writes: ['issue-close'] })?.rule).toBe('github-api-write');
    expect(refusedByGuard(assign, ACTIONS_COMMANDS_DEFAULT, milestoneStateOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard(assign, ACTIONS_COMMANDS_DEFAULT, { ...lead, writes: ['milestones'] })?.rule).toBe('github-api-write');
    expect(refusedByGuard(close, ACTIONS_COMMANDS_DEFAULT, milestoneOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard(close, ACTIONS_COMMANDS_DEFAULT, { ...lead, writes: ['milestones'] })?.rule).toBe('github-api-write');
    expect(refusedByGuard(close, ACTIONS_COMMANDS_DEFAULT, { ...lead, writes: ['issue-status', 'issue-close', 'issue-milestone', 'milestones'] })?.rule).toBe('github-api-write');
    expect(refusedByGuard(assign, ACTIONS_COMMANDS_DEFAULT, milestoneOnly)).toBeNull();
    expect(refusedByGuard(close, ACTIONS_COMMANDS_DEFAULT, milestoneStateOnly)).toBeNull();
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f status=Done', ACTIONS_COMMANDS_DEFAULT, milestoneOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X PATCH repos/floor/material/issues/1 -f state=closed', ACTIONS_COMMANDS_DEFAULT, milestoneOnly)?.rule).toBe('github-api-write');
    expect(refusedByGuard('gh api -X POST repos/floor/material/milestones -f title=v1', ACTIONS_COMMANDS_DEFAULT, milestoneStateOnly)?.rule).toBe('github-api-write');
  });

  test('milestone-state PATCH: path grammar, duplicate in-set fields, and cluster forms', () => {
    allowed('gh api -X PATCH repos/floor/material/milestones/7 -f state=closed -f state=open');
    allowed('gh api -iXPATCH repos/floor/material/milestones/7 -ifstate=closed');
    const cmds = [
      'gh api -X PATCH repos/floor/material/milestones/7/ -f state=closed',
      'gh api -X PATCH repos/floor/material/milestones/07 -f state=closed',
      'gh api -X PATCH repos/floor/material/milestones/ -f state=closed',
      'gh api -X PATCH repos/floor/material/milestones -f state=closed',
      'gh api -X PATCH /repos/floor/material/milestones/7 -f "state=closed "',
      'gh api -X PATCH repos/floor/material/milestones/7 -ifstate=archived',
      'gh api -X PATCH repos/floor/material/milestones/7 -f state=Closed',
      'gh api -X DELETE repos/floor/material/milestones/7',
    ];
    for (const cmd of cmds.slice(0, 7)) denied(cmd);
    denied(cmds[7]!, 'github-comment-delete');
  });
});

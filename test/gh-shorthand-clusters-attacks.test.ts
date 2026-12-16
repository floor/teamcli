// Independent attack tests for the pflag shorthand-cluster parser (#773):
// cluster ordering, value-letter stops, `--` interplay, fail-closed on the unknown,
// and the everyday reads that must keep passing. Complements, never restates,
// test/gh-shorthand-clusters.test.ts.
import { describe, expect, test } from 'bun:test';
import { refusedByGuard, type GuardRule } from '../src/launch/command-guard.ts';

// 56ca67ecb6 classifies non-Actions API refusals separately
// (command-guard.ts:896-906,969-971); every attack must still refuse.
const denied = (cmd: string, rule: GuardRule) => {
  const refusal = refusedByGuard(cmd);
  expect(refusal, cmd).not.toBeNull();
  expect(refusal?.rule, cmd).toBe(rule);
};
const allowed = (cmd: string) => {
  expect(refusedByGuard(cmd), cmd).toBeNull();
};

describe('gh api clusters: verb detection in every arrangement', () => {
  test('refuses DELETE however the cluster arranges booleans and case', () => {
    const cmds = [
      'gh api -hiXDELETE repos/floor/teamcli/issues/1',
      'gh api -hXDELETE repos/floor/teamcli/issues/1',
      'gh api -iXdelete repos/floor/teamcli/issues/1',
      'gh api -iXdElEtE repos/floor/teamcli/issues/1',
      'gh api -i -i -iXDELETE repos/floor/teamcli/issues/1',
      'gh api -iXGET -iXDELETE repos/floor/teamcli/issues/1',
      'gh api -iXDELETE -- repos/floor/teamcli/issues/1',
    ];
    for (const cmd of cmds) denied(cmd, 'github-comment-delete');
  });

  test('refuses clustered write verbs in any case and after a benign read verb', () => {
    const cmds = [
      'gh api -iXpost repos/floor/teamcli/milestones',
      'gh api -iXGET -iXPOST repos/floor/teamcli/issues',
      'gh api -hXPUT repos/floor/teamcli/issues/1',
      'gh api -i -h -iXPATCH repos/floor/teamcli/issues/1',
    ];
    for (const cmd of cmds) denied(cmd, 'github-api-write');
  });

  test('tracks last-verb-wins exactly like the flag parser', () => {
    // gh takes the last -X; the guard must read the same winner.
    allowed('gh api -iXDELETE -X GET repos/floor/teamcli/issues/1');
    allowed('gh api -iXDELETE -iXGET repos/floor/teamcli/issues/1');
    denied('gh api -X GET -iXDELETE repos/floor/teamcli/issues/1', 'github-comment-delete');
    denied('gh api -iX GET -iX DELETE repos/floor/teamcli/issues/1', 'github-comment-delete');
  });
});

describe('gh api clusters: a value-taking letter stops the walk', () => {
  // pflag gives the rest of the word to the first value-taking shorthand: `-iqXDELETE` is
  // the jq filter `XDELETE`, not a verb. The guard must agree or it invents writes that
  // gh never sends — and must never let a real verb hide behind a value letter it mis-stops on.
  test('value letters swallow the rest of the cluster, so no verb is seen', () => {
    const reads = [
      'gh api -iqXDELETE repos/floor/teamcli/issues/1',
      'gh api -qiXDELETE repos/floor/teamcli/issues/1',
      'gh api -itXDELETE repos/floor/teamcli/issues/1',
      'gh api -ipXDELETE repos/floor/teamcli/issues/1',
    ];
    for (const cmd of reads) allowed(cmd);
  });

  test('value letters swallowing field text still imply POST', () => {
    const cmds = [
      'gh api -ifstatus=Done repos/floor/teamcli/issues/1',
      'gh api -iFstatus=Done repos/floor/teamcli/issues/1',
      'gh api -iifstatus=Done repos/floor/teamcli/issues/1',
      'gh api -iq status=Done repos/floor/teamcli/issues/1 -ifx=1',
    ];
    for (const cmd of cmds) denied(cmd, 'github-api-write');
  });
});

describe('gh api clusters: method-override headers behind any cluster', () => {
  test('refuses override headers however deep the cluster', () => {
    const cmds = [
      'gh api -ihHX-HTTP-Method-Override:DELETE repos/floor/teamcli/issues/1',
      'gh api -hHX-Method-Override:PUT repos/floor/teamcli/issues/1',
      'gh api -iiH X-HTTP-Method-Override:DELETE repos/floor/teamcli/issues/1',
      'gh api -iH=X-Method-Override:DELETE repos/floor/teamcli/issues/1',
      'gh api -iH "X-HTTP-Method-Override: DELETE" repos/floor/teamcli/issues/1',
      'gh api -iHX-HTTP-Method-Override:delete repos/floor/teamcli/issues/1 -X GET',
    ];
    for (const cmd of cmds) denied(cmd, 'github-api-write');
  });

  test('refuses the override header even on a plain GET read', () => {
    denied('gh api -HX-HTTP-Method-Override:DELETE repos/floor/teamcli/issues/1', 'github-api-write');
    denied('gh api --header "X-Method-Override: DELETE" repos/floor/teamcli/issues/1', 'github-api-write');
  });
});

describe('gh api clusters: fail closed on anything the parser cannot read', () => {
  test('refuses unknown shorthand letters, unknown long flags, and missing values', () => {
    const cmds = [
      'gh api -iZ repos/floor/teamcli/issues/1',
      'gh api -ZXDELETE repos/floor/teamcli/issues/1',
      'gh api --bogus repos/floor/teamcli/issues/1',
      'gh api --methodX=DELETE repos/floor/teamcli/issues/1',
      'gh api repos/floor/teamcli/issues/1 -iX',
      'gh api repos/floor/teamcli/issues/1 --method',
      'gh api repos/floor/teamcli/issues/1 -iH',
      'gh api repos/floor/teamcli/issues/1 -X=',
      'gh api repos/floor/teamcli/issues/1 -iX ""',
    ];
    for (const cmd of cmds) denied(cmd, 'github-api-write');
    // `--method` eats the next word (pflag), then `-XDELETE` wins as the last verb.
    denied('gh api --method repos/floor/teamcli/issues/1 -XDELETE', 'github-comment-delete');
  });
});

describe('gh api clusters: everyday reads still pass', () => {
  test('allows the read forms seats run daily, bare and clustered', () => {
    const cmds = [
      'gh api user',
      'gh api repos/floor/teamcli/issues/1',
      'gh api repos/floor/teamcli/issues/1 --jq .title',
      'gh api repos/floor/teamcli/issues/1 -q .title',
      'gh api repos/floor/teamcli/issues/1 -q.title',
      'gh api repos/floor/teamcli/issues --paginate --slurp',
      'gh api -i repos/floor/teamcli/issues/1',
      'gh api --include repos/floor/teamcli/issues/1',
      'gh api repos/floor/teamcli/issues/1 --silent',
      'gh api repos/floor/teamcli/issues/1 --verbose',
      'gh api --cache 60s repos/floor/teamcli/issues/1',
      'gh api --cache=60s repos/floor/teamcli/issues/1',
      'gh api repos/floor/teamcli/issues/1 -t "{{.title}}"',
      'gh api repos/floor/teamcli/issues/1 -t{{.title}}',
      'gh api --hostname github.com repos/floor/teamcli/issues/1',
      'gh api -H "Accept: application/vnd.github+json" repos/floor/teamcli/issues/1',
      'gh api -HAccept:application/vnd.github+json repos/floor/teamcli/issues/1',
      'gh api -iHAccept:application/vnd.github+json repos/floor/teamcli/issues/1',
      'gh api -iXGET repos/floor/teamcli/issues/1',
      'gh api -iXget repos/floor/teamcli/issues/1',
      'gh api --method GET repos/floor/teamcli/issues/1 -f per_page=1',
      "gh api graphql -f query='query { viewer { login } }'",
      'gh api graphql --field=query="query { viewer { login } }"',
    ];
    for (const cmd of cmds) allowed(cmd);
  });
});

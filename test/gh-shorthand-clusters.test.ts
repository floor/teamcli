// pflag shorthand-cluster parsing for `gh api` (#773):
// refuses clustered verbs, override headers, fields, and unknown clusters; keeps benign clusters allowed.
import { describe, expect, test } from 'bun:test';
import { refusedByGuard } from '../src/launch/command-guard.ts';

describe('gh api pflag shorthand-cluster parsing (#773)', () => {
  test('refuses clustered and glued DELETE verbs on any path as github-comment-delete', () => {
    const deleteCommands = [
      'gh api -iXDELETE repos/floor/teamcli/issues/1',
      'gh api -iX DELETE repos/floor/teamcli/issues/comments/1',
      'gh api -iX=DELETE repos/floor/teamcli/milestones/3',
      'gh api -iiXDELETE repos/floor/teamcli/issues/1',
      'gh api -hXDELETE repos/floor/teamcli/issues/1',
      'gh api -X GET -iXDELETE repos/floor/teamcli/issues/1',
      'gh api -XDELETE repos/floor/teamcli/issues/1',
      'gh api -X=DELETE repos/floor/teamcli/issues/1',
    ];
    for (const cmd of deleteCommands) {
      expect(refusedByGuard(cmd)?.rule, cmd).toBe('github-comment-delete');
    }
  });

  test('refuses clustered write verbs, implied-POST fields, graphql mutations, and unknown clusters', () => {
    const refused = [
      'gh api -iXPOST repos/floor/teamcli/issues',
      'gh api -iX PUT repos/floor/teamcli/issues/1',
      'gh api -iXPATCH repos/floor/teamcli/issues/1',
      'gh api -ifbody=x repos/floor/teamcli/issues/1/comments',
      'gh api -iFtitle=v1 repos/floor/teamcli/milestones',
      'gh api -iZ repos/floor/teamcli/issues/1',
      'gh api -f repos/floor/teamcli/issues/1',
      "gh api graphql -ifquery='mutation { hidden }'",
      "gh api graphql -iFquery='mutation { hidden }'",
    ];
    for (const cmd of refused) {
      expect(refusedByGuard(cmd)?.rule, cmd).toBe('github-actions');
    }
  });

  test('refuses method-override headers in spaced, equals, glued, and clustered -H forms', () => {
    const overrideHeaders = [
      'gh api -H "X-HTTP-Method-Override: DELETE" repos/floor/teamcli/issues/1',
      'gh api -H=X-HTTP-Method-Override:DELETE repos/floor/teamcli/issues/1',
      'gh api -HX-HTTP-Method-Override:DELETE repos/floor/teamcli/issues/1',
      'gh api --header "X-Method-Override: PUT" repos/floor/teamcli/issues/1',
      'gh api --header=X-Method-Override:DELETE repos/floor/teamcli/issues/1',
      'gh api -iHX-HTTP-Method-Override:DELETE repos/floor/teamcli/issues/1',
      'gh api -iH"X-HTTP-Method-Override: DELETE" repos/floor/teamcli/issues/1',
      'gh api -iH "X-HTTP-Method-Override: DELETE" repos/floor/teamcli/issues/1',
      'gh api -iH=X-HTTP-Method-Override:DELETE repos/floor/teamcli/issues/1',
      'gh api -iHx-http-method-override:delete repos/floor/teamcli/issues/1',
      'gh api -iHX-Method-Override:PUT repos/floor/teamcli/issues/1',
    ];
    for (const cmd of overrideHeaders) {
      expect(refusedByGuard(cmd)?.rule, cmd).toBe('github-actions');
    }
  });

  test('allows benign gh api reads and shorthand clusters', () => {
    const allowed = [
      'gh api -i repos/floor/teamcli',
      'gh api -iHAccept:application/vnd.github+json repos/floor/teamcli',
      'gh api -iH "Accept: application/vnd.github+json" repos/floor/teamcli',
      'gh api -iq.full_name repos/floor/teamcli',
      'gh api -iXGET repos/floor/teamcli/issues -ifstate=open',
      'gh api -iX GET repos/floor/teamcli/issues -f per_page=1',
      "gh api -i graphql -ifquery='query { viewer { login } }'",
    ];
    for (const cmd of allowed) {
      expect(refusedByGuard(cmd), cmd).toBeNull();
    }
  });
});

/**
 * What `check` needs from a validated team file: the `identity` section with
 * its defaults applied, and the seats whose signatures are accepted.
 */

import { DEFAULT_FORBIDDEN } from '../file/signature.ts';
import type { Position, TeamFile } from '../file/types.ts';
import { mergeLedger } from '../store/store.ts';

/** One `display` and `role` the team has had, with the fields a template may use. */
export interface SeatIdentity {
  display: string;
  role: string;
  model: string;
  version: string;
  effort?: string;
}

export interface SignatureRule {
  template: string;
  position: Position;
}

export interface CheckConfig {
  /** Whether `forbiddenPublic` applies. */
  public: boolean;
  commits: SignatureRule & { exemptMerge: boolean };
  pullRequests: SignatureRule;
  /** Author emails whose commits need no signature. */
  humans: string[];
  /** A commit: it and everything reachable from it are skipped. */
  since?: string;
  /** The file's patterns; the defaults are added by `forbiddenPatterns`. */
  forbidden: string[];
  forbiddenPublic: string[];
  /** Every seat whose signature is accepted. */
  ledger: SeatIdentity[];
}

/**
 * What `check` reads of a validated file. The accepted signatures are those
 * of the file's seats and of the ledger: every seat the team has had, so the
 * commits of a removed or temporary seat, or of a seat before a version
 * change, still pass.
 */
export function fromTeamFile(team: TeamFile, ledger: readonly SeatIdentity[] = []): CheckConfig {
  const { identity } = team;
  return {
    public: team.visibility === 'public',
    commits: {
      template: identity.signature.commits.template,
      position: identity.signature.commits.position,
      exemptMerge: identity.signature.commits.exempt.includes('merge'),
    },
    pullRequests: identity.signature.pullRequests,
    humans: identity.humans,
    since: identity.since ?? undefined,
    forbidden: identity.forbidden,
    forbiddenPublic: identity.forbiddenPublic,
    ledger: mergeLedger(ledger, team.seats),
  };
}

export interface ForbiddenPattern {
  source: string;
  regex: RegExp;
  /** True when the declared pattern is a blanket `Co-authored-by:` prohibition (not a targeted
   *  ban on a specific vendor or address): exact lines in `VENDOR_CO_AUTHOR_SET` are exempt. */
  exemptVendorCoAuthor?: boolean;
}

const GENERIC_COAUTHOR_SAMPLE = 'Co-authored-by: Someone <someone@example.com>';
const PLAIN_LINE_SAMPLE = 'Agent: Claude Opus 5.5 · builder';
const PROSE_COAUTHOR_SAMPLE = 'co-authored-by mentions in prose stay prose.';

/** Whether `regex` is a blanket `Co-authored-by:` trailer prohibition rather than a targeted ban
 *  on a specific vendor/address or a catch-all pattern. */
export function isBlanketCoAuthorPattern(regex: RegExp): boolean {
  return regex.test(GENERIC_COAUTHOR_SAMPLE)
    && !regex.test(PLAIN_LINE_SAMPLE)
    && !regex.test(PROSE_COAUTHOR_SAMPLE);
}

/**
 * The patterns that apply to this project: the defaults (a validated file
 * already lists them; they are never left out), the file's, and the public
 * ones when the project is public. Throws on a pattern that isn't a
 * regular expression.
 */
export function forbiddenPatterns(config: CheckConfig): ForbiddenPattern[] {
  const sources = [...DEFAULT_FORBIDDEN, ...config.forbidden, ...(config.public ? config.forbiddenPublic : [])];
  const patterns: ForbiddenPattern[] = [];
  for (const source of new Set(sources)) {
    let regex: RegExp;
    try {
      regex = new RegExp(source);
    } catch (error) {
      throw new Error(
        `forbidden pattern ${JSON.stringify(source)} is not a regular expression: ${(error as Error).message}`,
      );
    }
    patterns.push({ source, regex, exemptVendorCoAuthor: isBlanketCoAuthorPattern(regex) });
  }
  return patterns;
}

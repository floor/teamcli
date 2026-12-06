import { readCiGitHub, type CiGitHub } from './github-read.ts';
import { parseChecks, type Check, type CheckRead } from './wait.ts';

/** GitHub's PR view includes at most 100 check contexts in the same response as the head.
 *  A wait can ask the paginated checks command when the result could have been truncated.
 *  The lane must hold on that fallback, which carries no SHA. */
const ROLLUP_LIMIT = 100;
export const COMMIT_SHA = /^[a-f0-9]{40}$/i;
export const MATERIAL_REPOSITORY = 'floor/material';

export type PrChecks = CheckRead & { head?: string };

function bucket(state: unknown): string {
  switch (state) {
    case 'SUCCESS': return 'pass';
    case 'SKIPPED': case 'NEUTRAL': return 'skipping';
    case 'ERROR': case 'FAILURE': case 'TIMED_OUT': case 'ACTION_REQUIRED': return 'fail';
    case 'CANCELLED': return 'cancel';
    default: return 'pending';
  }
}

type RollupRow = {
  name?: unknown;
  context?: unknown;
  state?: unknown;
  status?: unknown;
  conclusion?: unknown;
  startedAt?: unknown;
  createdAt?: unknown;
  workflowName?: unknown;
};

function checksOf(rows: RollupRow[]): Check[] | null {
  // As with gh pr checks, a rerun replaces the preceding job of the same name and workflow.
  const checks = new Map<string, { check: Check; started: string }>();
  for (const row of rows) {
    const name = row?.name ?? row?.context;
    if (typeof name !== 'string' || name === '') return null;
    const state = row.state ?? (row.status === 'COMPLETED' ? row.conclusion : row.status);
    if (typeof state !== 'string' || state === '') return null;
    const key = JSON.stringify([row.context !== undefined, name, row.workflowName ?? '']);
    const start = row.startedAt ?? row.createdAt;
    const started = typeof start === 'string' ? start : '';
    const prior = checks.get(key);
    if (prior === undefined || started > prior.started || (started === prior.started && bucket(state) !== 'pass')) {
      checks.set(key, { check: { name, bucket: bucket(state) }, started });
    }
  }
  return [...checks.values()].map(({ check }) => check);
}

/** Both the detached wait and the lane service read this packet. The current head and check
 *  contexts come from one PR query. An expected head invalidates only an older cached packet;
 *  a fresh different head remains visible to the caller. */
export function readPrSnapshot(input: CiGitHub & { repo: string; pr: number; expectedHead?: string }) {
  const { repo, pr, expectedHead } = input;
  const fields = repo.toLowerCase() === MATERIAL_REPOSITORY
    ? 'headRefOid,statusCheckRollup,baseRefOid,baseRefName,state,isDraft,body,changedFiles,files,commits,comments,reviews'
    : 'headRefOid,statusCheckRollup';
  return readCiGitHub(input, ['pr', 'view', String(pr), '--repo', repo, '--json', fields],
    expectedHead === undefined ? undefined : (answer) => {
      if (answer.code !== 0) return true;
      try { return (JSON.parse(answer.stdout) as { headRefOid?: unknown }).headRefOid === expectedHead; }
      catch { return false; }
    });
}

export async function readPrChecks(input: CiGitHub & { repo: string; pr: number; expectedHead?: string }): Promise<PrChecks> {
  const { repo, pr } = input;
  const read = await readPrSnapshot(input);
  if (read.code !== 0) return { ok: false, why: read.stderr.trim().split('\n')[0] || 'GitHub could not read the pull request checks' };
  try {
    const view = JSON.parse(read.stdout) as { headRefOid?: unknown; statusCheckRollup?: unknown };
    if (typeof view.headRefOid !== 'string' || !COMMIT_SHA.test(view.headRefOid)
      || (view.statusCheckRollup !== null && !Array.isArray(view.statusCheckRollup))) {
      return { ok: false, why: 'GitHub did not report a head and check list for the pull request' };
    }
    const rows = view.statusCheckRollup ?? [];
    if (rows.length >= ROLLUP_LIMIT) {
      const all = await readCiGitHub(input, ['pr', 'checks', String(pr), '--repo', repo, '--json', 'name,bucket']);
      return parseChecks(all.code, all.stdout, all.stderr);
    }
    const checks = checksOf(rows);
    return checks === null
      ? { ok: false, why: 'GitHub reported a check without a name or state' }
      : { ok: true, checks, head: view.headRefOid };
  } catch {
    return { ok: false, why: 'GitHub did not return valid pull request check data' };
  }
}

import { readCiGitHub, type CiGitHub } from './github-read.ts';
import { COMMIT_SHA } from './pr-checks.ts';

type NightlyStatus = { head: string; id: number; at: number; url: string };
export type NextVerdict =
  | { kind: 'green' | 'red'; status: NightlyStatus }
  | { kind: 'unreported'; head: string }
  | { kind: 'unknown'; why: string };

/** The workflow publishes nightly on the SHA it actually tested. A schedule's default-branch
 *  run record says nothing about next, even when both branches are in the same workflow. */
export async function readNextVerdict(input: CiGitHub, repo: string): Promise<NextVerdict> {
  const unknown = (why: string): NextVerdict => ({ kind: 'unknown', why });
  const result = await readCiGitHub(input, ['api', `repos/${repo}/commits/next/status?per_page=100`]);
  if (result.code !== 0) return unknown('the nightly commit status could not be read');
  try {
    const row = JSON.parse(result.stdout) as { sha?: string; statuses?: unknown[]; total_count?: number };
    if (typeof row.sha !== 'string' || !COMMIT_SHA.test(row.sha) || !Array.isArray(row.statuses)) {
      return unknown('GitHub returned an invalid next status');
    }
    const rows = row.statuses as { context?: string; state?: string; id?: number; created_at?: string; target_url?: string }[];
    const status = rows.find((one) => one?.context === 'nightly');
    if (status === undefined && (row.total_count ?? 0) > rows.length) return unknown('the next status list was truncated');
    if (status === undefined || status.state === 'pending') return { kind: 'unreported', head: row.sha };
    const at = Date.parse(status.created_at ?? '');
    const url = status.target_url;
    if (status.id === undefined || !Number.isSafeInteger(status.id) || !Number.isFinite(at)
      || typeof url !== 'string' || !url.startsWith(`https://github.com/${repo}/actions/runs/`)
      || !/^\d+(?:\/attempts\/\d+)?$/.test(url.slice(`https://github.com/${repo}/actions/runs/`.length))) return unknown('the nightly status is malformed');
    const proved = { head: row.sha, id: status.id, at, url };
    if (status.state === 'success') return { kind: 'green', status: proved };
    if (status.state === 'failure' || status.state === 'error') return { kind: 'red', status: proved };
    return unknown('the nightly status is unrecognised');
  } catch { return unknown('GitHub returned invalid nightly data'); }
}

/** A push with no nightly of its own does not clear a recorded red. A later successful
 *  nightly status is the evidence that the stop can be lifted. */
export function retainNextStop(previous: NextVerdict | undefined, current: NextVerdict): NextVerdict {
  if (previous?.kind !== 'red') return current;
  if (current.kind !== 'red' && current.kind !== 'green') return previous;
  const { status } = current;
  const old = previous.status;
  return status.at > old.at || (status.at === old.at && status.id > old.id) ? current : previous;
}

export function nextHead(verdict: NextVerdict): string | undefined {
  if (verdict.kind === 'unknown') return undefined;
  return verdict.kind === 'unreported' ? verdict.head : verdict.status.head;
}

export function laneCanMerge(verdict: NextVerdict): boolean {
  return verdict.kind === 'green' || verdict.kind === 'unreported';
}

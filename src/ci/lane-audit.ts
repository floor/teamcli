import { readCiGitHub, type CiGitHub } from './github-read.ts';
import { COMMIT_SHA } from './pr-checks.ts';

type Commit = { sha: string; parents: string[]; message: string };

export function nextMergeProblem(commit: Commit): string | null {
  if (commit.parents.length !== 2) return 'it is not a two-parent merge';
  const lines = commit.message.trimEnd().split(/\r?\n/);
  const trailers = lines.slice(lines.findLastIndex((line) => line.trim() === '') + 1);
  const at = trailers.filter((line) => /^Reviewed-at:/i.test(line));
  if (at.length !== 1 || at[0] !== `Reviewed-at: ${commit.parents[1]}`) return 'the Reviewed-at trailer does not name its second parent';
  if (!trailers.some((line) => /^Reviewed-by: \S[^\r\n]* · reviewer$/.test(line))) return 'it has no Reviewed-by reviewer trailer';
  if (!trailers.some((line) => /^Agent: \S[^\r\n]* · \S[^\r\n]*$/.test(line))) return 'it has no Agent trailer';
  return null;
}

async function commitAt(input: CiGitHub, repo: string, ref: string): Promise<Commit | null> {
  const answer = await readCiGitHub(input, ['api', `repos/${repo}/commits/${ref}?per_page=1`]);
  if (answer.code !== 0) return null;
  try {
    const row = JSON.parse(answer.stdout) as { sha?: string; parents?: { sha: string }[]; commit?: { message?: string } };
    if (typeof row.sha !== 'string' || !COMMIT_SHA.test(row.sha)
      || (COMMIT_SHA.test(ref) && row.sha !== ref)
      || !Array.isArray(row.parents) || !row.parents.every((parent) => typeof parent?.sha === 'string' && COMMIT_SHA.test(parent.sha))
      || typeof row.commit?.message !== 'string') return null;
    return { sha: row.sha, parents: row.parents.map((parent) => parent.sha), message: row.commit.message };
  } catch { return null; }
}

/** Audit the branch itself even when no workflow runs on a merge. Walk only the first
 *  parents newly on next; feature-branch commits beneath the second parent are not pushes
 *  to next. Give unreadable history another poll rather than advancing its cursor. */
export async function auditNext(
  input: CiGitHub, repo: string, previous: string | undefined, report: (key: string, lines: string) => Promise<boolean>,
): Promise<string | undefined> {
  let current = await commitAt(input, repo, 'next');
  if (current === null) return previous;
  const tip = current.sha;
  if (previous === undefined || tip === previous) return tip;
  for (let seen = 0; seen < 25; seen++) {
    const why = nextMergeProblem(current);
    if (why !== null && !await report(current.sha, `${repo} next contains ${current.sha}: ${why}.`)) return previous;
    const parent: string | undefined = current.parents[0];
    if (parent === previous) return tip;
    if (parent === undefined) break;
    current = await commitAt(input, repo, parent);
    if (current === null) return previous;
  }
  const reported = await report(`history:${previous}`, `${repo} next: cannot reach audited head ${previous} from ${tip} within 25 first parents. Inspect the branch history.`);
  return reported ? tip : previous;
}

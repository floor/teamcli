import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { githubReadScope } from '../commands/git.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { acquireLockAt } from '../launch/seat-lock.ts';
import { readNoFollow } from '../send/history.ts';
import { writeAtomic } from '../state.ts';
import { CI_WAIT_INTERVAL_MS } from './wait-record.ts';

type GitHubAnswer = { code: number; stdout: string; stderr: string };
export type GitHubRun = (via: 'team-gh' | 'gh', cwd: string, args: readonly string[]) => GitHubAnswer | Promise<GitHubAnswer>;
export type CiGitHub = {
  home: string;
  via: 'team-gh' | 'gh';
  cwd: string;
  github: GitHubRun;
  now: () => number;
  /** Test seam for the non-secret identity selector. */
  scope?: typeof githubReadScope;
};

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const unavailable: GitHubAnswer = { code: 1, stdout: '', stderr: 'the shared GitHub read is in progress or its state cannot be written' };

function cached(path: string, at: number, accept?: (answer: GitHubAnswer) => boolean): GitHubAnswer | null {
  try {
    if (lstatSync(path).size > MAX_SNAPSHOT_BYTES) return null;
    const raw = readNoFollow(path);
    if (raw === null) return null;
    const { sampled, answer } = JSON.parse(raw) as { sampled: number; answer?: GitHubAnswer };
    if (!Number.isFinite(sampled) || sampled > at || at - sampled >= CI_WAIT_INTERVAL_MS
      || typeof answer?.code !== 'number' || typeof answer.stdout !== 'string' || typeof answer.stderr !== 'string'
      || (accept !== undefined && !accept(answer))) return null;
    return answer;
  } catch {
    return null;
  }
}

/** Reuse one read across processes for the same entity GitHub identity and exact query. Plain
 *  gh may have a different caller credential. It keeps its own read and never consumes this cache.
 *  A contended reader waits for its next poll instead of issuing a second network request. */
export async function readCiGitHub(input: CiGitHub, args: readonly string[], accept?: (answer: GitHubAnswer) => boolean): Promise<GitHubAnswer> {
  const run = () => input.github(input.via, input.cwd, args);
  const scope = input.via === 'team-gh' && input.home !== ''
    ? (input.scope ?? githubReadScope)(input.home, input.cwd)
    : null;
  if (scope === null) return run();
  const key = createHash('sha256').update(JSON.stringify([scope, args])).digest('hex');
  const dir = join(machineConfigDir(input.home), 'ci-reads');
  const path = join(dir, `${key}.json`);
  const first = cached(path, input.now(), accept);
  if (first !== null) return first;
  let lock;
  try {
    lock = acquireLockAt(`${path}.lock`, dir);
  } catch {
    return unavailable;
  }
  if (!('release' in lock)) return cached(path, input.now(), accept) ?? unavailable;
  try {
    const sampled = input.now();
    const current = cached(path, sampled, accept);
    if (current !== null) return current;
    const answer = await run();
    const text = JSON.stringify({ sampled, answer });
    if (Buffer.byteLength(text) <= MAX_SNAPSHOT_BYTES) writeAtomic(path, text);
    return answer;
  } catch {
    return unavailable;
  } finally {
    lock.release();
  }
}

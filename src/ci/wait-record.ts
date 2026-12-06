// A seat's wait on CI for one pull request, as one record in the machine folder
// (`<home>/.config/team/ci-waits/<id>.json`, mode 0600 in a 0700 folder). `team wait ci` writes it
// and starts its watcher; the watcher writes the result; the daemon reads it and sends one notice;
// `team status` reads it to say a seat is waiting on CI rather than idle. Nothing here reaches
// GitHub or sends anything.
//
// The records are machine-wide because the limit is: at most `CI_WAITS_PER_MACHINE` watchers poll
// GitHub at once, whatever team they serve. A record is written whole through a temporary file and
// a rename, so a reader sees the old record or the new one.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { machineConfigDir } from '../daemon/paths.ts';
import { mkdirSync, renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { processStartOf } from '../launch/codex-endpoint.ts';

/** One read of the PR's checks a minute: about 60 GitHub requests an hour for one wait. */
export const CI_WAIT_INTERVAL_MS = 60_000;

/** A wait ends after three hours, said as still running. */
export const CI_WAIT_LIMIT_MS = 3 * 60 * 60_000;

/** A PR that shows no check at all for this long ends the wait as `none`. */
export const CI_NO_CHECKS_MS = 10 * 60_000;

/** The most running waits on one machine: at most about 1200 GitHub requests an hour together,
 *  against GitHub's 5000 an hour for one identity. */
export const CI_WAITS_PER_MACHINE = 20;

/** A record whose watcher is not yet recorded is starting for this long, then it is lost. */
export const CI_WATCHER_GRACE_MS = 60_000;

/** How far a process's start may sit from the instant its record took. */
const START_SKEW_MS = 2_000;

export type CiOutcome = 'pass' | 'fail' | 'none' | 'timeout' | 'error' | 'lost';

export type CiResult = {
  outcome: CiOutcome;
  /** Checks that failed or were cancelled. */
  failing: string[];
  /** Checks still running when the wait ended (a timeout). */
  pending: string[];
  total: number;
  finished: string;
  detail?: string;
};

export type CiWait = {
  v: 1;
  id: string;
  /** The checkout, session and seat that asked; the notice goes back there. */
  root: string;
  session: string;
  seat: string;
  project: string;
  /** The folder the GitHub reads run in: the one `team wait ci` ran in. */
  cwd: string;
  /** `team-gh`: the entity's identity, read for each command. `gh`: the seat's own gh login. */
  via: 'team-gh' | 'gh';
  repo: string;
  pr: number;
  head?: string;
  url: string;
  started: string;
  /** The detached watcher, once it started: its pid and its process start, when readable. */
  watcher?: { pid: number; start: number | null };
  result?: CiResult;
  /** Set when a later wait replaced this one: it sends nothing. */
  superseded?: string;
  delivered?: { at: string; to: string; message: string };
  /** Failed sends so far; after `CI_SEND_TRIES` the record stops trying. */
  attempts?: number;
  gaveUp?: string;
};

export function ciWaitsDir(home: string): string {
  return join(machineConfigDir(home), 'ci-waits');
}

function isWait(value: unknown): value is CiWait {
  if (value === null || typeof value !== 'object') return false;
  const one = value as Record<string, unknown>;
  return one.v === 1 && typeof one.id === 'string' && typeof one.root === 'string' && typeof one.session === 'string'
    && typeof one.seat === 'string' && typeof one.repo === 'string' && typeof one.pr === 'number' && typeof one.started === 'string'
    && (one.via === 'team-gh' || one.via === 'gh');
}

/** Every readable record, oldest first. An unreadable one is skipped: it sends nothing. */
export function readCiWaits(home: string): CiWait[] {
  let names: string[];
  try {
    names = readdirSync(ciWaitsDir(home)).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const out: CiWait[] = [];
  for (const name of names) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(ciWaitsDir(home), name), 'utf8'));
      if (isWait(parsed) && `${parsed.id}.json` === name) out.push(parsed);
    } catch {
      // Not a record this build reads.
    }
  }
  return out.sort((a, b) => (a.started < b.started ? -1 : a.started > b.started ? 1 : a.id < b.id ? -1 : 1));
}

export function readCiWait(home: string, id: string): CiWait | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(ciWaitsDir(home), `${id}.json`), 'utf8'));
    return isWait(parsed) && parsed.id === id ? parsed : null;
  } catch {
    return null;
  }
}

/** Writes one record whole. Throws when it cannot: a wait nobody can read is no wait. */
export function writeCiWait(home: string, wait: CiWait): void {
  const dir = ciWaitsDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${wait.id}.json`);
  const next = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(next, `${JSON.stringify(wait, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, path);
}

/** How a record's watcher is read: whether a pid runs, and when it started. */
export type ProcessProbe = { alive(pid: number): boolean; startOf(pid: number): number | null };

export const realProbe: ProcessProbe = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  startOf: (pid) => processStartOf(pid),
};

/** `running`: the recorded watcher is the process still at its pid. `starting`: no watcher yet,
 *  inside the grace. `gone`: anything else. */
export function watcherState(wait: CiWait, nowMs: number, probe: ProcessProbe = realProbe): 'running' | 'starting' | 'gone' {
  if (wait.watcher === undefined) {
    return nowMs - Date.parse(wait.started) < CI_WATCHER_GRACE_MS ? 'starting' : 'gone';
  }
  if (!probe.alive(wait.watcher.pid)) return 'gone';
  if (wait.watcher.start === null) return 'running';
  const start = probe.startOf(wait.watcher.pid);
  return start !== null && Math.abs(start - wait.watcher.start) <= START_SKEW_MS ? 'running' : 'gone';
}

/** A record still owed its result: not ended, not replaced. */
export function openWait(wait: CiWait): boolean {
  return wait.result === undefined && wait.superseded === undefined;
}

/** What `team status` says about one seat: its newest open wait, running or lost. */
export function seatCiWait(
  home: string,
  root: string,
  session: string,
  seat: string,
  nowMs: number,
  probe: ProcessProbe = realProbe,
  waits: readonly CiWait[] = readCiWaits(home),
): { pr: number; repo: string; since: string; state: 'waiting' | 'lost' } | null {
  const open = waits.filter((one) => openWait(one) && one.root === root && one.session === session && one.seat === seat);
  const newest = open[open.length - 1];
  if (newest === undefined) return null;
  const state = watcherState(newest, nowMs, probe);
  return { pr: newest.pr, repo: newest.repo, since: newest.started, state: state === 'gone' ? 'lost' : 'waiting' };
}

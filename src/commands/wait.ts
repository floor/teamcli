// `team wait ci <pr>`: a seat hands one pull request's CI to a watcher and ends its turn. The
// watcher, detached from the seat's pane, reads the PR's checks once a minute; when they end, the
// daemon sends the seat one notice through the ordinary send route, and `team status` says the
// seat is waiting on CI rather than idle in the meantime (src/ci/).
//
// GitHub is read as the seat would read it: through `team gh` (the entity's identity, the token
// read for each command) where an entity identity applies to the folder, and otherwise through the
// seat's own `gh` login, checked with `gh auth status` first. No working login refuses at once.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readArgs } from '../args.ts';
import { callerOf, describeCaller } from '../caller.ts';
import { withoutFileOffer } from '../file/load.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { teamCyclePhase } from '../policy/cycle.ts';
import { refuseCycleBuild } from '../policy/cycle-gate.ts';
import { placedCallerTeam } from '../registry/binding.ts';
import { hostedCommit } from '../host/request-scope.ts';
import type { Command, Io } from '../io.ts';
import {
  CI_WAIT_INTERVAL_MS,
  CI_WAIT_LIMIT_MS,
  CI_WAITS_PER_MACHINE,
  openWait,
  readCiWait,
  readCiWaits,
  realProbe,
  watcherState,
  writeCiWait,
  type CiWait,
  type ProcessProbe,
} from '../ci/wait-record.ts';
import { type GitHubRun } from '../ci/github-read.ts';
import { COMMIT_SHA, readPrChecks } from '../ci/pr-checks.ts';
import { realSpawnWatcher, watchCi } from '../ci/wait.ts';
export type { GitHubRun } from '../ci/github-read.ts';

export const USAGE = `Usage: team wait ci <pr> [--repo <owner/name>]
       team wait ci-lane <pr> <full-head-sha>

Tells this seat once when CI ends on one pull request, pass or fail, without a
turn spent waiting. A detached watcher reads the PR's checks once a minute
(about 60 GitHub requests an hour) for up to three hours; the daemon then sends
this seat one message, or its lead when the seat is gone. Meanwhile team status
shows the seat as waiting on CI. A second wait on the same PR reuses the first.

GitHub is read through team gh where the entity's identity applies, otherwise
through this seat's own gh login; with neither, the wait is refused at once.

The material ci-lane command checks a proposed local merge. It reads the exact
head's gate log and approvals and refuses while the nightly on next is red.
On the daemon that hosts material, ci-lane.json in the machine config folder
enables the lane. Set root to the absolute material checkout and rules to the
absolute fast-lane-rules.json from Floor docs, beside fast-lane-measure.ts.

Exits 0 when the wait runs or an earlier one is reused, 1 when it is refused,
2 when the invocation can't be read.
`;

export type WaitSources = {
  home: string;
  now: () => Date;
  github: GitHubRun;
  spawnWatcher: (wait: CiWait) => { pid: number; start: number | null } | null;
  probe: ProcessProbe;
  sleep?: (ms: number) => Promise<void>;
};

/** `team gh`'s two answers for a folder with no entity identity to use: none applies here, or the
 *  entity names none. Either sends the wait to the seat's own gh login. */
const NO_IDENTITY = /no entity GitHub identity applies|the entity \S+ has no GitHub identity/;

const realGitHub: GitHubRun = (via, cwd, args) => {
  const entry = process.argv[1];
  if (via === 'team-gh' && entry === undefined) return { code: 1, stdout: '', stderr: 'this CLI cannot name its own entry' };
  hostedCommit('node:child_process.spawnSync');
  const ran = via === 'team-gh'
    ? spawnSync(process.execPath, [entry!, 'gh', ...args], { cwd, env: process.env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawnSync('gh', [...args], { cwd, env: process.env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (ran.error !== undefined) return { code: 127, stdout: '', stderr: ran.error.message };
  return { code: ran.status ?? 1, stdout: ran.stdout ?? '', stderr: ran.stderr ?? '' };
};

function realSources(io: Io): WaitSources {
  const home = io.env.HOME ?? '';
  return {
    home,
    now: () => new Date(),
    github: realGitHub,
    spawnWatcher: (wait) => realSpawnWatcher(home, wait),
    probe: realProbe,
  };
}

function refuse(io: Io, why: string): number {
  io.stderr(`team wait ci: ${why}\n`);
  // exit: wait.refused
  return 1;
}

function usage(io: Io, why: string): number {
  io.stderr(`team wait ci: ${why}\n${USAGE}`);
  // exit: wait.usage
  return 2;
}

const firstLine = (text: string): string => text.trim().split('\n')[0] ?? '';

/** Whether `folder` is inside a git checkout: a `.git` entry in it or any folder above it. */
function inCheckout(folder: string): boolean {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true;
    if (dirname(at) === at) return false;
  }
}

/** The PR as GitHub names it, read through the first route that has a working login. */
async function resolvePr(github: GitHubRun, cwd: string, pr: number, repo: string | undefined): Promise<{ ok: true; via: 'team-gh' | 'gh'; repo: string; pr: number; url: string; head?: string } | { ok: false; why: string }> {
  const view = ['pr', 'view', String(pr), '--json', 'number,url,headRefOid', ...(repo === undefined ? [] : ['--repo', repo])];
  let via: 'team-gh' | 'gh' = 'team-gh';
  let read = await github('team-gh', cwd, view);
  if (read.code !== 0 && NO_IDENTITY.test(read.stderr)) {
    via = 'gh';
    const auth = await github('gh', cwd, ['auth', 'status']);
    if (auth.code !== 0) {
      return { ok: false, why: 'this seat has no working GitHub login: no entity GitHub identity applies to this folder and gh auth status fails; nothing is waited on' };
    }
    read = await github('gh', cwd, view);
  }
  if (read.code !== 0) {
    return { ok: false, why: `the pull request could not be read (${firstLine(read.stderr) || `exit ${String(read.code)}`}); nothing is waited on` };
  }
  try {
    const parsed = JSON.parse(read.stdout) as { number?: unknown; url?: unknown; headRefOid?: unknown };
    const url = typeof parsed.url === 'string' ? parsed.url : '';
    const found = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url);
    if (found === null || typeof parsed.number !== 'number') return { ok: false, why: 'GitHub named no pull request; nothing is waited on' };
    const head = typeof parsed.headRefOid === 'string' && COMMIT_SHA.test(parsed.headRefOid) ? parsed.headRefOid : undefined;
    return { ok: true, via, repo: found[1]!, pr: parsed.number, url, ...(head === undefined ? {} : { head }) };
  } catch {
    return { ok: false, why: 'GitHub answered with something that is not a pull request; nothing is waited on' };
  }
}

/** The watcher's own form: reads until the checks end, then writes the result into the record. */
async function runWatcher(id: string, io: Io, sources: WaitSources): Promise<number> {
  const wait = readCiWait(sources.home, id);
  if (wait === null) return refuse(io, `no wait ${id} is recorded`);
  let head = wait.head;
  const result = await watchCi({
    read: async () => {
      const snapshot = await readPrChecks({
        home: sources.home, via: wait.via, cwd: wait.cwd, github: sources.github,
        now: () => sources.now().getTime(), repo: wait.repo, pr: wait.pr,
        ...(head === undefined ? {} : { expectedHead: head }),
      });
      if (snapshot.ok) head = snapshot.head;
      return snapshot;
    },
    sleep: sources.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: () => sources.now().getTime(),
    started: Date.parse(wait.started),
  });
  // Read again before writing: only the result is this process's to add.
  const latest = readCiWait(sources.home, id) ?? wait;
  if (latest.result === undefined && latest.superseded === undefined) writeCiWait(sources.home, { ...latest, result });
  io.stdout(`team wait ci: #${String(wait.pr)} (${wait.repo}) ended ${result.outcome}\n`);
  return 0;
}

export async function runWait(argv: string[], io: Io, sources: WaitSources = realSources(io)): Promise<number> {
  const args = readArgs(argv, ['repo', 'run'], []);
  if (args.error) return usage(io, args.error);
  const subcommand = args.rest[0];
  if (subcommand === 'ci-lane') {
    const [, number, head] = args.rest;
    if (args.rest.length !== 3 || number === undefined || head === undefined || !/^[1-9][0-9]{0,8}$/.test(number) || !COMMIT_SHA.test(head)
      || args.values.repo !== undefined || args.values.run !== undefined) return usage(io, 'use team wait ci-lane <pr> <full-head-sha>');
    const placed = placedCallerTeam(sources.home, io);
    const loaded = readTeamConfig(placed === null ? io.cwd : placed.root, { home: sources.home });
    if (loaded.ok && teamCyclePhase(sources.home, loaded.root, sources.now(), loaded.team) === 'build') {
      return refuseCycleBuild({
        io,
        json: false,
        command: 'wait ci-lane',
        id: 'wait.cycle-blocked',
        project: loaded.team.project,
        target: `pr #${number}`,
        caller: describeCaller(callerOf(io)),
        dir: dirname(loaded.path),
        now: sources.now(),
      });
    }
    const { ciLaneMergeGate } = await import('../ci/lane-runtime.ts');
    let why: string | null;
    try {
      why = await ciLaneMergeGate({ home: sources.home, cwd: io.cwd, via: 'team-gh', github: sources.github,
        now: () => sources.now().getTime(), pr: Number(number), head: head.toLowerCase() });
    } catch { why = 'the CI lane could not be read'; }
    if (why !== null) return refuse(io, why);
    io.stdout(`team wait ci-lane: #${number} at ${head} passes the lane gate\n`);
    // exit: wait.lane-green
    return 0;
  }
  if (subcommand !== 'ci') return usage(io, 'name what to wait on: ci or ci-lane');
  const runId = args.values.run;
  if (runId !== undefined) return runWatcher(runId, io, sources);
  if (args.rest.length !== 2) return usage(io, 'name one pull request: team wait ci <pr>');
  const prText = args.rest[1]!.replace(/^#/, '');
  if (!/^[1-9][0-9]{0,8}$/.test(prText)) return usage(io, `"${args.rest[1]!}" is not a pull request number`);
  const repo = args.values.repo;
  if (repo !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return usage(io, `"${repo}" is not owner/name`);

  const caller = callerOf(io);
  if (caller.kind !== 'seat') {
    return refuse(io, `only a seat of this team waits on CI; this call is ${caller.kind === 'owner' ? 'the owner' : describeCaller(caller)}`);
  }
  // The pane places the seat before the folder does, as a send does: a lead sitting in its lobby,
  // or in another team's folder, is still the seat of the team whose state records its pane.
  const placed = placedCallerTeam(sources.home, io);
  const loaded = readTeamConfig(placed === null ? io.cwd : placed.root, { home: sources.home });
  if (!loaded.ok) {
    const message = loaded.errors.map((problem) => problem.message).join('; ');
    return refuse(io, withoutFileOffer(message) || 'the team file cannot be read');
  }
  const { team, root } = loaded;
  if (!team.seats.some((seat) => seat.name === caller.name)) {
    return refuse(io, `only a seat of this team waits on CI; this call is ${describeCaller(caller)}`);
  }

  // GitHub is read from the folder the seat runs in when that is a checkout (its remote names the
  // repository), and from the team's own root otherwise, such as the lobby.
  const cwd = inCheckout(io.cwd) ? io.cwd : root;
  const pr = await resolvePr(sources.github, cwd, Number(prText), repo);
  if (!pr.ok) return refuse(io, pr.why);
  const label = `#${String(pr.pr)} (${pr.repo})`;
  const nowMs = sources.now().getTime();
  const waits = readCiWaits(sources.home);
  const mine = waits.filter((one) => openWait(one) && one.root === root && one.session === team.session && one.seat === caller.name
    && one.repo === pr.repo && one.pr === pr.pr);
  const id = randomUUID();
  for (const one of mine) {
    if (watcherState(one, nowMs, sources.probe) !== 'gone') {
      io.stdout(`team wait ci: already waiting on CI for ${label} since ${one.started}; that wait is kept\n`);
      // exit: wait.reused
      return 0;
    }
    writeCiWait(sources.home, { ...one, superseded: id });
  }
  const running = waits.filter((one) => openWait(one) && watcherState(one, nowMs, sources.probe) !== 'gone').length;
  if (running >= CI_WAITS_PER_MACHINE) {
    return refuse(io, `this machine already runs ${String(CI_WAITS_PER_MACHINE)} CI waits, the most it polls GitHub for at once; nothing is waited on`);
  }

  const wait: CiWait = {
    v: 1, id, root, session: team.session, seat: caller.name, project: team.project, cwd,
    via: pr.via, repo: pr.repo, pr: pr.pr, url: pr.url, started: new Date(nowMs).toISOString(),
    ...(pr.head === undefined ? {} : { head: pr.head }),
  };
  writeCiWait(sources.home, wait);
  const watcher = sources.spawnWatcher(wait);
  if (watcher === null) {
    writeCiWait(sources.home, { ...wait, superseded: 'the watcher could not start' });
    return refuse(io, `the watcher for ${label} could not start; nothing is waited on`);
  }
  writeCiWait(sources.home, { ...wait, watcher });
  io.stdout(`team wait ci: waiting on CI for ${label}: one notice when it ends, read every ${String(CI_WAIT_INTERVAL_MS / 1000)} s for up to ${String(CI_WAIT_LIMIT_MS / 3_600_000)} hours\n`);
  // exit: wait.started
  return 0;
}

const waitCommand: Command = (argv, io) => runWait(argv, io);
export default waitCommand;

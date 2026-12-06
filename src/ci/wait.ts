// The two moving parts of a CI wait: the watcher, which reads one PR's checks once a minute until
// they end, and the daemon's tick, which sends one notice per ended wait through the ordinary send
// route under the daemon's reminder authority. The watcher never holds a GitHub token itself: each
// read is one `team gh` (or, where no entity identity applies, `gh`) command, so the token is read
// for that one command, exactly as a seat's own `team gh` would read it.
import { createHash } from 'node:crypto';
import { closeSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { readTeamConfig } from '../file/team-config.ts';
import type { TeamFile } from '../file/types.ts';
import type { DaemonDirectContext, DaemonDirectRequest, DaemonDirectResult } from '../reminder/direct-send.ts';
import {
  CI_NO_CHECKS_MS,
  CI_WAIT_INTERVAL_MS,
  CI_WAIT_LIMIT_MS,
  ciWaitsDir,
  readCiWaits,
  realProbe,
  watcherState,
  writeCiWait,
  type CiOutcome,
  type CiResult,
  type CiWait,
  type ProcessProbe,
} from './wait-record.ts';
import { mkdirSync, openSync } from '../host/guarded-fs.ts';
import { hostedCommit } from '../host/request-scope.ts';

/** Five failed reads in a row end the wait: GitHub, the identity or the network is not answering. */
const CI_READ_ERRORS = 5;

/** A notice that cannot be sent after this many beats is given up, and said in the daemon log. */
const CI_SEND_TRIES = 10;

export type Check = { name: string; bucket: string };
export type CheckRead = { ok: true; checks: Check[] } | { ok: false; why: string };

/** One `gh pr checks --json name,bucket` answer. A PR with no checks yet answers on stderr. */
export function parseChecks(code: number, stdout: string, stderr: string): CheckRead {
  if (stdout.trim() === '' && /no checks reported/i.test(stderr)) return { ok: true, checks: [] };
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return { ok: false, why: 'gh printed no check list' };
    const checks: Check[] = [];
    for (const one of parsed as { name?: unknown; bucket?: unknown }[]) {
      if (typeof one?.name !== 'string' || typeof one.bucket !== 'string') return { ok: false, why: 'gh printed a check without a name or bucket' };
      checks.push({ name: one.name, bucket: one.bucket });
    }
    return { ok: true, checks };
  } catch {
    const said = stderr.trim().split('\n')[0] ?? '';
    return { ok: false, why: said === '' ? `gh exited ${String(code)} with no check list` : said };
  }
}

function resultOf(outcome: CiOutcome, failing: string[], pending: string[], total: number, at: number, detail?: string): CiResult {
  return { outcome, failing, pending, total, finished: new Date(at).toISOString(), ...(detail === undefined ? {} : { detail }) };
}

/**
 * Reads the checks once a minute until every one has ended (pass or fail), no check has shown
 * for `CI_NO_CHECKS_MS`, the wait is `CI_WAIT_LIMIT_MS` old, or GitHub failed `CI_READ_ERRORS`
 * times in a row. Skipped checks count as ended. One read per interval, never more.
 */
export async function watchCi(input: {
  read: () => Promise<CheckRead>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  started: number;
  intervalMs?: number;
  limitMs?: number;
  noChecksMs?: number;
}): Promise<CiResult> {
  const interval = input.intervalMs ?? CI_WAIT_INTERVAL_MS;
  const limit = input.limitMs ?? CI_WAIT_LIMIT_MS;
  const noChecks = input.noChecksMs ?? CI_NO_CHECKS_MS;
  let errors = 0;
  let lastPending: string[] = [];
  let lastTotal = 0;
  for (;;) {
    const got = await input.read();
    const at = input.now();
    if (!got.ok) {
      errors += 1;
      if (errors >= CI_READ_ERRORS) {
        return resultOf('error', [], lastPending, lastTotal, at, `GitHub could not be read ${String(errors)} times in a row: ${got.why}`);
      }
    } else {
      errors = 0;
      const pending = got.checks.filter((one) => one.bucket === 'pending').map((one) => one.name);
      lastPending = pending;
      lastTotal = got.checks.length;
      if (got.checks.length > 0 && pending.length === 0) {
        const failing = got.checks.filter((one) => one.bucket === 'fail' || one.bucket === 'cancel').map((one) => one.name);
        return resultOf(failing.length > 0 ? 'fail' : 'pass', failing, [], got.checks.length, at);
      }
      if (got.checks.length === 0 && at - input.started >= noChecks) return resultOf('none', [], [], 0, at);
    }
    if (at - input.started >= limit) return resultOf('timeout', [], lastPending, lastTotal, at);
    await input.sleep(interval);
  }
}

/** The message id of a wait's one notice: the same on every retry, so it cannot arrive twice. */
export function ciNoticeId(wait: Pick<CiWait, 'id'>): string {
  const hex = createHash('sha256').update(`ci-wait\0${wait.id}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The notice's words. `redirected`: the seat that asked is gone, and its lead is told. */
export function ciNotice(wait: CiWait, result: CiResult, redirected = false): string {
  const pr = `#${String(wait.pr)} (${wait.repo})`;
  const again = `run team wait ci ${String(wait.pr)} to wait again`;
  let body: string;
  switch (result.outcome) {
    case 'pass':
      body = `CI passed on ${pr}: all ${String(result.total)} checks ended green. ${wait.url}`;
      break;
    case 'fail':
      body = `CI failed on ${pr}: ${String(result.failing.length)} of ${String(result.total)} checks failed: ${result.failing.join(', ')}. ${wait.url}`;
      break;
    case 'none':
      body = `No CI checks appeared on ${pr} within ${String(CI_NO_CHECKS_MS / 60_000)} minutes; the wait stopped. ${wait.url}`;
      break;
    case 'timeout':
      body = `CI on ${pr} was still running after ${String(CI_WAIT_LIMIT_MS / 3_600_000)} hours (${result.pending.join(', ') || 'no check named'}); the wait stopped, ${again}. ${wait.url}`;
      break;
    case 'error':
      body = `The CI wait for ${pr} stopped: ${result.detail ?? 'GitHub could not be read'}; ${again}. ${wait.url}`;
      break;
    case 'lost':
      body = `The CI wait for ${pr} stopped without a result: its watcher is gone; ${again}. ${wait.url}`;
      break;
  }
  return redirected ? `${wait.seat} asked to be told when CI ended, and is gone: ${body}` : body;
}

/** The seat the notice goes to: the one that asked while it is a declared, running, non-human
 *  seat of the team; otherwise the team's lead. Null when neither stands. */
function recipientOf(team: TeamFile, seat: string): { seat: string; redirected: boolean } | null {
  const declared = team.seats.find((one) => one.name === seat);
  if (declared !== undefined && declared.stopped !== true && declared.human !== true) return { seat, redirected: false };
  if (team.orchestrator === '') return null;
  return { seat: team.orchestrator, redirected: true };
}

function samePath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

export type CiSend = (context: DaemonDirectContext, request: DaemonDirectRequest) => Promise<DaemonDirectResult>;

export type CiTickEvent =
  | { kind: 'sent'; id: string; to: string }
  | { kind: 'retry'; id: string; why: string }
  | { kind: 'gave-up'; id: string; why: string }
  | { kind: 'no-recipient'; id: string };

/**
 * One beat of delivery: every ended wait in a checkout this daemon hosts gets its one notice, sent
 * as a reminder (any declared, non-human seat of a hosted team, through that seat's own delivery
 * order and the watch's wake rules). A wait whose watcher is gone without a result is ended as
 * `lost` first. A failed send is tried again on later beats under the same message id.
 */
export async function ciWaitTick(input: {
  home: string;
  now: Date;
  hosted: readonly string[];
  send: CiSend;
  log?: (line: string) => void;
  probe?: ProcessProbe;
  loadTeam?: (root: string) => TeamFile | null;
}): Promise<CiTickEvent[]> {
  const log = input.log ?? (() => {});
  const probe = input.probe ?? realProbe;
  const loadTeam = input.loadTeam ?? ((root: string) => {
    const loaded = readTeamConfig(root, { home: input.home });
    return loaded.ok ? loaded.team : null;
  });
  const events: CiTickEvent[] = [];
  const nowMs = input.now.getTime();
  for (const wait of readCiWaits(input.home)) {
    if (wait.delivered !== undefined || wait.superseded !== undefined || wait.gaveUp !== undefined) continue;
    if (!input.hosted.some((root) => samePath(root, wait.root))) continue;
    let result = wait.result;
    if (result === undefined) {
      if (watcherState(wait, nowMs, probe) !== 'gone') continue;
      result = resultOf('lost', [], [], 0, nowMs);
      wait.result = result;
      writeCiWait(input.home, wait);
    }
    const team = loadTeam(wait.root);
    const to = team === null ? null : recipientOf(team, wait.seat);
    if (to === null) {
      wait.gaveUp = team === null ? 'the team file could not be read' : 'no seat or lead to tell';
      writeCiWait(input.home, wait);
      log(`ci-wait ${wait.id}: #${String(wait.pr)} ended ${result.outcome}, and ${wait.gaveUp}; nothing was sent`);
      events.push({ kind: 'no-recipient', id: wait.id });
      continue;
    }
    const message = ciNoticeId(wait);
    const sent = await input.send(
      { reminder: 'ci-wait', due: wait.id, recipients: [{ root: wait.root, session: wait.session, seat: to.seat }] },
      { root: wait.root, seat: to.seat, body: ciNotice(wait, result, to.redirected), id: message },
    );
    if (sent.ok) {
      wait.delivered = { at: input.now.toISOString(), to: to.seat, message };
      writeCiWait(input.home, wait);
      log(`ci-wait ${wait.id}: #${String(wait.pr)} ended ${result.outcome}; ${to.seat} was told`);
      events.push({ kind: 'sent', id: wait.id, to: to.seat });
      continue;
    }
    const attempts = (wait.attempts ?? 0) + 1;
    wait.attempts = attempts;
    const why = sent.text.trim().split('\n')[0] ?? 'the send did not go';
    if (attempts >= CI_SEND_TRIES) {
      wait.gaveUp = `the notice could not be sent after ${String(attempts)} tries: ${why}`;
      log(`ci-wait ${wait.id}: ${wait.gaveUp}`);
      events.push({ kind: 'gave-up', id: wait.id, why });
    } else {
      events.push({ kind: 'retry', id: wait.id, why });
    }
    writeCiWait(input.home, wait);
  }
  return events;
}

type Spawn = (command: string, args: readonly string[], options: Record<string, unknown>) => { pid?: number; unref(): void };

/** The real start, behind the hosted effect guard as every process a command starts is. */
function startDetached(command: string, args: readonly string[], options: Record<string, unknown>): { pid?: number; unref(): void } {
  hostedCommit('node:child_process.spawn');
  return nodeSpawn(command, [...args], options);
}

/**
 * Starts the watcher for one recorded wait: this same CLI, `wait ci --run <id>`, in a new session
 * and process group (`detached`), with no terminal, its output in the wait's own log, and not
 * waited on. It outlives the seat's turn and a restart of the seat's pane.
 */
export function realSpawnWatcher(home: string, wait: CiWait, spawn: Spawn = startDetached): { pid: number; start: number | null } | null {
  const entry = process.argv[1];
  if (entry === undefined) return null;
  let out: number;
  try {
    mkdirSync(ciWaitsDir(home), { recursive: true, mode: 0o700 });
    out = openSync(join(ciWaitsDir(home), `${wait.id}.log`), 'a', 0o600);
  } catch {
    return null;
  }
  try {
    const child = spawn(process.execPath, [entry, 'wait', 'ci', '--run', wait.id], {
      cwd: wait.cwd,
      env: process.env,
      detached: true,
      stdio: ['ignore', out, out],
    });
    child.unref();
    if (child.pid === undefined) return null;
    return { pid: child.pid, start: realProbe.startOf(child.pid) };
  } catch {
    return null;
  } finally {
    try {
      closeSync(out);
    } catch {
      // Already closed.
    }
  }
}

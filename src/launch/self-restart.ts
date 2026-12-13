// A seat's restart of itself (`team restart <own-seat> --self`).
//
// A restart run from inside a seat's own pane would close the process running it, so the seat
// does not restart itself: it records one signed request here and returns at once. The daemon's
// heartbeat reads the requests of each hosted route and runs the ordinary `team restart <seat>
// --resume <conversation>` for a request only once herdr reads the seat idle or done at an empty
// prompt (no turn, no unsent text, no dialog), re-read right before, and only while the load
// guard lets a launch through. The heartbeat is the retry: a seat still working waits for a later
// beat. A request older than `SELF_RESTART_BOUND_MS` is given up and said to the team's lead.
//
// The request is the seat's own: `team restart --self` writes it only for a caller proven on
// the seat's recorded pane, and the daemon acts on it only while its signature verifies under the
// machine's message key and the seat's recorded launch, pane and conversation are still the ones
// the request names. A request that describes an earlier launch is dropped unrun.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Caller } from '../caller.ts';
import type { TeamFile } from '../file/types.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { linkSync, mkdirSync, renameSync, unlinkSync } from '../host/guarded-fs.ts';
import type { Io } from '../io.ts';
import { readState } from '../state.ts';
import { acquireSeatLock } from './seat-lock.ts';
import { messageKeyOf, messageKeyState, signDomain, verifyDomain } from '../store/keys.ts';
import { launchLimit } from '../watch/machine.ts';
import type { UpSources } from '../commands/up.ts';
import type { SelfRequest } from '../commands/restart.ts';
import { idleNow } from './restore-relaunch.ts';

/** How long a queued self-restart waits for its seat to come idle before it is given up. */
export const SELF_RESTART_BOUND_MS = 30 * 60_000;

/** How often the daemon's heartbeat looks for queued requests, at most. */
export const SELF_RESTART_LOOK_MS = 1_000;

const DOMAIN = 'team-self-restart-v1\n';

export type SelfRestartRequest = {
  format: 1;
  seat: string;
  session: string;
  /** The seat's recorded conversation, resumed by the restart. */
  conversation: string;
  /** The pane and launch identity the request was made from: a later launch drops it. */
  pane: string;
  launched: string;
  requested_at: string;
  channel_restore?: true;
  /** A signed one-seat stop; absence retains the existing restart protocol. */
  action?: 'stop';
  signature: string;
};

type Signed = Omit<SelfRestartRequest, 'signature'>;

const folderOf = (dir: string, session: string): string => join(dir, 'self-restart', session);
export const selfRestartPath = (dir: string, session: string, seat: string): string => join(folderOf(dir, session), `${seat}.json`);

const identity = (launched: unknown): string => JSON.stringify(launched ?? null);

/** Writes the signed request for the seat's current launch; a second request replaces the first. */
export function writeSelfRestartRequest(input: {
  home: string; dir: string; session: string; seat: string; conversation: string; pane: string; launched: unknown; now: Date; channelRestore?: true; action?: 'stop';
}): SelfRestartRequest {
  const body: Signed = {
    format: 1, seat: input.seat, session: input.session, conversation: input.conversation,
    pane: input.pane, launched: identity(input.launched), requested_at: input.now.toISOString(),
    ...(input.channelRestore === true ? { channel_restore: true } : {}),
    ...(input.action === 'stop' ? { action: 'stop' as const } : {}),
  };
  const request: SelfRestartRequest = { ...body, signature: signDomain(DOMAIN, body, messageKeyOf(input.home)) };
  mkdirSync(folderOf(input.dir, input.session), { recursive: true });
  writeStateFile(selfRestartPath(input.dir, input.session, input.seat), `${JSON.stringify(request, null, 2)}\n`);
  return request;
}

/**
 * The on-start equivalent of the placed lead's --self request. The inbox child proves its
 * own restored CLI and conversation before this records anything. A reconnect of the same
 * process must not retry a request once the daemon has picked it up.
 */
export function queueChannelSelfRestart(input: {
  home: string; dir: string; session: string; seat: string; now: Date;
  prove: () => { pane: string; conversation: string; cli: number; cliBorn: number } | null;
}): boolean {
  const { dir, session, seat } = input;
  const lock = acquireSeatLock(dir, session, seat);
  if (!('release' in lock)) return false;
  try {
    const state = readState(dir);
    if (state.seat_pauses?.[seat] !== undefined) return false;
    const row = state.sessions[session]?.seats[seat];
    if (row?.stage !== 'ready' || row.channel_launch !== false || row.launched === undefined) return false;
    const proof = input.prove();
    if (proof === null || row.pane !== proof.pane || row.agent_session !== proof.conversation) return false;
    const path = selfRestartPath(dir, session, seat);
    mkdirSync(folderOf(dir, session), { recursive: true });
    const mark = `${path}.channel-restore`;
    const binding = JSON.stringify([row.pane, row.agent_session, proof.cli, proof.cliBorn]);
    if (readStateFile(mark) === binding) return true;
    // Keep an explicit --self request if one is already queued for this launch.
    const queued = readRequest(input.home, path).request;
    if (queued?.pane !== row.pane || queued.conversation !== row.agent_session || queued.launched !== identity(row.launched)) {
      writeSelfRestartRequest({ ...input, ...proof, launched: row.launched, channelRestore: true });
    }
    writeStateFile(mark, binding);
    return true;
  } catch {
    return false;
  } finally { lock.release(); }
}

/** The request at `path` and the exact text it was read from, when it parses and its signature
 *  verifies; the text alone otherwise. */
function readRequest(home: string, path: string): { text: string | null; request: SelfRestartRequest | null } {
  let text: string | null = null;
  try {
    text = readStateFile(path);
    if (text === null) return { text, request: null };
    const parsed = JSON.parse(text) as SelfRestartRequest;
    const { signature, ...body } = parsed;
    if (body.format !== 1 || typeof signature !== 'string' || typeof body.seat !== 'string' || typeof body.session !== 'string'
      || typeof body.conversation !== 'string' || typeof body.pane !== 'string' || typeof body.launched !== 'string'
      || typeof body.requested_at !== 'string' || Number.isNaN(Date.parse(body.requested_at))
      || (body.channel_restore !== undefined && body.channel_restore !== true)
      || (body.action !== undefined && body.action !== 'stop')
      || (body.action === 'stop' && body.channel_restore === true)) return { text, request: null };
    const key = messageKeyState(home);
    if (key.kind !== 'key' || !verifyDomain(DOMAIN, body, signature, key.key)) return { text, request: null };
    return { text, request: parsed };
  } catch {
    return { text, request: null };
  }
}

/**
 * Takes the request at `path` for this pass alone: it is renamed to a claimed name, and the
 * claimed file must hold exactly the text that was verified. A newer request published between
 * the read and the rename is put back where it was (only while no newer one stands there) and
 * nothing is acted on. Null when nothing was claimed.
 */
function claim(path: string, text: string | null): Claimed | null {
  const claimed = `${path}.claimed-${randomBytes(8).toString('hex')}`;
  try { renameSync(path, claimed); } catch { return null; }
  let now: string | null = null;
  try { now = readStateFile(claimed); } catch { now = null; }
  const held: Claimed = {
    release: () => requeue(claimed, path),
    done: () => discardClaim(claimed),
    stopping: () => {
      try { writeStateFile(stoppingMark(claimed), `${new Date().toISOString()}\n`); return true; } catch { return false; }
    },
  };
  if (now !== text) {
    held.release();
    return null;
  }
  return held;
}
type Claimed = { release: () => void; done: () => void; stopping: () => boolean };

/** The mark a claim carries once its restart is about to act on the pane: never replayed. */
const stoppingMark = (claimed: string): string => `${claimed}.stopping`;

function drop(path: string): void {
  try { unlinkSync(path); } catch { /* already taken */ }
}

/** Whether `path` is gone: removed now, or already absent. Any other error keeps it. */
function gone(path: string): boolean {
  try { unlinkSync(path); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

/** Removes a finished claim. Its stopping mark goes only once the claim is confirmed gone: a
 *  claim that survives keeps its mark, so a later pass never replays it. */
function discardClaim(claimed: string): void {
  if (gone(claimed)) gone(stoppingMark(claimed));
}

/** Puts a claim back in the queue. The claim is discarded only once the queue name holds it (the
 *  link succeeded) or a newer request is confirmed there; any other error keeps the claim, and
 *  a later pass tries again. */
function requeue(claimed: string, queued: string): boolean {
  try {
    linkSync(claimed, queued);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
  }
  return gone(claimed);
}

/** A UUID-shaped id, stable for one request: a retried notice finds the first. */
function noticeId(root: string, request: SelfRestartRequest): string {
  const hex = createHash('sha256').update(`self-restart\0${root}\0${request.session}\0${request.seat}\0${request.requested_at}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type SelfRestartDeps = {
  /** Runs `team restart` with these words for the seat's own request; the exit code. */
  restart: (argv: string[], io: Io, request: SelfRequest) => Promise<number>;
  stop?: (argv: string[], io: Io, request: SelfRequest) => Promise<number>;
  /** Writes one signed notice to the lead in the request's session; a second write with the
   *  same id finds the first. */
  notify: (input: { session: string; lead: string; body: string; id: string }) => boolean;
  channelRelaunched?: (session: string, seat: string, awaitingOwner: boolean) => void;
  notifyChannelLoss?: (request: SelfRestartRequest) => boolean;
};

/** The refusal id and message of a `--json` restart's output, or null when it printed none. */
function refusalOf(said: string): { id: string; message: string } | null {
  try {
    const parsed = JSON.parse(said) as { id?: unknown; message?: unknown; error?: { id?: unknown; message?: unknown } };
    const one = parsed.error ?? parsed;
    return typeof one.id === 'string' ? { id: one.id, message: typeof one.message === 'string' ? one.message : one.id } : null;
  } catch {
    return null;
  }
}

/** One pass over a route's queued self-restarts: what was done or said, one line each. */
export async function runSelfRestarts(input: {
  home: string; root: string; dir: string; team: TeamFile; sources: UpSources; caller: Caller;
  launchFile?: string; deps: SelfRestartDeps; boundMs?: number;
}): Promise<string[]> {
  const { home, root, dir, team, sources, deps } = input;
  const now = (): Date => sources.now?.() ?? new Date();
  const bound = input.boundMs ?? SELF_RESTART_BOUND_MS;
  const lines: string[] = [];
  let sessions: string[];
  try { sessions = readdirSync(join(dir, 'self-restart')); } catch { return lines; }
  const report = (request: SelfRestartRequest, body: string): void => {
    lines.push(body);
    if (team.orchestrator !== '') deps.notify({ session: request.session, lead: team.orchestrator, body, id: noticeId(root, request) });
  };
  for (const session of sessions) {
    // A claim left by an earlier pass that ended mid-run (the daemon's passes run one at a time,
    // so any claim found here is not this pass's). One whose restart had recorded that it was
    // stopping may have acted on the pane: said once to the lead and dropped, never replayed.
    // One without that mark acted on nothing and goes back in the queue, unless a newer request
    // stands there; the ordinary checks then judge it again.
    let claims: string[];
    try { claims = readdirSync(folderOf(dir, session)).filter((one) => /\.json\.claimed-[0-9a-f]+$/.test(one)); } catch { claims = []; }
    for (const file of claims) {
      const path = join(folderOf(dir, session), file);
      const queuedAt = path.slice(0, path.lastIndexOf('.claimed-'));
      const mark = stoppingMark(path);
      const { request } = readRequest(home, path);
      if (existsSync(mark)) {
        // The notice id is the request's own: a claim that could not be removed this pass says
        // the same notice again, never a second one.
        if (request !== null) report(request, `${request.seat}: an interrupted self-restart had begun stopping its seat; dropped, not run again: check the seat`);
        discardClaim(path);
        continue;
      }
      if (request === null || request.session !== session) { gone(path); continue; }
      if (requeue(path, queuedAt)) lines.push(`${request.seat}: an interrupted self-restart was put back in the queue; it had not begun stopping its seat`);
    }
    // A stopping mark whose claim is gone has nothing left to say.
    let files: string[];
    try { files = readdirSync(folderOf(dir, session)).filter((one) => one.endsWith('.json')); } catch { continue; }
    for (const file of files) {
      const path = join(folderOf(dir, session), file);
      const { text, request } = readRequest(home, path);
      if (request === null || request.session !== session || `${request.seat}.json` !== file) {
        const taken = claim(path, text);
        if (taken === null) continue;
        lines.push(`${session}/${file}: a self-restart request that does not verify; dropped unrun`);
        taken.done();
        continue;
      }
      const { seat, conversation } = request;
      const stopping = request.action === 'stop';
      const held = readState(dir).sessions[session]?.seats[seat];
      const stale = held?.pane !== request.pane || identity(held.launched) !== request.launched || (stopping ? held.agent_session ?? '' : held.agent_session) !== conversation
        || (request.channel_restore === true && held.channel_launch !== false);
      const expired = now().getTime() - Date.parse(request.requested_at) > bound;
      const declared = team.seats.find((one) => one.name === seat);
      if (stale || expired || declared === undefined) {
        const taken = claim(path, text);
        if (taken === null) continue;
        if (stale) lines.push(`${seat}: its ${stopping ? 'self-stop' : 'self-restart'} request names an earlier launch; dropped unrun`);
        else if (expired) report(request, `${seat}: ${stopping ? 'self-stop' : 'self-restart'} given up: it did not come idle with an empty input line within ${String(Math.round(bound / 60_000))} min of ${request.requested_at}; \`team ${stopping ? 'down' : 'restart'} ${seat} --self\` queues it again`);
        else report(request, `${seat}: ${stopping ? 'self-stop' : 'self-restart'} dropped: the seat is no longer declared`);
        taken.done();
        continue;
      }
      if (request.channel_restore === true && deps.notifyChannelLoss !== undefined) {
        const notifiedPath = `${path}.channel-notified`;
        try {
          if (readStateFile(notifiedPath) !== request.launched) {
            if (!deps.notifyChannelLoss(request)) continue;
            writeStateFile(notifiedPath, request.launched);
          }
        } catch { continue; }
      }
      const machine = sources.machine?.(root);
      const load = stopping || machine === undefined ? null : launchLimit(machine, team.machine, [], now().getTime());
      if (load !== null) continue;
      // Never while it works, holds unsent text or shows a dialog; the restart reads it again
      // under its run lock, on the request's own pane and launch, before it stops anything.
      if (!idleNow(sources, session, request.pane, declared.cli)) continue;
      const taken = claim(path, text);
      if (taken === null) continue;
      const out: string[] = [];
      const env = { ...process.env };
      delete env.HERDR_PANE_ID;
      const io: Io = {
        cwd: root, env, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, caller: input.caller,
        stdout: (one) => out.push(one), stderr: (one) => out.push(one),
      };
      const argv = [seat, ...(stopping ? [] : ['--resume', conversation]), '--session', session, '--json', ...(input.launchFile === undefined ? [] : ['--file', input.launchFile])];
      const operation = stopping ? deps.stop : deps.restart;
      const exit = operation === undefined ? 1 : await operation(argv, io, {
        seat, pane: request.pane, launched: request.launched, conversation, stopping: taken.stopping,
        ...(request.channel_restore === true ? { restoreChannel: true, ownRestore: true } : {}),
      });
      const after = request.channel_restore === true ? readState(dir).sessions[session]?.seats[seat] : undefined;
      const awaitingOwner = after?.waiting?.state === 'waiting-owner';
      const resumedChannel = after?.channel_launch === true && identity(after.launched) !== request.launched;
      if (resumedChannel && (exit === 0 || awaitingOwner)) {
        deps.channelRelaunched?.(session, seat, awaitingOwner);
      }
      if (exit === 0 || (resumedChannel && awaitingOwner)) {
        taken.done();
        lines.push(awaitingOwner
          ? `${seat}: relaunched its recorded conversation and waits for the owner's answer in its pane`
          : stopping ? `${seat}: stopped itself` : `${seat}: restarted itself with its conversation ${conversation}`);
        continue;
      }
      const refused = refusalOf(out.join(''));
      if (refused?.id === (stopping ? 'down.deferred' : 'restart.deferred') || refused?.id === (stopping ? 'down.run-lock' : 'restart.run-lock')) {
        // Proven before any effect: the seat was not idle at an empty prompt under the run lock,
        // or another run held the session. The request stays queued for a later beat, unless a
        // newer one replaced it. Every other outcome, `restart.busy` after a stop included, is
        // reported once and the request dropped: an attempt that may have acted is never retried.
        taken.release();
        continue;
      }
      taken.done();
      report(request, `${seat}: ${stopping ? 'self-stop' : 'self-restart'} failed (${refused?.message ?? `exit ${String(exit)}`})`);
    }
  }
  return lines;
}

/** Whether the route's state folder holds any queued or interrupted request: one folder read per session, so
 *  the daemon's beat starts a pass only when there is something to run. */
export function hasSelfRestartRequests(dir: string): boolean {
  // A route that never queued one costs one existence check; the heartbeat looks once a second.
  if (!existsSync(join(dir, 'self-restart'))) return false;
  try {
    return readdirSync(join(dir, 'self-restart')).some((session) => {
      try { return readdirSync(folderOf(dir, session)).some((one) => one.endsWith('.json') || one.includes('.json.claimed-')); } catch { return false; }
    });
  } catch {
    return false;
  }
}

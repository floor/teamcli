// The private hosted wrapper: the daemon runs a route's watch under the route's own watchdog file
// binding, and holds the session's frozen authority record for as long as it runs. This module is
// wiring; the store and the lifecycle are `watch/epoch-store.ts` and
// `watch/authority-lifecycle.ts`, and the loop is the shared `hostedWatchRun`, unchanged.
//
// The binding and the authority are read from the state folder beside the team file the daemon
// itself resolved. Root and session come from the route; the epoch comes from the lifecycle's
// acquire. No actor value is ever read from argv, JSON or the environment. An absent binding is
// the daemon's own to record — it claims the route's own team file once, under the state lock,
// before its first pass — so every hosted root watches without a prior `up`. The claim is the
// one write this module makes to a watchdog record, and it never overwrites one: a record that
// names another file, or a state that cannot be read, stands the watch down as blocked and says
// so, and no write happens.
//
// The record is the file the loader resolved, and it is compared by that file's identity, not by
// its existence (src/watch/binding.ts). The default team's definition lives in the registry and
// its `.agents/team.yaml` is retired, so the resolved path names no file at all; the identity is
// then the canonical root that path resolves to, which is the key the registry addresses the
// team by. A record naming another root, or another name in this root's `.agents`, still refuses:
// the root/session isolation the binding exists for is unchanged.
//
// The authority is renewed on the daemon's existing fixed heartbeat, not on the sweep's own wait:
// the build exposes `tick`, the host calls it on every daemon beat before any due waiter settles,
// and the wrapper pulses the lifecycle host there. Renewal therefore runs every five seconds
// through a long sweep, a long pass or a long wait, with no second timer and no shortened wait. A
// beat that finds the captured epoch lost or the record unreadable closes the push and aborts the
// loop at once. Every effect additionally passes the shared verifier for the captured
// root/session/epoch immediately before the sender runs; neither a fresh report nor a renew result
// alone admits an effect.
//
// Outbound effects stay blocked until both a sender factory and the shared verifier are injected,
// and the recorded effects state says blocked until the run has actually built its sender under
// the captured epoch; loss, standby and the end of the run close it again. This wrapper makes no
// exactly-once handoff claim and adds no queue, identity or WorkPush request change: drain holds
// ambiguous work for explicit recovery.

import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { activateDeadPaneWatchAsync, paneProcessesOnce, realWatchSources, releaseSettledPaneReads, watchTakeoverVerdictAsync, type WatchSources } from '../commands/watch.ts';
import type { PaneProcesses } from '../herdr.ts';
import type { BrokerWorkSource } from '../idle_work.ts';
import { emptySession, LockBusyError, pidAlive, readStateShared, updateState } from '../state.ts';
import { createWatchHost, type WatchHostReport } from '../watch/authority-lifecycle.ts';
import { sameTeamBinding } from '../watch/binding.ts';
import type { WorkPush } from '../watch/dispatch.ts';
import type { WatchAuthorityHolder } from '../watch/epoch-store.ts';
import { clearWatchHandover, readWatchHandover, writeWatchHandover } from '../watch/handover.ts';
import type { HostedLoop } from '../watch/hosted.ts';
import { watchIdentity } from '../watch/pane.ts';
import type { HostedWatchBuild } from './host.ts';
import type { HostedRoute } from './routes.ts';
import type { HostedEffects } from './watch.ts';
import { hostedWatchRun } from './watch-run.ts';

/** The daemon's existing heartbeat: a busy acquire is retried on the next tick, never parked. */
export const HOSTED_AUTHORITY_TICK_MS = 5_000;

/** What the shared verifier judges: the captured route identity and this host's own epoch. */
export type WatchAuthorityCheck = { root: string; session: string; epoch: string };

export type WatchAuthorityVerdict = { ok: true } | { ok: false; why: string };

/** The shared verifier (`verifyWatchAuthority`) once that export is on this base. It reads the
 *  state under its own lock and re-judges the record for this exact host; this wrapper never
 *  substitutes a lifecycle report or a renew result for it. */
export type WatchAuthorityVerifier = (input: WatchAuthorityCheck) => WatchAuthorityVerdict;

/** What an injected sender factory is given once this host has captured its epoch. */
export type WatchSenderFactoryInput = {
  route: HostedRoute;
  /** The state folder the authority record lives in: dirname of the resolved team file. */
  stateDir: string;
  /** The epoch captured by this host at acquire; never read from a flag, JSON or the environment. */
  epoch: string;
  /** Per-effect verifier: renews and answers true only for an authoritative, fresh record. */
  verify(): boolean;
  log(text: string): void;
};

/** Builds the route's outbound sender. When both the factory and the shared verifier are
 *  injected, the factory's result is required; absent either, effects stay blocked. */
export type WatchSenderFactory = (input: WatchSenderFactoryInput) => WorkPush;

export type HostedWatchAuthorityInput = {
  route: HostedRoute;
  /** The team file the daemon loaded for this route; the only file the hosted watch may read. */
  teamFile: string;
  log(text: string): void;
  /** Injected until the direct sender's actual export lands. Absent keeps effects blocked. */
  sender?: WatchSenderFactory;
  /** The shared verifier for the captured root/session/epoch. Absent keeps effects blocked. */
  verifyAuthority?: WatchAuthorityVerifier;
  /** Test seams: the host's clock and liveness, and the loop's read sources. */
  now?: () => Date;
  alive?: (pid: number) => boolean;
  base?: WatchSources;
  /** Reads the processes in one pane of this route's session, for proving that a recorded pane
   *  watch is the process in the pane its own record names (`watchIdentity`). The read may be
   *  awaited (`paneProcessesAsync`): it runs between the loop's beats, never on the daemon's beat
   *  timer. Absent, or a pane this reader cannot read, is `unproven`: the holder is left to the
   *  ordinary stand-by and is never asked to hand over. No process is signalled by this transfer
   *  in any case. */
  processInfo?: (pane: string) => PaneProcesses | null | Promise<PaneProcesses | null>;
  /**
   * The owning daemon's fresh per-seat liveness for this route's presence channels, keyed by
   * declared seat name. Absent (presence hosting off, or a test without one) means not known, so
   * that seat's native projection is held rather than believed.
   */
  presenceChannelHealthy?: (seat: string) => boolean;
  /**
   * The owning daemon's measured reason for a seat channel it answered unhealthy, when it hosts
   * presence. Display detail for the stuck report's notice; absent, the notice names the channel
   * in the proof's own words.
   */
  presenceChannelReason?: (seat: string) => string | null;
  /**
   * The owning daemon's broker reader, when it hosts the broker. The watch counts a tracker
   * team's takeable work from the snapshot it returns; absent (broker hosting off, the default),
   * the reading stays explicitly unknown and no socket is opened.
   */
  brokerWork?: BrokerWorkSource;
};

/** Whether the daemon's hosted watch would become the active watch for this session. The same
 *  rule as `activateDeadPaneWatch`: the recorded pane is gone, a shell, or other, the heartbeat
 *  is older than three watch intervals, and there is no live pid. Reads the state and writes
 *  nothing. `active` is that answer; `reason` is why. */
export async function daemonWatchVerdict(
  root: string, session: string, sources: WatchSources,
): Promise<{ active: boolean; reason: string }> {
  const verdict = await watchTakeoverVerdictAsync(root, session, sources);
  return { active: verdict.take, reason: verdict.reason };
}

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The route's recorded binding, as this module reads it: absent (the daemon's own to claim),
 *  bound to the route's own team file, or refused (another file, or a state that cannot be
 *  read). A refusal is never permission to write: the record stays exactly as it stands. */
type BindingReading =
  | { kind: 'absent' }
  | { kind: 'bound'; recorded: { file: string; pane?: string } }
  | { kind: 'refused'; why: string };

function readBinding(stateDir: string, session: string, teamFile: string): BindingReading {
  let recorded: { file: string; pane?: string } | undefined;
  try {
    recorded = readStateShared(stateDir).sessions[session]?.watchdog;
  } catch (error) {
    return { kind: 'refused', why: `the session state cannot be read: ${textOf(error)}` };
  }
  if (!recorded) return { kind: 'absent' };
  if (!sameTeamBinding(recorded.file, teamFile)) {
    return { kind: 'refused', why: `the recorded watchdog file "${recorded.file}" is not this route's team file "${teamFile}"` };
  }
  return { kind: 'bound', recorded };
}

type ClaimOutcome =
  | { kind: 'claimed' }
  | { kind: 'present' }
  | { kind: 'refused'; why: string }
  | { kind: 'busy' };

/** Records the route's own team file as the session's watchdog binding, but only when the
 *  session records none. The record is read and written under the state lock, so one another
 *  writer made first is never overwritten: a record naming this file is left as it stands, one
 *  naming another file refuses, and an unreadable or unwritable state refuses. The lock is tried
 *  once — a busy one is answered, not waited for — so the caller retries on the daemon's fixed
 *  beat. The record is keyed by the session the daemon read from this very team file, in the
 *  state folder beside it: no other checkout's session is addressed. */
function claimBinding(stateDir: string, session: string, teamFile: string): ClaimOutcome {
  try {
    return updateState<ClaimOutcome>(stateDir, (state) => {
      const current = (state.sessions[session] ??= emptySession());
      const recorded = current.watchdog;
      if (recorded !== undefined) {
        return sameTeamBinding(recorded.file, teamFile)
          ? { kind: 'present' }
          : {
              kind: 'refused',
              why: `the recorded watchdog file "${recorded.file}" is not this route's team file "${teamFile}"`,
            };
      }
      current.watchdog = { file: teamFile };
      return { kind: 'claimed' };
    }, { waitMs: 0, writeWhen: (outcome) => outcome.kind === 'claimed' });
  } catch (error) {
    if (error instanceof LockBusyError) return { kind: 'busy' };
    return { kind: 'refused', why: `the session state cannot be read or written: ${textOf(error)}` };
  }
}

/** What the standing holder is, when the session's record is a pane watch: a watch proven to be
 *  the process in its own recorded pane, or a pid that has just gone (the next beat acquires). */
type PaneHolder =
  | { kind: 'pane'; pid: number; heartbeat: string }
  | { kind: 'gone' };

/** The session's pane watch record when it is exactly the standing holder and its identity is
 *  proven: the state reader marks a pane watch record by the absence of an epoch
 *  (`src/state.ts`), and `watchIdentity` adds that the recorded pid is the process the record's
 *  own pane lists. An epoch record, a pid-less record, an unreadable pane and another process in
 *  the pane are all `undefined` and left to the ordinary stand-by: an unproven holder is never
 *  asked to hand over, and nothing is signalled in any case. A pid proven gone is the store's own
 *  dead-pid give-way racing this read, so the caller retries on the fixed beat. */
async function paneHolderWatch(
  stateDir: string,
  session: string,
  holder: WatchAuthorityHolder,
  options: { alive(pid: number): boolean; processInfo(pane: string): PaneProcesses | null | Promise<PaneProcesses | null> },
): Promise<PaneHolder | undefined> {
  if (holder.pid === undefined || !Number.isInteger(holder.pid) || holder.pid <= 0) return undefined;
  let record: { pid?: number; heartbeat: string; pane?: string; epoch?: string } | undefined;
  try {
    record = readStateShared(stateDir).sessions[session]?.watch;
  } catch {
    return undefined;
  }
  if (!record || record.epoch !== undefined) return undefined;
  const pid = record.pid;
  if (pid === undefined || pid !== holder.pid) return undefined;
  // The pane's process identity is read outside `watchIdentity`, which stays synchronous: a read
  // that fails or cannot answer is `null`, the same "cannot tell" the synchronous reader gave.
  let processes: PaneProcesses | null = null;
  if (record.pane !== undefined) {
    try {
      processes = await options.processInfo(record.pane);
    } catch {
      processes = null;
    }
  }
  const identity = watchIdentity(
    { pid, ...(record.pane === undefined ? {} : { pane: record.pane }) },
    { alive: options.alive, processInfo: () => processes },
  );
  if (identity.kind === 'gone') return { kind: 'gone' };
  if (identity.kind === 'unproven') return undefined;
  return { kind: 'pane', pid, heartbeat: record.heartbeat };
}

function reportText(report: WatchHostReport): string {
  switch (report.phase) {
    case 'standby':
      if (report.why === 'held') {
        const holder = [
          report.holder.pid === undefined ? undefined : `pid ${String(report.holder.pid)}`,
          report.holder.epoch === undefined ? undefined : report.holder.epoch,
        ].filter((part) => part !== undefined).join(', ');
        return `standby, held${holder === '' ? '' : ` by ${holder}`}`;
      }
      if (report.why === 'refused') return `standby, refused: ${report.error}`;
      return `standby (${report.why})`;
    case 'draining':
      return `draining (${report.why}${report.error === undefined ? '' : `: ${report.error}`})`;
    case 'releasing':
      return `releasing (${report.why}${report.error === undefined ? '' : `: ${report.error}`})`;
    case 'released':
      return `released (${report.why})`;
    case 'authoritative':
      return 'authoritative';
  }
}

async function runAuthoritativeHost(
  input: HostedWatchAuthorityInput,
  stateDir: string,
  loop: HostedLoop,
  setPulse: (pulse: ((at: Date) => boolean) | undefined) => void,
  setEffects: (effects: HostedEffects) => void,
): Promise<number> {
  const clock = input.now ?? (() => new Date());
  const alive = input.alive ?? pidAlive;
  const processInfo = input.processInfo
    ?? ((pane: string) => paneProcessesOnce(
      input.base ?? {},
      pane,
      input.route.session,
      { timeoutMs: 10_000 },
    ));
  const host = createWatchHost(stateDir, input.route.session, { now: clock, alive });
  const loss = new AbortController();
  let lost = false;
  let epoch: string | undefined;
  // A live pane watch holds the route: the transfer's state. `beat` is the pane record's own
  // last heartbeat, and a change means that watch completed another pass after being asked.
  let handover: { requestedAt: string; beat: string; passes: number } | undefined;
  let wroteHandover = false;

  const fail = (why: string): void => {
    if (lost) return;
    lost = true;
    setEffects('blocked');
    input.log(`root ${input.route.root}: the hosted watch cannot continue: ${why}`);
    loss.abort();
  };

  const markLost = (why: string): void => {
    if (lost) return;
    lost = true;
    setEffects('blocked');
    input.log(`root ${input.route.root}: the hosted watch's authority was lost: ${why}`);
    loss.abort();
  };

  /** The route's own binding, re-read from state: a cleared, repointed or unreadable record
   *  ends the run. The binding is never rewritten here — the one claim happened before the
   *  acquire, and a record changed after it is the caller's, not this run's. */
  const bindingLoss = (): string | undefined => {
    const reading = readBinding(stateDir, input.route.session, input.teamFile);
    if (reading.kind === 'refused') return reading.why;
    if (reading.kind === 'absent') {
      return `the session "${input.route.session}" records no watchdog file binding`;
    }
    return undefined;
  };

  // A pulse renews the captured record and rechecks the route's binding. Before acquire
  // completes there is no authority to lose: the beat only drives the same acquisition the
  // acquire loop would, and the loop reads the report itself; a binding that changed or a pulse
  // that failed there ends the run rather than retrying forever. After acquire, any
  // non-authoritative report or changed binding is a loss, at once. The boolean tells the host
  // whether effects are still live, so it never settles a wait true after a loss.
  const pulse = (_at: Date): boolean => {
    // A beat reuses a proof read that is still pending. One that has already settled is dropped
    // here, so this beat's own proof can look again when nothing is in flight.
    releaseSettledPaneReads();
    if (lost) return false;
    try {
      const changed = bindingLoss();
      if (changed !== undefined) {
        if (epoch === undefined) fail(`the watchdog file binding changed: ${changed}`);
        else markLost(`the watchdog file binding changed: ${changed}`);
        return false;
      }
      if (epoch === undefined) {
        host.tick();
        return true;
      }
      const report = host.tick();
      if (report.phase !== 'authoritative') {
        markLost(reportText(report));
        return false;
      }
      return true;
    } catch (error) {
      if (epoch === undefined) fail(`the authority pulse failed before acquire: ${textOf(error)}`);
      else markLost(`the authority pulse failed: ${textOf(error)}`);
      return false;
    }
  };

  // The lifecycle gate: renew the captured record and answer whether this host still holds a
  // fresh authority. It is enough to continue a quiet sweep; it admits no effect.
  const checkOwn = (): boolean => {
    if (lost) return false;
    let report: WatchHostReport;
    try {
      report = host.tick();
    } catch (error) {
      markLost(`the authority check failed: ${textOf(error)}`);
      return false;
    }
    if (report.phase !== 'authoritative') {
      markLost(reportText(report));
      return false;
    }
    if (epoch === undefined) {
      markLost('the captured epoch is not readable');
      return false;
    }
    return true;
  };

  // The per-effect gate: renew first, then the shared verifier for the captured identity. An
  // absent verifier keeps effects closed without draining the read-only loop.
  //
  // Availability limitation: the shared verifier reads the state under its own lock, and a busy
  // lock is reported as a refusal. This wrapper cannot tell that transient contention from a real
  // refusal, so it fails closed and drains rather than retrying or parsing the verifier's words.
  // A busy state folder at the moment of an effect therefore costs the watch its run; a typed
  // busy verdict in the verifier is the later fix, not a why-string heuristic here.
  const verifyEffect = (): boolean => {
    if (!checkOwn()) return false;
    if (epoch === undefined) return false;
    let verdict: WatchAuthorityVerdict | undefined;
    try {
      verdict = input.verifyAuthority?.({ root: input.route.root, session: input.route.session, epoch });
    } catch (error) {
      markLost(`the shared watch authority verifier failed: ${textOf(error)}`);
      return false;
    }
    if (verdict === undefined) {
      markLost('no shared watch authority verifier is wired');
      return false;
    }
    if (!verdict.ok) {
      markLost(`the shared watch authority verifier refused: ${verdict.why}`);
      return false;
    }
    return true;
  };

  try {
    // A request left by a daemon that is not this process was never answered: this run either
    // writes its own or stands by. Leaving it would keep asking for a transfer nobody wants.
    const leftover = readWatchHandover(stateDir);
    if (leftover.kind === 'request' && leftover.request.pid !== process.pid) clearWatchHandover(stateDir);
    // The route's binding before anything else: an absent record is this daemon's own to make,
    // and it is made exactly once, under the state lock. A record that is already there is read
    // lock-free and never rewritten; one that changed since the build refuses like any other
    // change. A busy lock is retried on the fixed beat; a record naming another file, or a state
    // that cannot be read, is never overwritten and stands the run down before it acquires
    // anything. The claim lands before the pulse is installed, so a beat can never mistake the
    // record this run is about to write for a loss.
    for (;;) {
      const before = readBinding(stateDir, input.route.session, input.teamFile);
      if (before.kind === 'refused') {
        fail(`the watchdog file binding changed: ${before.why}`);
        return 0;
      }
      if (before.kind === 'bound') break;
      const claim = claimBinding(stateDir, input.route.session, input.teamFile);
      if (claim.kind === 'claimed') {
        input.log(
          `root ${input.route.root}: the session recorded no watchdog file binding; `
            + (existsSync(input.teamFile)
              ? `recorded this route's team file "${input.teamFile}"`
              // The default team: the definition is in the registry and the conventional file is
              // retired. The binding still names the loader's resolved handle, and its identity
              // is the canonical root that handle resolves to.
              : `recorded this route's team identity "${input.teamFile}" (no file stands there; the root it names is the binding's identity)`),
        );
        break;
      }
      if (claim.kind === 'present') break;
      if (claim.kind === 'busy') {
        if (!(await loop.wait(HOSTED_AUTHORITY_TICK_MS))) return 0;
        continue;
      }
      // A record another writer made between the read and the lock is a change; anything else
      // is a state this run cannot claim through, and neither is ever written over.
      const after = readBinding(stateDir, input.route.session, input.teamFile);
      fail(after.kind === 'refused'
        ? `the watchdog file binding changed: ${after.why}`
        : `the watchdog file binding cannot be claimed: ${claim.why}`);
      return 0;
    }
    setPulse(pulse);
    // A recorded pane watch that is not alive — pane gone, a shell, or other; heartbeat older
    // than three intervals; no live pid — is dropped so this host acquires and becomes the
    // active watch. A live pane watch is left standing and the host stays on standby. No pane
    // is started.
    await activateDeadPaneWatchAsync(input.route.root, input.route.session, {
      ...(input.base ?? realWatchSources),
      alive,
      now: clock,
    });
    // Acquire before the first pass. Lock contention is retried on the existing fixed tick, and
    // so is a live pane watch once it has been asked to hand over; the route's binding is re-read
    // before every attempt so a record cleared or repointed while this host waited stands the
    // watch down instead of acquiring on a stale claim.
    for (;;) {
      const changed = bindingLoss();
      if (changed !== undefined) {
        fail(`the watchdog file binding changed: ${changed}`);
        return 0;
      }
      const report = host.start();
      if (report.phase === 'authoritative') {
        epoch = report.epoch;
        if (wroteHandover) {
          clearWatchHandover(stateDir);
          wroteHandover = false;
        }
        break;
      }
      if (report.phase === 'standby' && report.why === 'busy') {
        if (!(await loop.wait(HOSTED_AUTHORITY_TICK_MS))) return 0;
        continue;
      }
      if (report.phase === 'standby' && report.why === 'held') {
        // A live pane watch is the standing holder: ask it to leave through its own loop and
        // keep the fixed beat until it does. Two of its own completed passes while the request
        // stands mean it is not going to leave — an older watch that never reads the request, or
        // a record whose pid now names another process — and the host stands by honestly rather
        // than waiting forever. Nothing is signalled either way. Every other holder (an
        // authority epoch, a pid-less record, an unreadable one) stands exactly as before and is
        // never asked: an unreadable holder is not permission for a transfer.
        const pane = await paneHolderWatch(stateDir, input.route.session, report.holder, { alive, processInfo });
        if (pane !== undefined && pane.kind === 'gone') {
          // The pid the store still named has gone between its own check and this read: the next
          // beat's acquire finds only a dead pid and takes the record.
          if (!(await loop.wait(HOSTED_AUTHORITY_TICK_MS))) return 0;
          continue;
        }
        if (pane !== undefined && pane.kind === 'pane') {
          const at = clock();
          if (handover === undefined) {
            handover = { requestedAt: at.toISOString(), beat: pane.heartbeat, passes: 0 };
          } else if (pane.heartbeat !== handover.beat) {
            handover.beat = pane.heartbeat;
            handover.passes += 1;
          }
          if (handover.passes >= 2) {
            clearWatchHandover(stateDir);
            wroteHandover = false;
            input.log(
              `root ${input.route.root}: the pane watch did not hand over after ${String(handover.passes)} passes; standing by`,
            );
            loop.standby(`a pane watch holds the session "${input.route.session}" and did not hand over`);
            return 0;
          }
          try {
            writeWatchHandover(stateDir, {
              root: input.route.root,
              session: input.route.session,
              pid: process.pid,
              now: at,
              requestedAt: handover.requestedAt,
            });
            if (!wroteHandover) {
              wroteHandover = true;
              input.log(`root ${input.route.root}: a live pane watch holds the session; asked it to hand over`);
            }
          } catch (error) {
            loop.standby(`the hand-over request could not be written (${textOf(error)})`);
            return 0;
          }
          if (!(await loop.wait(HOSTED_AUTHORITY_TICK_MS))) {
            clearWatchHandover(stateDir);
            return 0;
          }
          continue;
        }
      }
      if (report.phase === 'standby') {
        loop.standby(
          report.why === 'held'
            ? `a watch authority stands for the session "${input.route.session}" (${reportText(report)})`
            : `the watch authority was refused (${reportText(report)})`,
        );
        return 0;
      }
      return 0;
    }
    if (epoch === undefined) return 0;

    const proxy: HostedLoop = {
      // The run sees both ends: the authority lost, or the host stopped (a daemon shutdown). A
      // reader that only watches the signal (the outbox relay's tick) stops at either.
      signal: AbortSignal.any([loop.signal, loss.signal]),
      async wait(ms, options) {
        // A loss that happened during the pass must end the loop now: an aborted signal alone
        // never settles a wait registered after the abort.
        if (loss.signal.aborted) return false;
        const ok = await loop.wait(ms, options);
        if (!ok) return false;
        // Second gate before the next cycle: the beat that released this wait has already run,
        // and the captured authority must still be the record's. This is the liveness gate
        // only; admitting an effect needs the shared verifier as well.
        return checkOwn();
      },
      cycled(at) {
        loop.cycled(at);
      },
      ...(loop.paced === undefined ? {} : { paced: (seconds: number, ordinarySeconds?: number) => loop.paced?.(seconds, ordinarySeconds) }),
      // A nudge ends the wait early; the wait above still asks the authority before the pass.
      ...(loop.nudge === undefined ? {} : { nudge: () => loop.nudge?.() }),
      ...(loop.step === undefined ? {} : { step: (substep) => loop.step?.(substep) }),
      ...(loop.acquirePass === undefined ? {} : {
        acquirePass: async () => {
          if (loss.signal.aborted) return false;
          return loop.acquirePass!();
        },
      }),
      ...(loop.yieldSlice === undefined ? {} : {
        yieldSlice: async () => {
          if (loss.signal.aborted) return;
          await loop.yieldSlice?.();
        },
      }),
      standby(why) {
        // A standing-down watch emits nothing from here on.
        setEffects('blocked');
        loop.standby(why);
      },
      ...(loop.beat === undefined
        ? {}
        : {
            beat() {
              // A due beat landing inside this pass carries the other routes' renewals. A lost run
              // carries nothing: its abort is the end of everything this host would have done.
              if (loss.signal.aborted) return;
              loop.beat?.();
            },
          }),
    };

    // Effects need both halves: the sender and the shared verifier. With either absent the watch
    // still reads and cycles under its captured authority, but no effect leaves this host.
    const canSend = input.sender !== undefined && input.verifyAuthority !== undefined;
    if (input.sender !== undefined && !canSend) {
      input.log(`root ${input.route.root}: the shared watch authority verifier is not wired; outbound effects stay closed`);
    }
    let sender: WorkPush | undefined;
    if (canSend && input.sender !== undefined) {
      sender = input.sender({ route: input.route, stateDir, epoch, verify: verifyEffect, log: input.log });
    }
    const pushWork: WorkPush | undefined = sender === undefined ? undefined : async (request) => {
      if (!verifyEffect()) return { ok: false, refused: 'the watch authority is not current' };
      return sender(request);
    };
    // Open only now: the sender exists under this captured epoch. Until here the recorded state
    // said blocked, and it says blocked again the moment this host stops holding the authority.
    if (sender !== undefined) setEffects('open');

    const run = hostedWatchRun({
      route: input.route,
      log: input.log,
      ...(pushWork === undefined ? {} : { pushWork }),
      ...(input.base === undefined ? {} : { base: input.base }),
      ...(input.presenceChannelHealthy === undefined
        ? {}
        : { presenceChannelHealthy: input.presenceChannelHealthy }),
      ...(input.presenceChannelReason === undefined
        ? {}
        : { presenceChannelReason: input.presenceChannelReason }),
      ...(input.brokerWork === undefined ? {} : { brokerWork: input.brokerWork }),
      // The record carries this runtime's pid; the shared loop must read it as its own.
      pid: process.pid,
    });
    // Before the first pass: a binding that changed between acquire and this line drains now.
    const changed = bindingLoss();
    if (changed !== undefined) {
      markLost(`the watchdog file binding changed: ${changed}`);
      return 0;
    }
    return await run(proxy);
  } finally {
    setPulse(undefined);
    setEffects('blocked');
    // A request this run wrote is withdrawn with it: an ended run is no longer asking, and a
    // request left behind could stand a live pane watch down for a transfer nobody makes.
    if (wroteHandover) clearWatchHandover(stateDir);
    const stopped = host.stop();
    if (stopped.phase === 'releasing') {
      // Honest cleanup: busy or unreadable is not released, and the record does not age out
      // while this process lives. Say it once for the daemon's log and explicit recovery.
      input.log(
        `root ${input.route.root}: the watch authority release is pending (${reportText(stopped)}); `
          + 'the record is still present and is left for explicit recovery',
      );
      // The run is over but this daemon lives: retry ONLY the same epoch's release on the
      // existing fixed beat, never acquire, renew or send. Released or lost clears the pulse.
      setPulse(() => {
        let next: WatchHostReport;
        try {
          next = host.stop();
        } catch (error) {
          input.log(`root ${input.route.root}: the pending watch authority release failed: ${textOf(error)}`);
          return true;
        }
        if (next.phase !== 'releasing') setPulse(undefined);
        return next.phase !== 'releasing';
      });
    }
  }
}

/**
 * The daemon's route-bound hosted watch. With a recorded binding that names another file, or a
 * state that cannot be read, the watch is blocked: it starts standing down with the reason and
 * runs nothing. With none recorded, the run claims the route's own team file first, so every
 * hosted root watches without a prior `up`. It then acquires the session's authority, renews it
 * on every daemon beat, verifies every effect against it, and releases only the captured epoch.
 * Closing outbound effects and draining are its loss behaviour; it never re-acquires, never hands
 * off live, and never claims exactly-once.
 */
export function hostedWatchAuthority(input: HostedWatchAuthorityInput): HostedWatchBuild {
  const stateDir = dirname(input.teamFile);
  const reading = readBinding(stateDir, input.route.session, input.teamFile);
  if (reading.kind === 'refused') {
    input.log(`root ${input.route.root}: the hosted watch is blocked: ${reading.why}`);
    return { run: async () => 0, effects: 'blocked', standby: reading.why };
  }
  // The daemon's fixed tick reaches the lifecycle host through this seam; the run installs it
  // when it starts and clears it when it leaves.
  let pulse: ((at: Date) => boolean) | undefined;
  // Effects start closed and open only once the run has built its sender under the captured
  // epoch. The recorded state is read through this getter on every read, so it can never claim a
  // send this host cannot make: before acquire, on standby, on loss and after the run all read
  // blocked.
  let effects: HostedEffects = 'blocked';
  return {
    effects: () => effects,
    tick: (at) => pulse?.(at),
    run: (loop) => runAuthoritativeHost(input, stateDir, loop, (next) => {
      pulse = next;
    }, (next) => {
      effects = next;
    }),
  };
}

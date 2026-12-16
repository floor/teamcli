import { verifiedWakeRead } from '../../send/wake-read.ts';
import { noteWakeDelivery } from '../../send/wake-delivery-notice.ts';
import { clearUnrecognisedScreen, leadOfRoot, noteUnrecognisedScreen } from '../../send/unrecognised-screen.ts';
import { recordDeliveredBody } from '../../send/readable-wake.ts';
// The wake child: one daemon-admitted typed wake, run in its own process.
//
// The daemon's send server answers `handed` at acceptance and never waits for the screen; this
// child owns the walk from there. It re-reads the seat live (one pane, not a bare shell), takes
// the seat lock, runs `deliverTypedWake` with the pane host, and writes its outcome — the history
// line, the fallback episode, the trace step and the log line — before it exits. Nothing here
// types on its own: the walk is the one module that does, and this child only binds it to a session.
//
// The wake marker beside the staged copy is the reservation the daemon took before it spawned
// this child. A marker that reads `sent` or `read` is an earlier wake's: this request is the same
// wake asked twice and is coalesced with no second child's work. A walk that proves nothing was
// submitted gives the reservation back, so the message keeps its one wake. A walk that sent a key
// and cannot prove the line is still unsent keeps the reservation, so a second request for the
// same id cannot type the line again. A delivered walk records what it was seen to become. A
// child killed mid-walk leaves `reserved`, which is what was known at that point, and the
// watch's own retry in the project's drop folder is still there to wake the seat.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PaneProcesses } from '../../herdr.ts';
import { acquireSeatLock } from '../../launch/seat-lock.ts';
import { logLine } from '../../log.ts';
import { appendHistory } from '../../send/history.ts';
import { noteTypedWake } from '../../send/fallback-events.ts';
import { legStep } from '../../send/steps.ts';
import { typedPaneRefusal } from '../../send/main-pane-fallback.ts';
import { isWakeStuckInBox, type TypedWakeHost, type TypedWakeResult } from '../../send/typed-wake.ts';
import {
  clearWakeHold,
  clearWakeResult,
  markWake,
  recordWakeHold,
  releaseWake,
  wakeMarkAt,
  wakePath,
  wakeResultPath,
  writeWakeResult,
} from '../../send/wake-marker.ts';
import { findSeatAgent, isBareShellPane, type SeatAgents } from '../seat-live.ts';
import type { WakeChildRequest } from './token.ts';
import { seatMailDirIn } from '../../queue/mail-tree.ts';
import { formatSeatBlocked } from '../../watch/seat-block.ts';

/** What the child may read and run. The real entry binds herdr and the typed walk; a scene
 *  hands in its own answers, so no pane is typed into and no session is touched. */
export type WakeChildDeps = {
  agents: SeatAgents;
  processes(session: string, pane: string): PaneProcesses | null;
  /** The pane walk the child exists to run (`deliverTypedWake` in the real entry). */
  walk(host: TypedWakeHost, pane: string, line: string, cli: string, options?: { receipt?: () => boolean; reportBlocked?: true }): Promise<TypedWakeResult>;
  wakeHost(session: string): TypedWakeHost;
  now(): Date;
};

export type WakeChildOutcome =
  | { outcome: 'delivered'; reason: string }
  | { outcome: 'queued'; reason: string }
  | { outcome: 'failed'; reason: string }
  | { outcome: 'coalesced' };

/** True when a key went out and the walk did not prove the line is still unsent. Nothing typed
 *  is that proof. So is a read-back that the line is still in the box, or the walk's own
 *  statement that Enter never went out. */
function submissionUnproven(walk: TypedWakeResult): boolean {
  if (!walk.typed) return false;
  const reason = walk.reason;
  return !(
    reason.includes('no Enter was pressed')
    || reason.includes('still in the box')
    || reason.includes('stayed in the box')
    || reason.includes('the line was not submitted')
  );
}

/**
 * Runs one wake request to its ending and records it. Never throws for a screen the wake could
 * not take: every ending is an outcome word here and a line in the history and the trace. A
 * request whose marker is already sent or read is coalesced and records nothing.
 */
export async function serveWakeChild(request: WakeChildRequest, deps: WakeChildDeps): Promise<WakeChildOutcome> {
  const marker = wakePath(dirname(request.dropPath), request.id);
  const resultPath = wakeResultPath(dirname(request.dropPath), request.id);
  const before = wakeMarkAt(marker);

  /** A mark the walk took on its own clock, counted from the moment the message was staged —
   *  the base the delivery bound reads its two times from. */
  const sinceStaged = (at: number | undefined): number | undefined =>
    at === undefined ? undefined : Math.max(0, at - request.stagedAt);

  const record = async (reason: string, delivered: boolean, ms: number, walked?: TypedWakeResult): Promise<void> => {
    const at = deps.now().toISOString();
    const queued = !delivered && walked?.deferred === true && !walked.typed;
    const outcome = delivered ? 'delivered (typed wake)' : queued ? 'queued, not woken' : 'unreachable';
    const submitMs = sinceStaged(walked?.submittedAt);
    const workingMs = sinceStaged(walked?.workingAt);
    const noted = queued ? { ok: true as const } : noteTypedWake({
      root: request.root, home: request.home, project: request.project, session: request.session, seat: request.seat,
      id: request.id, outcome: delivered ? 'delivered' : 'unreachable', reason, at: new Date(at), ms,
    });
    if (!noted.ok) logLine(request.dir, 'send', request.from, `${request.seat}: the typed-wake fallback outcome was not recorded (${noted.reason})`, deps.now());
    try {
      appendHistory(request.project, request.root, request.home, {
        ts: at,
        from: request.from,
        to: request.seat,
        ...(request.spec === undefined ? {} : { spec: request.spec }),
        ...(request.resolved === undefined ? {} : { resolved: request.resolved }),
        ...(request.from_team === undefined ? {} : { from_team: request.from_team }),
        body: request.body,
        id: request.id,
        outcome,
        note: reason,
        ms,
        via: 'typed',
        ...(request.failed === undefined || request.failed.length === 0 ? {} : { failed: [...request.failed] }),
      });
    } catch {
      // The line is a record of the walk, never a condition of it: the marker and the trace
      // still say what was seen.
    }
    try {
      legStep(
        {
          store: { project: request.project, root: request.root, home: request.home },
          id: request.id,
          session: request.session,
          from: request.from,
          to: request.seat,
          ts: at,
        },
        {
          route: 'typed',
          outcome: delivered ? 'delivered' : queued ? 'held' : 'unreachable',
          ms,
          reason,
          ...(submitMs === undefined ? {} : { submitMs }),
          ...(workingMs === undefined ? {} : { workingMs }),
        },
      );
    } catch {
      // A missing trace line is a missing record, never a failed wake.
    }
    if (!queued) await noteWakeDelivery({ home: request.home, root: request.root, session: request.session,
      seat: request.seat, id: request.id, at: new Date(at), delivered, reason,
      since: new Date(request.stagedAt).toISOString(),
      ...(walked !== undefined && isWakeStuckInBox(walked) ? { retried: true } : {}) },
      { durableOnly: true, log: line => logLine(request.dir, 'send', request.from, line, deps.now()) });
    logLine(
      request.dir,
      'send',
      request.from,
      delivered
        ? `${request.seat}: delivered (typed wake) (drop ${String(request.body.length)} characters, typed; ${reason})`
        : queued ? `${request.seat}: queued while a background task runs; the drop is at ${request.dropPath}`
        : `${request.seat}: the typed wake did not land (${reason}); the drop is at ${request.dropPath}`,
      deps.now(),
    );
  };

  /** A guard refused before the walk could type: the reason is written to the delivery outcome
   *  sidecar BEFORE the reservation goes back, so a waiting caller reads the real reason without
   *  racing the marker unlink or touching team.log. */
  const refuse = async (reason: string): Promise<WakeChildOutcome> => {
    writeWakeResult(resultPath, { id: request.id, at: deps.now().toISOString(), outcome: 'failed', reason });
    releaseWake(marker);
    await record(reason, false, Math.max(0, deps.now().getTime() - request.stagedAt));
    return { outcome: 'failed', reason };
  };

  // The reservation comes first: a request with no marker of its own does not type, and a marker
  // another wake already carried is the same wake asked twice, coalesced with no second child.
  if (before === null) {
    // The daemon takes the reservation before it starts a child. One that is absent belongs to a
    // wake another pass already gave back; one that cannot be read is never typed over or removed,
    // because what an earlier attempt did is unknown.
    const reason = existsSync(marker)
      ? 'the wake reservation could not be read; nothing was typed'
      : 'the wake reservation for this id was not found; nothing was typed';
    writeWakeResult(resultPath, { id: request.id, at: deps.now().toISOString(), outcome: 'failed', reason });
    await record(reason, false, Math.max(0, deps.now().getTime() - request.stagedAt));
    return { outcome: 'failed', reason };
  }
  if (before.state !== 'reserved') {
    // Another wake has already carried this message: a second request for the same id is the
    // same wake asked twice, and the marker is the reservation that coalesces it.
    return { outcome: 'coalesced' };
  }

  const receipt = (): boolean => verifiedWakeRead(request, dirname(request.dropPath));
  const read = async (): Promise<WakeChildOutcome> => {
    const reason = 'the signed read receipt is present; no wake was needed';
    clearWakeResult(resultPath);
    markWake(marker, { id: request.id, at: deps.now().toISOString(), state: 'read', evidence: 'receipt' });
    await noteWakeDelivery({ ...request, at: deps.now(), delivered: true, reason }, { durableOnly: true });
    return { outcome: 'delivered', reason };
  };
  // Queue acceptance and process proof may precede a channel/native read. A
  // confirmed message needs no pane inspection and no typed leg.
  if (receipt()) return read();

  // The one check before any typed line: a daemon wake never types into the owner's or a person's pane.
  const protectedPane = typedPaneRefusal(request.root, request.home, request.seat);
  if (protectedPane !== null) return refuse(protectedPane);
  const found = findSeatAgent(deps.agents, request.session, request.seat);
  if (!found.ok) return refuse(found.reason);
  if (isBareShellPane(request.dir, request.session, request.seat, deps.processes(request.session, found.pane))) {
    return refuse('the seat is back at its shell; nothing was typed');
  }

  const lock = acquireSeatLock(request.dir, request.session, request.seat);
  if (!('release' in lock)) {
    return refuse(`another command holds the seat (pid ${String(lock.held)}); nothing was typed`);
  }
  try {
    const host = deps.wakeHost(request.session);
    if (receipt()) return await read();
    const walk = await deps.walk(host, found.pane, request.line, request.cli, { receipt, reportBlocked: true });
    if (!walk.typed && receipt()) return await read();
    const ms = Math.max(0, deps.now().getTime() - request.stagedAt);
    const seatDrops = seatMailDirIn(request.dir, request.session, request.seat);
    if (!walk.delivered) {
      const reason = walk.blocked !== undefined ? formatSeatBlocked(walk.blocked) : walk.reason;
      const at = deps.now().toISOString();
      if (walk.deferred === true && !walk.typed) {
        writeWakeResult(resultPath, { id: request.id, at, outcome: 'queued', reason });
        recordWakeHold(seatDrops, { kind: 'deferred', reason: `background task running (${reason})`, at });
        releaseWake(marker);
        await record(reason, false, ms, walk);
        return { outcome: 'queued', reason };
      }
      if (walk.blocked !== undefined && !walk.typed) {
        recordWakeHold(seatDrops, { kind: 'screen', reason, at });
      }
      // Recognition can fail before or after paste. The existing episode notice reaches the
      // lead, or the entity main when the affected seat is the lead itself.
      if (walk.unrecognised === true) {
        noteUnrecognisedScreen({ dropDir: seatDrops, root: request.root, session: request.session, home: request.home, seat: request.seat, pane: found.pane, lead: leadOfRoot(request.root, request.home), at: deps.now() });
      }
      // A key that went out, with no proof the line is still unsent, may already have been
      // submitted. The reservation stays, and a second request for this id cannot reserve it.
      if (submissionUnproven(walk)) {
        writeWakeResult(resultPath, { id: request.id, at, outcome: 'failed', reason });
        await record(reason, false, ms, walk);
        return { outcome: 'failed', reason };
      }
      writeWakeResult(resultPath, { id: request.id, at, outcome: 'failed', reason });
      releaseWake(marker);
      await record(reason, false, ms, walk);
      return { outcome: 'failed', reason };
    }
    clearUnrecognisedScreen(seatDrops);
    clearWakeHold(seatDrops);
    recordDeliveredBody({ dropDir: seatDrops, id: request.id, root: request.root, session: request.session, seat: request.seat, home: request.home, wake: request.line, via: 'typed' });
    clearWakeResult(resultPath);
    markWake(marker, {
      id: request.id,
      at: deps.now().toISOString(),
      state: 'sent',
      evidence: 'typed-wake',
    });
    await record(walk.reason, true, ms, walk);
    return { outcome: 'delivered', reason: walk.reason };
  } finally {
    lock.release();
  }
}

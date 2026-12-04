// Whether a seat's channel still counts as a route.
//
// A write to the channel server's stdout proves nothing about the session behind it: a CLI that
// was resumed without the channel flag takes the line and shows nothing. So a channel loses its
// standing on evidence: pushes this listener completed went unanswered by any proving ack while
// the seat sat idle at an empty prompt, on two readings at least `CHANNEL_IDLE_CONFIRM_MS` apart.
// A seat seen working between them is not judged: a long turn cannot ack yet, and its pushes are
// handed over when the turn ends. Two unanswered pushes are needed, or one probe, since a probe
// asks for nothing but the ack.
//
// The withdrawal is kept per listener incarnation, beside its token-ack log, and needs no clearing
// to end: a proving ack at or after it restores the channel. A new listener starts with no record.
// The record only ever takes a route away, so a damaged one reads as no record.
import { join, basename, dirname } from 'node:path';
import { lstatSync } from 'node:fs';
import type { KeyObject } from 'node:crypto';
import { renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { completedPushTimes, offerAckFolder, offerAcks, type OfferAck, type OfferBinding } from '../comms/offer.ts';
import { ensureFolder } from './durable.ts';
import { readRegularNoFollow } from './handover.ts';
import { stampedListing } from './mail-tree.ts';
import { isChannelProbe } from './channel-probe.ts';
import { isRecordSidecarName, readRecord, recordNameOk, verifyRecord } from '../send/record.ts';

/** The least time between the two idle readings that withdraw a channel. */
export const CHANNEL_IDLE_CONFIRM_MS = 60_000;

/** How many of the seat's newest records one reading looks at. */
const EVIDENCE_WINDOW = 12;

const LIVENESS = '.channel-liveness';

type Withdrawal = { at: number; id: string; told?: true };
type Liveness = { v: 1; suspect?: number; withdrawn?: Withdrawal; probed?: number; probeGeneration?: string };

function livenessPath(dropDir: string, listenerKey: string): string | null {
  const acks = offerAckFolder(dropDir, listenerKey);
  return acks === null ? null : join(dirname(dirname(acks)), LIVENESS, `${basename(acks)}.json`);
}

function readLiveness(path: string | null): Liveness {
  if (path === null) return { v: 1 };
  const text = readRegularNoFollow(path);
  if (text === null) return { v: 1 };
  try {
    const parsed = JSON.parse(text) as { suspect?: unknown; withdrawn?: { at?: unknown; id?: unknown; told?: unknown }; probed?: unknown; probeGeneration?: unknown };
    const out: Liveness = { v: 1 };
    if (typeof parsed.suspect === 'number' && Number.isFinite(parsed.suspect)) out.suspect = parsed.suspect;
    if (typeof parsed.probed === 'number' && Number.isFinite(parsed.probed)) out.probed = parsed.probed;
    if (typeof parsed.probeGeneration === 'string') out.probeGeneration = parsed.probeGeneration;
    const held = parsed.withdrawn;
    if (held !== undefined && typeof held.at === 'number' && Number.isFinite(held.at) && typeof held.id === 'string') {
      out.withdrawn = { at: held.at, id: held.id, ...(held.told === true ? { told: true as const } : {}) };
    }
    return out;
  } catch {
    return { v: 1 };
  }
}

function writeLiveness(path: string | null, state: Liveness): boolean {
  if (path === null || !ensureFolder(dirname(path))) return false;
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(next, path);
    return true;
  } catch {
    return false;
  }
}

/** The standing withdrawal of this listener's channel, or null: none, or a proving ack since. */
export function channelWithdrawal(dropDir: string, listenerKey: string, acks: () => readonly OfferAck[], nowMs: number): { at: number; id: string } | null {
  const held = readLiveness(livenessPath(dropDir, listenerKey)).withdrawn;
  if (held === undefined || held.at > nowMs) return null;
  return acks().some((ack) => ack.atMs >= held.at) ? null : { at: held.at, id: held.id };
}

/** The pushes this listener completed at or before `before` with no proving ack since. */
function unansweredPushes(dropDir: string, listenerKey: string, acks: readonly OfferAck[], before: number, key: KeyObject): { count: number; probe: boolean } {
  const listing = stampedListing(dropDir);
  if (listing === null || listing === 'unreadable') return { count: 0, probe: false };
  const newestAck = acks.reduce((newest, ack) => Math.max(newest, ack.atMs), 0);
  const recent: { id: string; at: number }[] = [];
  for (const name of listing.names) {
    if (name.startsWith('.') || isRecordSidecarName(name) || !recordNameOk(name)) continue;
    try {
      const stat = lstatSync(join(listing.folder, name));
      if (stat.isFile() && stat.mtimeMs > newestAck) recent.push({ id: name, at: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  recent.sort((a, b) => b.at - a.at);
  let count = 0;
  let probe = false;
  for (const { id } of recent.slice(0, EVIDENCE_WINDOW)) {
    const pushed = completedPushTimes(listing.folder, id, listenerKey).some((at) => at > newestAck && at <= before);
    if (!pushed) continue;
    count += 1;
    const read = readRecord(join(listing.folder, id), id);
    if (read.ok && read.record !== null && verifyRecord(read.record, key) && isChannelProbe(read.record.payload)) probe = true;
  }
  return { count, probe };
}

export type LivenessStep =
  | { kind: 'steady' }
  | { kind: 'suspect' }
  | { kind: 'restored' }
  /** Withdrawn; `told` is false until `noteChannelLossTold` records the one notice of this loss. */
  | { kind: 'withdrawn'; at: number; id: string; told: boolean };

/**
 * One watch reading of a live channel listener. `statusIdle` is the host's word for the seat;
 * `screenIdle` reads its screen, only when a judgement depends on it.
 */
export async function observeChannel(input: {
  dropDir: string;
  listenerKey: string;
  binding: OfferBinding;
  nowMs: number;
  statusIdle: boolean;
  screenIdle: () => Promise<boolean>;
}): Promise<LivenessStep> {
  const { dropDir, listenerKey, binding, nowMs } = input;
  const path = livenessPath(dropDir, listenerKey);
  const state = readLiveness(path);
  const acks = offerAcks(dropDir, listenerKey, binding);
  const clearSuspect = (): void => {
    if (state.suspect === undefined) return;
    const { suspect: _gone, ...rest } = state;
    writeLiveness(path, rest);
  };
  if (state.withdrawn !== undefined) {
    const held = state.withdrawn;
    if (acks.some((ack) => ack.atMs >= held.at)) {
      const { withdrawn: _gone, suspect: _old, ...rest } = state;
      writeLiveness(path, rest);
      return { kind: 'restored' };
    }
    return { kind: 'withdrawn', at: held.at, id: held.id, told: held.told === true };
  }
  if (!input.statusIdle) {
    clearSuspect();
    return { kind: 'steady' };
  }
  const now = unansweredPushes(dropDir, listenerKey, acks, nowMs, binding.key);
  if (now.count === 0) {
    clearSuspect();
    return { kind: 'steady' };
  }
  if (!(await input.screenIdle())) {
    clearSuspect();
    return { kind: 'steady' };
  }
  if (state.suspect === undefined) {
    writeLiveness(path, { ...state, suspect: nowMs });
    return { kind: 'suspect' };
  }
  if (nowMs - state.suspect < CHANNEL_IDLE_CONFIRM_MS) return { kind: 'suspect' };
  const judged = unansweredPushes(dropDir, listenerKey, acks, state.suspect, binding.key);
  if (judged.count < 2 && !judged.probe) {
    // Not enough before the first reading: this reading starts the next window.
    writeLiveness(path, { ...state, suspect: nowMs });
    return { kind: 'suspect' };
  }
  const { suspect: _used, ...rest } = state;
  const withdrawn: Withdrawal = { at: nowMs, id: `${listenerKey}@${String(nowMs)}` };
  if (!writeLiveness(path, { ...rest, withdrawn })) return { kind: 'suspect' };
  return { kind: 'withdrawn', at: withdrawn.at, id: withdrawn.id, told: false };
}

/** Records that this loss was told, so the next reading does not tell it again. */
export function noteChannelLossTold(dropDir: string, listenerKey: string): void {
  const path = livenessPath(dropDir, listenerKey);
  const state = readLiveness(path);
  if (state.withdrawn === undefined) return;
  writeLiveness(path, { ...state, withdrawn: { ...state.withdrawn, told: true } });
}

/** Takes this listener's one restore probe: true once, false after. */
export function claimRestoreProbe(dropDir: string, listenerKey: string, nowMs: number, restoreGeneration?: string): boolean {
  const path = livenessPath(dropDir, listenerKey);
  const state = readLiveness(path);
  if (restoreGeneration === undefined ? state.probed !== undefined : state.probeGeneration === restoreGeneration) return false;
  return writeLiveness(path, { ...state, probed: nowMs, ...(restoreGeneration === undefined ? {} : { probeGeneration: restoreGeneration }) });
}

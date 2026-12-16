import { closeWakeDeliveryAfterRead } from './wake-delivery-close.ts';
import { verifiedWakeRead } from './wake-read.ts';
import { existsSync } from 'node:fs';
import { CHANNEL_PUSH_GRACE_MS, channelPushPath } from '../mcp/channel.ts';
import { liveChannelCopy } from '../queue/handover.ts';
import { writeRuntimeNotice } from './endpoint-notice.ts';
import { withHerdrReadBudget } from '../herdr.ts';
// Wake outcomes are delivery facts, not screen states. One retry means two distinct failed
// attempts (initial + retry), per the 2026-12-15 delivery-notice requirement. An idle seat
// must not wait for the idle/stuck timer before its lead and entity main hear of lost mail.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { readState, withLock } from '../state.ts';
import { seatMailDirIn } from '../queue/mail-tree.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import { readEntityOrchestrator } from '../bus/seats.ts';
import { teamIdOf } from '../registry/teams.ts';
import { plainLine } from '../launch/plain.ts';
import type { NoticeTarget } from '../watch/seat-notice.ts';
import { skipsAllTypedWakes } from './idle-by-design.ts';
import { readWakeHold, readWakeTry } from './wake-marker.ts';

/** Existing watch seat-notice allowance (commands/watch.ts): five channel-push grace windows
 * per route. There are exactly two destinations, the team lead and the entity main. */
export const WAKE_NOTICE_ROUTE_BUDGET_MS = 5 * CHANNEL_PUSH_GRACE_MS;

/** Maximum age of a message eligible to open or fire an undelivered-wake failure episode.
 *  Historical backlog drops (e.g. days-old unacknowledged mail) are outside a live episode. */
export const WAKE_DELIVERY_EPISODE_WINDOW_MS = 60 * 60_000;

type Episode = {
  incarnation: string; episode: string; message: string; since: number; failures: number; attempt: string;
  phase: 'failed' | 'delivered'; reason: string; failedTo: string[]; clearedTo: string[];
  sendIds?: string[];
};
export type WakeDeliveryNoticeInput = {
  home: string; root: string; session: string; seat: string; id: string; at: Date;
  delivered: boolean; reason: string; since?: string; attempt?: string;
  /** True when this failed wake already performed its own submit retry (e.g. text stayed in the
   *  composer through retry Enter), satisfying the initial + retry threshold in one episode. */
  retried?: boolean;
  /** True when wakes for this seat are actively held or failing, bypassing the 60-min stale-backlog cutoff. */
  activeHold?: boolean;
};
export type WakeDeliveryNoticeDeps = {
  /** Wake children keep their existing host-call ceiling; queue arrival owns recipient wakes. */
  durableOnly?: true;
  deliver?(target: NoticeTarget, text: string, id: string): Promise<boolean>;
  keepRemote?(text: string, id: string): boolean;
  log?(line: string): void;
};

/** No body or screen content is copied into the notice. This sidecar is local diagnostics. */
export async function noteWakeDelivery(input: WakeDeliveryNoticeInput, deps: WakeDeliveryNoticeDeps = {}): Promise<void> {
  // Diagnostic notices do not recursively generate delivery-failure notices of their own.
  if (input.id.startsWith('evt-wake-delivery-')) return;
  if (!input.delivered && verifiedWakeRead(input)) {
    closeWakeDeliveryAfterRead(input.root, input.session, input.seat, input.id);
    input = { ...input, delivered: true, reason: 'the signed read receipt is present' };
  }
  const dir = join(input.root, '.agents');
  const folder = seatMailDirIn(dir, input.session, input.seat);
  const heldNow = input.activeHold === true || readWakeHold(folder) !== null || readWakeTry(folder, input.id) !== null;
  if (!input.delivered) {
    // A message whose channel already pushed it is not an undelivered-wake failure.
    if (existsSync(channelPushPath(folder, input.id)) || liveChannelCopy(folder, input.id) !== null) return;
    // Messages older than the live episode window are stale backlog unless wakes for this seat are actively held.
    const sinceMs = Date.parse(input.since ?? '');
    if (!heldNow && Number.isFinite(sinceMs) && input.at.getTime() - sinceMs > WAKE_DELIVERY_EPISODE_WINDOW_MS) return;
  }
  const path = join(folder, '.wake-delivery-notice.json');
  const lock = join(folder, '.wake-delivery-notice-lock');
  const incarnation = (): string => {
    const seat = readState(dir).sessions[input.session]?.seats[input.seat];
    return `${seat?.id ?? ''}:${seat?.presence_binding ?? ''}:${seat?.pane_shell_start ?? ''}`;
  };
  const read = (): Episode | null => {
    const text = readStateFile(path, undefined, input.root);
    if (text === null) return null;
    const one = JSON.parse(text) as Episode;
    if (typeof one.incarnation !== 'string' || typeof one.episode !== 'string' || typeof one.message !== 'string' || !Number.isFinite(one.since)
      || !Number.isSafeInteger(one.failures) || one.failures < 0 || typeof one.attempt !== 'string'
      || !['failed', 'delivered'].includes(one.phase) || typeof one.reason !== 'string'
      || !Array.isArray(one.failedTo) || !one.failedTo.every(v => typeof v === 'string')
      || !Array.isArray(one.clearedTo) || !one.clearedTo.every(v => typeof v === 'string')
      || (one.sendIds !== undefined && (!Array.isArray(one.sendIds) || !one.sendIds.every(v => typeof v === 'string')))) {
      throw new Error('the wake delivery notice ledger is unreadable');
    }
    return one;
  };
  const save = (one: Episode): void => { writeStateFile(path, `${JSON.stringify(one)}\n`, { root: input.root }); };
  try {
    if (input.delivered && read() === null) return;
    const episode = withLock(lock, () => {
      let one = read();
      const before = JSON.stringify(one);
      const binding = incarnation();
      if (one !== null && one.incarnation !== binding) {
        // A proven delivery after restart clears the same seat's earlier outage. A
        // different stable seat id cannot clear it, nor can a mere replacement launch.
        const sameSeat = binding.split(':')[0] !== '' && one.incarnation.split(':')[0] === binding.split(':')[0];
        if (input.delivered && sameSeat) one.incarnation = binding;
        else one = null;
      }
      if (input.delivered) {
        if (one === null) return null;
        const matches = one.message === input.id
          || one.attempt === `send:${input.id}`
          || one.sendIds?.includes(input.id) === true;
        if (!matches) return null;
        one.phase = 'delivered';
      } else {
        const attempt = input.attempt ?? `${input.id}:${input.at.toISOString()}`;
        if (one === null || one.phase === 'delivered') {
          const since = Date.parse(input.since ?? '');
          one = { incarnation: binding, episode: createHash('sha256').update(`${binding}:${attempt}`).digest('hex').slice(0, 24),
            message: input.id, since: Number.isFinite(since) ? Math.min(since, input.at.getTime()) : input.at.getTime(),
            failures: 0, attempt: '', phase: 'failed', reason: '', failedTo: [], clearedTo: [] };
        }
        const addSendId = (id: string): void => {
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(id)) return;
          const list = one!.sendIds ?? [];
          if (!list.includes(id)) {
            list.push(id);
            if (list.length > 64) list.splice(0, list.length - 64);
            one!.sendIds = list;
          }
        };
        if (one.attempt.startsWith('send:')) addSendId(one.attempt.slice('send:'.length));
        if (attempt.startsWith('send:')) {
          addSendId(attempt.slice('send:'.length));
          addSendId(input.id);
        }
        if (attempt !== one.attempt) { one.failures += 1; one.attempt = attempt; }
        if (input.retried === true && one.failures < 2) one.failures = 2;
        one.reason = plainLine(input.reason).slice(0, 400);
      }
      if (JSON.stringify(one) !== before) save(one);
      return one;
    }, { waitMs: 0 });
    if (episode === null || (episode.phase === 'failed' && (episode.failures < 2 || (!heldNow && input.at.getTime() - episode.since > WAKE_DELIVERY_EPISODE_WINDOW_MS)))) return;
    // Do not publish a queued failure after delivery or after a replacement launch.
    const current = (): boolean => {
      if (episode.phase === 'failed' && verifiedWakeRead({ ...input, id: episode.message })) {
        closeWakeDeliveryAfterRead(input.root, input.session, input.seat, episode.message);
        return false;
      }
      const held = read();
      return incarnation() === episode.incarnation && held?.episode === episode.episode && held.phase === episode.phase;
    };
    const loaded = readTeamConfigForMail(input.root, { home: input.home });
    if (!loaded.ok || loaded.root !== input.root || loaded.team.session !== input.session
      || !loaded.team.seats.some(seat => seat.name === input.seat && seat.human !== true && !skipsAllTypedWakes(seat))) return;
    const lead = loaded.team.orchestrator || loaded.team.operator;
    const main = readEntityOrchestrator(input.home, teamIdOf(input.root));
    const targets: { role: string; target: NoticeTarget | null }[] = [
      { role: 'lead', target: lead ? { root: input.root, session: input.session, seat: lead } : null },
      { role: 'main', target: main },
    ];
    const age = Math.max(0, Math.floor((input.at.getTime() - episode.since) / 1000));
    const text = `${loaded.team.project}: ${input.seat}: message ${episode.phase === 'failed' ? 'not delivered' : 'delivered'} after ${age}s${episode.phase === 'failed' ? ` (${episode.reason})` : '; the undelivered-wake episode cleared'}`;
    const seen = new Set<string>();
    for (const { role, target } of targets) {
      if (!current()) return;
      const recipient = target === null ? role : `${target.root}:${target.session}:${target.seat}`;
      if (seen.has(recipient)) continue;
      seen.add(recipient);
      const done = episode.phase === 'failed' ? episode.failedTo : episode.clearedTo;
      if (done.includes(recipient) || (episode.phase === 'delivered' && !episode.failedTo.includes(recipient))) continue;
      const id = `evt-wake-delivery-${episode.episode}-${episode.phase}-${createHash('sha256').update(recipient).digest('hex').slice(0, 12)}`;
      let kept = false;
      try {
        if (target === null && role === 'main') {
          if (deps.keepRemote !== undefined) kept = deps.keepRemote(text, id);
          else {
            const { keepSeatNoticeRemote } = await import('../watch/status-events.ts');
            kept = keepSeatNoticeRemote({ home: input.home, root: input.root, project: loaded.team.project, seat: input.seat, id, text, at: input.at.toISOString() }) === 'queued';
          }
        } else if (target !== null) {
          if (deps.deliver !== undefined) kept = await deps.deliver(target, text, id);
          else if (deps.durableOnly === true) {
            kept = writeRuntimeNotice({ home: input.home, root: target.root, session: target.session,
              lead: target.seat, id, body: text, at: input.at.toISOString(), inReplyTo: episode.message }).ok;
          } else {
            const { sendDaemonDirect } = await import('../reminder/direct-send.ts');
            const { realHost } = await import('../commands/send.ts');
            const deadline = performance.now() + WAKE_NOTICE_ROUTE_BUDGET_MS;
            const timeLeft = () => deadline - performance.now();
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const result = await Promise.race([
                withHerdrReadBudget(timeLeft, () => sendDaemonDirect(
                  { reminder: 'seat-notice', due: input.at.toISOString(), recipients: [target], notice: 'seat-status' },
                  { root: target.root, seat: target.seat, body: text, id },
                  { ...realHost, home: input.home, noticeTimeLeft: timeLeft },
                  { stdout: line => deps.log?.(plainLine(line)), stderr: line => deps.log?.(plainLine(line)) })),
                new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), WAKE_NOTICE_ROUTE_BUDGET_MS); }),
              ]);
              kept = result !== null && (result.ok || result.staged);
              if (result !== null && !kept) {
                // An ordinary sender is not the daemon. Keep the existing signed runtime
                // report instead of borrowing daemon authority; its queue drives arrival wake.
                kept = writeRuntimeNotice({ home: input.home, root: target.root, session: target.session,
                  lead: target.seat, id, body: text, at: input.at.toISOString(), inReplyTo: episode.message }).ok;
              }
            } finally { clearTimeout(timer); }
          }
        }
      } catch (error) { deps.log?.(`wake delivery notice to ${role}: ${String(error)}`); }
      if (kept) withLock(lock, () => {
        const held = read();
        if (held?.episode !== episode.episode || held.phase !== episode.phase) return;
        const sent = held.phase === 'failed' ? held.failedTo : held.clearedTo;
        if (!sent.includes(recipient)) sent.push(recipient);
        save(held);
      }, { waitMs: 0 });
    }
  } catch (error) { deps.log?.(`wake delivery notice: ${String(error)}`); }
}

/** The first message of this local episode, only to check its existing signed receipt. */
export function wakeDeliveryMessage(root: string, session: string, seat: string): string | null {
  try {
    const path = join(seatMailDirIn(join(root, '.agents'), session, seat), '.wake-delivery-notice.json');
    const value = JSON.parse(readStateFile(path, undefined, root) ?? 'null') as Episode | null;
    return value !== null && typeof value.message === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.exec(value.message)?.[0] === value.message ? value.message : null;
  } catch { return null; }
}

/** Drop ids whose explicit send-time typed wake was attempted and not delivered in the current
 *  failed episode (`attempt: "send:<id>"` or preserved `sendIds`). Used by watch/unread so
 *  on-demand idle-by-design seats (reviewer/tester) retry owed wakes without waking on
 *  unsolicited mail, and so `.reported` does not block retrying an owed wake. */
export function owedSendWakeIds(root: string, session: string, seat: string): ReadonlySet<string> {
  const ids = new Set<string>();
  const valid = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(v);
  try {
    const path = join(seatMailDirIn(join(root, '.agents'), session, seat), '.wake-delivery-notice.json');
    const value = JSON.parse(readStateFile(path, undefined, root) ?? 'null') as Episode | null;
    if (value === null || value.phase !== 'failed') return ids;
    if (typeof value.attempt === 'string' && value.attempt.startsWith('send:')) {
      const attemptId = value.attempt.slice('send:'.length);
      if (valid(attemptId)) ids.add(attemptId);
      if (valid(value.message)) ids.add(value.message);
    }
    if (Array.isArray(value.sendIds)) {
      for (const id of value.sendIds) if (valid(id)) ids.add(id);
    }
  } catch {
    // Unreadable or missing notice owes nothing.
  }
  return ids;
}

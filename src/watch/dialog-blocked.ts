// A durable episode beside the existing re-notify checks. No timers, pane reads or keystrokes:
// each fresh watch observation advances it, using the same episode and five-minute cadence.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { appendEvent, parseEventPayload, type EventAppendInput } from '../bus/log.ts';
import type { BusPublishOutcome } from '../bus/server.ts';
import { ensureStateDirectory, readStateFile, writeStateFile } from '../file-write.ts';
import type { TeamFile } from '../file/types.ts';
import { plainLine } from '../launch/plain.ts';
import { permissionPolicyDetails, type PermissionPrompt } from '../permissions/permission-dialog.ts';
import { withLock } from '../state.ts';
import type { SeatObservation } from './check.ts';
import { DIALOG_RENOTIFY_MS, dialogEpisodeId } from './checks/prompt-escalation.ts';

const DIALOGS = new Set(['permission', 'trust', 'login', 'question', 'plan approval', 'confirmation', 'vendor notice', 'rate limit', 'exit question']);
const CLEARED = new Set(['idle', 'home', 'working', 'unsent']);
type Episode = { v: 1; fingerprint: string; episode: string; since: string; attempt: number; last: number; pending?: EventAppendInput };
export type DialogBlockedInput = {
  home: string; root: string; team: TeamFile; session: string; observations: readonly SeatObservation[]; now: Date;
  publish?: (root: string, event: EventAppendInput) => Promise<BusPublishOutcome>;
  log?: (line: string) => void;
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const summary = (value: string) => plainLine(value).replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 2048).trim() || 'Unreadable dialog';

/** A successful bus publish appends and fans out first. If the bus is absent, the signed log
 * keeps the post for the hub's existing startup/reconcile replay. An explicit admission refusal
 * is never bypassed by a local append. Failed writes leave the same pending attempt to retry. */
export async function runDialogBlockedEvents(input: DialogBlockedInput): Promise<void> {
  const { root, home, team, session } = input;
  if (!team.entity || !Number.isFinite(input.now.getTime())) return;
  const dir = join(root, '.agents', 'dialog-blocked');
  const locked = <T>(fn: () => T): T => { ensureStateDirectory(dir, root); return withLock(dir, fn, { waitMs: 0 }); };
  for (const observed of input.observations) {
    const seat = team.seats.find(item => item.name === observed.name);
    if (!seat || seat.human === true) continue;
    const path = join(dir, `${hash(JSON.stringify([session, seat.name]))}.json`);
    const load = (): Episode | null => {
      const text = readStateFile(path, 32768, root);
      if (text === null) return null;
      const value = JSON.parse(text) as Episode;
      if (value.v === 1 && Object.keys(value).length === 1) return null;
      if (value.v !== 1 || !/^[a-f0-9]{64}$/.test(value.fingerprint) || !/^dialog-[A-Za-z0-9._-]+$/.test(value.episode)
        || !Number.isFinite(Date.parse(value.since)) || !Number.isSafeInteger(value.attempt) || value.attempt < 0
        || !Number.isFinite(value.last)) throw new Error('invalid dialog episode');
      if (value.pending) {
        const p = parseEventPayload({ ...value.pending, v: 1, seq: 1 });
        if (!p || p.kind !== 'seat.dialog-blocked' || p.entity !== team.entity || p.project !== team.project
          || p.session !== session || p.seat !== seat.name || p.record_id !== value.episode
          || p.blocked_since !== value.since || p.attempt !== value.attempt + 1) throw new Error('invalid pending dialog event');
      }
      return value;
    };
    const save = (value: Episode | { v: 1 }) => writeStateFile(path, JSON.stringify(value) + '\n', { root });
    try {
      if (seat.stopped === true || observed.stopped || observed.identity === 'gone' || CLEARED.has(observed.screen.kind)) {
        locked(() => { if (load()) save({ v: 1 }); });
        continue;
      }
      // Neither absence, a failed read, nor a replaced/unidentified process proves a clear or
      // supplies a new dialog. Re-notification resumes on its next fresh blocking observation.
      if (!observed.running || !observed.agent?.pane || observed.identity === 'replaced' || !DIALOGS.has(observed.screen.kind)) continue;
      const prompt: PermissionPrompt = observed.dialogPrompt ?? {
        kind: observed.screen.kind === 'login' ? 'login' : observed.screen.kind === 'trust' ? 'trust' : 'permission',
        question: observed.dialogText ?? `${observed.screen.kind} dialog`,
        fingerprint: hash(`${observed.screen.kind}\0${observed.dialogText ?? ''}`), options: [], target: null, complete: false,
      };
      const detail = permissionPolicyDetails({ home, root, team, cwd: observed.agent.cwd ?? null, prompt, now: input.now });
      const dialogClass = detail.ownerReserved ? 'owner-reserved'
        : prompt.kind === 'trust' ? 'folder-trust' : observed.screen.kind === 'permission' ? 'permission' : 'other';
      const fields = { entity: team.entity, project: team.project, seat: seat.name, role: seat.role || 'unknown',
        dialog_class: dialogClass, scope_match: detail.scope_match, target_path: detail.target_path,
        // Account/credential input is never echoed into an event. The class tells the hub who
        // must act; a bounded question excerpt is sufficient for ordinary dialogs.
        question_summary: detail.ownerReserved ? 'Owner-reserved dialog' : summary(prompt.question) };
      const fingerprint = hash(JSON.stringify([observed.agent.pane, observed.cli, observed.screen.kind, prompt.fingerprint, fields]));
      const pending = locked(() => {
        let episode = load();
        if (!episode || episode.fingerprint !== fingerprint) {
          episode = { v: 1, fingerprint, episode: dialogEpisodeId(seat.name, fingerprint, input.now.getTime()),
            since: input.now.toISOString(), attempt: 0, last: 0 };
        }
        if (!episode.pending && episode.attempt > 0 && input.now.getTime() - episode.last < DIALOG_RENOTIFY_MS) return null;
        episode.pending ??= { kind: 'seat.dialog-blocked', ts: input.now.toISOString(), session, record_id: episode.episode,
          ...fields, blocked_since: episode.since, attempt: episode.attempt + 1 };
        if (!parseEventPayload({ ...episode.pending, v: 1, seq: 1 })) throw new Error('dialog event fields refused');
        save(episode); // Persist identity and attempt before publishing: crash retries the same event.
        return episode.pending;
      });
      if (!pending) continue;
      let outcome: BusPublishOutcome = { kind: 'unavailable' };
      if (input.publish) {
        try { outcome = await input.publish(root, pending); } catch { outcome = { kind: 'unavailable' }; }
      }
      if (outcome.kind === 'refused' || outcome.kind === 'wrong') {
        input.log?.('dialog event: bus refused the pending attempt'); continue;
      }
      const durable = outcome.kind === 'published' || appendEvent(team.project, root, home, pending, { lockWaitMs: 0 }).ok;
      if (!durable) { input.log?.('dialog event: pending attempt retained for retry'); continue; }
      locked(() => {
        const episode = load();
        if (!episode || episode.fingerprint !== fingerprint || episode.pending?.attempt !== pending.attempt) return;
        episode.attempt = pending.attempt!; episode.last = Date.parse(pending.ts); delete episode.pending; save(episode);
      });
    } catch { input.log?.('dialog event: episode could not be recorded; will retry on a fresh observation'); }
  }
}

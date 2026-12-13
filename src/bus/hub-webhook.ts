// Durable, explicitly allowlisted governance-event delivery. The signed bus log is the replay
// source; an observed pending event also keeps its own copy until its delivery is settled.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ensureStateDirectory, readStateFile, writeStateFile } from '../file-write.ts';
import type { SeatWebhook, TeamFile } from '../file/types.ts';
import { webhookRouteOf } from '../send/webhook.ts';
import { withLock } from '../state.ts';
import { messageKeyState, verifyDomain, type Json } from '../store/keys.ts';
import { processStartOf } from '../watch/process-adapter.ts';
import { isEventKind } from './kinds.ts';
import { EVENT_DOMAIN, readEventsFromCursorSliced, type SignedEventRecord } from './log.ts';
import type { WebhookPolicy, webhookRequest } from './webhook.ts';
import { hostedCommit } from '../host/request-scope.ts';

export const HUB_EVENT_KINDS = ['cycle.milestone-opened', 'cycle.milestone-closed', 'seat.dialog-blocked'] as const;
export type HubEventKind = (typeof HUB_EVENT_KINDS)[number];
export function isHubEventKind(kind: unknown): kind is HubEventKind {
  return kind === 'cycle.milestone-opened' || kind === 'cycle.milestone-closed'
    || (kind === 'seat.dialog-blocked' && isEventKind(kind));
}
const COMMON = ['v', 'seq', 'ts', 'kind', 'session', 'record_id', 'entity', 'project'];
const CYCLE = ['team_id', 'integration_branch', 'integration_head', 'previous', 'cycle', 'until'];
const DIALOG = ['seat', 'role', 'dialog_class', 'scope_match', 'target_path', 'question_summary', 'blocked_since', 'attempt'];

/** Refuse extra fields rather than altering a payload whose existing signature covers them. */
export function hubPayloadAllowed(payload: Record<string, unknown>): boolean {
  if (!isHubEventKind(payload.kind) || payload.v !== 1 || !Number.isSafeInteger(payload.seq) || (payload.seq as number) < 1
    || typeof payload.ts !== 'string' || !Number.isFinite(Date.parse(payload.ts))
    || typeof payload.session !== 'string' || payload.session === ''
    || typeof payload.record_id !== 'string' || !/^[A-Za-z0-9:._-]{1,200}$/.test(payload.record_id)) return false;
  const dialog = payload.kind === 'seat.dialog-blocked';
  const fields = new Set([...COMMON, ...(dialog ? DIALOG : [...CYCLE, payload.kind === 'cycle.milestone-opened' ? 'opened_by' : 'closed_by'])]);
  if (Object.keys(payload).some(key => !fields.has(key))) return false;
  if (Buffer.byteLength(JSON.stringify(payload)) > 16_384) return false;
  for (const field of ['entity', 'integration_branch', 'integration_head']) {
    if (payload[field] !== undefined && (typeof payload[field] !== 'string' || payload[field] === '')) return false;
  }
  if (dialog) {
    return typeof payload.seat === 'string' && payload.seat !== '' && typeof payload.role === 'string'
      && ['permission', 'folder-trust', 'owner-reserved', 'other'].includes(String(payload.dialog_class))
      && ['project', 'vault', 'outside', 'unknown'].includes(String(payload.scope_match))
      && (payload.target_path === null || typeof payload.target_path === 'string')
      && typeof payload.question_summary === 'string' && payload.question_summary.length <= 2048
      && typeof payload.blocked_since === 'string' && Number.isFinite(Date.parse(payload.blocked_since))
      && Number.isSafeInteger(payload.attempt) && (payload.attempt as number) > 0;
  }
  const opened = payload.kind === 'cycle.milestone-opened';
  return payload.previous === (opened ? 'build' : 'milestone') && payload.cycle === (opened ? 'milestone' : 'build')
    && typeof payload[opened ? 'opened_by' : 'closed_by'] === 'string'
    && typeof payload.project === 'string' && typeof payload.team_id === 'string'
    && (payload.until === null || (typeof payload.until === 'string' && Number.isFinite(Date.parse(payload.until))));
}

export function hubEventClaimKey(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([payload.kind, payload.session, payload.record_id,
    payload.kind === 'seat.dialog-blocked' ? payload.attempt : null])).digest('hex');
}
type DeliveryState = {
  v: 1; state: 'queued' | 'claimed' | 'sent' | 'posted'; record: SignedEventRecord;
  token?: string; pid?: number; birth?: number | null; reason?: string;
};
export type HubPoster = {
  accept(record: SignedEventRecord): Promise<void>;
  replay(): Promise<void>;
  reload(team: TeamFile): void;
  flush(): Promise<void>;
  close(): void;
};
export type HubPosterOptions = {
  root: string; home: string; team: TeamFile;
  request: typeof webhookRequest;
  unsentReason: (error: unknown) => string | null;
  policy: WebhookPolicy;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  report?: (text: string) => void;
};

export function makeHubEventPoster(input: HubPosterOptions): HubPoster {
  let team = input.team; let cursor = 0; let closed = false;
  let work = Promise.resolve(); let replaying: Promise<void> | null = null;
  const warned = new Set<string>(); const dir = join(input.root, '.agents', 'hub-webhooks');
  const birth = processStartOf(process.pid);
  const warn = (key: string, text: string) => {
    if (warned.has(key)) return; warned.add(key);
    try { input.report?.(`event hub: ${text}\n`); } catch { /* a diagnostic is not delivery */ }
  };
  const pathOf = (record: SignedEventRecord) => join(dir, `${hubEventClaimKey(record.payload as unknown as Record<string, unknown>)}.json`);
  const read = (path: string): DeliveryState | null => {
    try {
      ensureStateDirectory(dir, input.root);
      const st = lstatSync(path);
      if ((st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) throw new Error('unsafe state');
      const text = readStateFile(path, 32768, input.root);
      if (text === null) return null;
      const value = JSON.parse(text) as DeliveryState;
      if (value.v !== 1 || !['queued', 'claimed', 'sent', 'posted'].includes(value.state) || !value.record) throw new Error('invalid state');
      if (pathOf(value.record) !== path) throw new Error('wrong event');
      return value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  };
  const save = (path: string, state: DeliveryState) => writeStateFile(path, JSON.stringify(state) + '\n', { root: input.root });
  const locked = <T>(fn: () => T): T => { ensureStateDirectory(dir, input.root); return withLock(dir, fn, { waitMs: 0 }); };
  const ownerAlive = (state: DeliveryState): boolean => {
    if (!Number.isSafeInteger(state.pid) || state.pid! <= 0) return true;
    try { process.kill(state.pid!, 0); } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
    if (state.birth == null) return true;
    const current = processStartOf(state.pid!);
    return current === null || current === state.birth;
  };
  const verified = (record: SignedEventRecord): boolean => {
    try {
      if (Object.keys(record).some(key => key !== 'payload' && key !== 'signature')) return false;
      if (!hubPayloadAllowed(record.payload as unknown as Record<string, unknown>)
        || record.payload.session !== team.session || record.payload.project !== team.project) return false;
      const key = messageKeyState(input.home);
      return key.kind === 'key' && verifyDomain(EVENT_DOMAIN, record.payload as unknown as Json, record.signature, key.key);
    } catch { return false; }
  };
  const persist = (record: SignedEventRecord): boolean => {
    if (!verified(record)) { warn('invalid', 'an event outside the signed spec payload was refused'); return true; }
    try {
      return locked(() => {
        const path = pathOf(record); const held = read(path);
        if (held !== null && held.record.signature !== record.signature) {
          warn('collision', 'conflicting records share a hub event id; nothing was posted'); return true;
        }
        if (held === null) save(path, { v: 1, state: 'queued', record });
        return true;
      });
    } catch { warn('state', 'delivery state could not be written; the signed event remains on the bus'); return false; }
  };
  const send = async (record: SignedEventRecord): Promise<void> => {
    if (closed || !verified(record)) return;
    const seat = team.seats.find(seat => seat.name === team.orchestrator);
    if (!seat?.webhook) { warn('no-endpoint', 'the orchestrator seat has no webhook configured; nothing posted'); return; }
    const webhook: SeatWebhook = { ...seat.webhook, body: 'event' };
    const route = webhookRouteOf(webhook, seat.cli);
    if (route === null || !route.ok) { warn('route', 'the existing orchestrator webhook cannot be read; the event remains pending'); return; }
    const path = pathOf(record); const token = randomUUID();
    let claimed = false;
    try {
      claimed = locked(() => {
        const held = read(path);
        if (held === null || held.record.signature !== record.signature || held.state === 'posted') return false;
        if (held.state === 'sent') { warn(`sent:${path}`, 'a previous post has an unknown outcome; it is retained and will not be posted twice'); return false; }
        if (held.state === 'claimed' && ownerAlive(held)) return false;
        save(path, { ...held, state: 'claimed', token, pid: process.pid, birth }); return true;
      });
    } catch { warn('claim', 'the delivery claim is busy or unsafe; the event remains pending'); }
    if (!claimed) return;
    const change = (state: DeliveryState['state'], reason?: string): boolean => {
      try { return locked(() => {
        const held = read(path);
        if (held?.token !== token) return false;
        save(path, { ...held, state, ...(reason === undefined ? {} : { reason }) }); return true;
      }); } catch { warn('claim-write', 'delivery state could not be saved; no further post will start'); return false; }
    };
    let request: ReturnType<typeof webhookRequest>;
    try {
      request = input.request(record, route.url, route.secret, { body: 'event', ...(route.header === undefined ? {} : { header: route.header }) });
      request.init.headers = new Headers(request.init.headers);
    } catch { change('queued'); warn('request', 'the request was refused before sending; the event remains pending'); return; }
    const timeoutMs = webhook.timeoutMs ?? input.policy.timeoutMs;
    const attempts = Math.max(1, input.policy.attempts);
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (closed) { change('queued'); return; }
      if (!change('sent')) return;
      try {
        hostedCommit('fetch');
        const response = await (input.fetch ?? fetch)(request.url, { ...request.init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (response.status >= 200 && response.status < 300) change('posted');
        else { change('sent', `HTTP ${response.status}`); warn(`http:${path}`, `the hub returned HTTP ${response.status}; the outcome is retained without another POST`); }
        return;
      } catch (error) {
        const unsent = input.unsentReason(error);
        if (unsent === null) { change('sent', 'response unknown'); warn(`sent:${path}`, 'a post may have reached the hub; its unknown outcome is retained without another POST'); return; }
        if (!change('claimed', 'request never sent')) return;
        if (attempt + 1 < attempts) {
          const delay = input.policy.backoffMs[attempt] ?? input.policy.backoffMs.at(-1) ?? 0;
          await (input.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(delay);
        }
      }
    }
    change('queued', 'request never sent');
  };
  const enqueue = (record: SignedEventRecord): void => {
    work = work.then(() => send(record)).catch(() => warn('delivery', 'delivery failed; its durable state is retained'));
  };
  const replay = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (replaying) return replaying;
    const run = (async () => {
      const pending: SignedEventRecord[] = [];
      try {
        ensureStateDirectory(dir, input.root);
        for (const name of readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
          try {
            const state = read(join(dir, name));
            if (state && state.state !== 'posted' && verified(state.record)) pending.push(state.record);
          } catch { warn('replay-state', 'an unsafe pending delivery was refused; other events can still recover'); }
        }
      } catch { warn('replay-state', 'pending delivery state could not be read'); }
      try {
        for (let pass = 0; pass < 2; pass++) {
          const read = await readEventsFromCursorSliced(team.project, input.root, input.home, cursor);
          if (!read.ok) { warn('replay-log', 'the signed event log could not be read'); return; }
          if (read.kind === 'gap') { cursor = read.oldest_seq - 1; warn('gap', 'the bus retained a history gap; durable pending events are being recovered'); continue; }
          for (const record of read.events) {
            if (closed) return;
            if (isHubEventKind(record.payload.kind)) {
              if (!persist(record)) return;
              pending.push(record);
            }
            cursor = record.payload.seq;
          }
          return;
        }
      } finally {
        // Gather both sources before posting, including a newer queued event whose earlier
        // transition is still present only in the bus log.
        const seen = new Set<string>();
        for (const record of pending.sort((a, b) => a.payload.seq - b.payload.seq)) {
          const key = hubEventClaimKey(record.payload as unknown as Record<string, unknown>);
          if (!seen.has(key)) { seen.add(key); enqueue(record); }
        }
      }
    })().catch(() => warn('replay', 'pending event recovery failed; it will be retried by the next bus pass'));
    replaying = run;
    void run.finally(() => { if (replaying === run) replaying = null; });
    return run;
  };
  // Recover the existing log first, so a live close cannot overtake a retained opening.
  const initialized = Promise.resolve().then(replay);
  return {
    async accept(record) {
      await initialized;
      // Snapshot before validation: callers cannot mutate a queued payload or supply a toJSON
      // method that would put unvalidated fields on the wire.
      let copy: SignedEventRecord;
      try {
        const raw = JSON.stringify(record);
        if (Buffer.byteLength(raw) > 32768) throw new Error('oversize event');
        copy = JSON.parse(raw) as SignedEventRecord;
      } catch { warn('invalid', 'an invalid event was refused'); return; }
      if (!closed && isHubEventKind(copy.payload?.kind) && persist(copy)) enqueue(copy);
    },
    replay,
    reload(next) { team = next; warned.clear(); },
    async flush() { await initialized; if (replaying) await replaying; for (;;) { const current = work; await current; if (current === work) return; } },
    close() { closed = true; },
  };
}

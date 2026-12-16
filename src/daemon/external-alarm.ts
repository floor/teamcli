import { hostedCommit } from '../host/request-scope.ts';
// An event-driven, loopback-only data ingress. No listener without a fresh owner grant,
// no source private key, credential store, shell command or new endpoint configuration.
import { watch, type FSWatcher } from 'node:fs';
import { acceptExternalAlarm, externalAlarmDelivery, finishExternalAlarm, pendingExternalAlarms, type ExternalAlarmJob } from '../alarms/external.ts';
import { queueAlarm } from '../alarms/outbox.ts';
import { activeExternalAlarmGrants, externalAlarmTarget, readExternalAlarmGrant } from '../client/external-alarm-grant.ts';
import { claimExternalAlarmNonce, externalAlarmFolder, verifyExternalAlarm } from '../client/external-alarm.ts';
import { withClientGrantLock } from '../client/records.ts';
import { realHost } from '../commands/send.ts';
import { sendDaemonDirect } from '../reminder/direct-send.ts';
import type { HostedRoute } from './routes.ts';
import type { ExternalAlarmStatus } from './state.ts';
import { httpRuntime, type BunHttpServer } from '../runtime/bun-http.ts';

export type ExternalAlarmIntake = { status(): ExternalAlarmStatus; kick(): void; close(): Promise<void> };
type Options = { home: string; now(): Date; routes(): readonly HostedRoute[]; log(line: string): void; changed(): void };
const MAX_BODY = 16 * 1024;
/** Stable across daemon restarts, so a source needs no access to the private state folder. */
export const EXTERNAL_ALARM_PORT = 43171;
const reply = (status: number, why: string, id?: string): Response => Response.json({ status, message: why, ...(id === undefined ? {} : { id }) },
  { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

/** Deadline applies to the whole body, not separately to each chunk a slow writer sends. */
async function bodyOf(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY) throw new Error('413');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('400');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error('408')); void reader.cancel().catch(() => {}); }, 5_000); });
  try {
    const chunks: Uint8Array[] = []; let size = 0;
    for (;;) {
      const read = await Promise.race([reader.read(), deadline]);
      if (read.done) break;
      size += read.value.byteLength;
      if (size > MAX_BODY) throw new Error('413');
      chunks.push(read.value);
    }
    const bytes = Buffer.concat(chunks, size);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { clearTimeout(timer); void reader.cancel().catch(() => {}); }
}

export function createExternalAlarmIntake(options: Options): ExternalAlarmIntake {
  const { home, now, log } = options;
  let closed = false, listener: BunHttpServer | null = null, watcher: FSWatcher | null = null;
  let state: ExternalAlarmStatus = { state: 'disabled', port: null, why: 'no active external-alarm grant' };
  let expiry: ReturnType<typeof setTimeout> | null = null, retry: ReturnType<typeof setTimeout> | null = null;
  let refreshQueued = false, delivering = false, deliveryAgain = false, retryMs = 1_000;
  let drain: Promise<void> | null = null;
  const held = new Set<string>();
  const publish = (next: ExternalAlarmStatus): void => {
    if (JSON.stringify(state) === JSON.stringify(next)) return;
    state = next;
    log(next.state === 'listening' ? `external-alarm intake listening on 127.0.0.1:${next.port}` : `external-alarm intake ${next.state}: ${next.why}`);
    options.changed();
  };
  const stopListener = (): void => { if (listener !== null) { void Promise.resolve(listener.stop(true)).catch(() => {}); listener = null; } };
  const hosted = (target: { root: string; session: string; seat: string; team: string }): boolean => options.routes().some(route =>
    route.root === target.root && route.session === target.session && route.team === target.team && route.seats.includes(target.seat));

  const deliver = async (source: string, job: ExternalAlarmJob): Promise<boolean> => {
    if (closed) return false;
    const bound = withClientGrantLock(home, () => {
      if (Date.parse(job.received_at) > now().getTime()) return null; // hold across a clock rollback
      const delivery = externalAlarmDelivery(home, source, job, now());
      if (delivery === null) {
        const envelope = job.envelope as { payload?: { grant_id?: unknown }; grant_id?: unknown } | null;
        const id = envelope?.payload?.grant_id ?? envelope?.grant_id;
        const grant = typeof id === 'string' ? readExternalAlarmGrant(home, id, now()) : null;
        // A temporarily unreadable grant must not erase a durable accepted job. Definitive
        // expiry/revocation or an invalid proof under an active grant can be retired.
        if (grant?.ok || grant !== null && !grant.ok && ['external alarm grant expired', 'external alarm grant revoked'].includes(grant.why)) {
          finishExternalAlarm(home, source, job, now(), 'refused'); return { refused: true as const };
        }
        return null;
      }
      return { delivery, target: externalAlarmTarget(home, delivery.grant.entity, delivery.request.target) };
    });
    if (bound === null) return false;
    if ('refused' in bound) { log(`external-alarm ${job.id}: pending delivery refused by current grant or proof`); held.delete(job.id); return true; }
    const { delivery, target } = bound;
    if (target === null) return false; // roster unavailable is queued, never broadened
    if (target.kind === 'remote-main') {
      // This hop is pulled (0–20 s, longer on transport failure). It is the next hop to
      // make push-based under the owner's no-polling direction; no new poller is added here.
      return withClientGrantLock(home, () => {
        if (closed) return false;
        const fresh = externalAlarmDelivery(home, source, job, now());
        const address = fresh === null ? null : externalAlarmTarget(home, fresh.grant.entity, fresh.request.target);
        if (!fresh || fresh.body !== delivery.body || address?.kind !== 'remote-main') return false;
        const sent = queueAlarm(home, { id: job.id, entity: address.entity, project: address.team, seat: address.seat, text: fresh.body, at: job.received_at,
          external_alarm: { target: fresh.request.target } });
        if (sent === 'failed') return false;
        finishExternalAlarm(home, source, job, now(), 'staged');
        return true;
      });
    }
    if (!hosted(target)) return false;
    const authorize = (): { ok: true } | { ok: false; why: string } => withClientGrantLock(home, () => {
      if (closed) return { ok: false, why: 'external alarm intake is closing' };
      const fresh = externalAlarmDelivery(home, source, job, now());
      const address = fresh === null ? null : externalAlarmTarget(home, fresh.grant.entity, fresh.request.target);
      return fresh !== null && fresh.body === delivery.body && address?.kind === 'local'
        && address.root === target.root && address.session === target.session && address.seat === target.seat && hosted(address)
        ? { ok: true } : { ok: false, why: 'external alarm grant, recipient or content changed; nothing was sent' };
    });
    const sent = await sendDaemonDirect({ reminder: 'external-alarm', due: job.received_at,
      recipients: [{ root: target.root, session: target.session, seat: target.seat }], notice: 'external-alarm',
      externalAlarm: { target: delivery.request.target, entity: delivery.grant.entity, authorize } },
    { root: target.root, seat: target.seat, body: delivery.body, id: job.id }, { ...realHost, home },
    { stdout: text => log(text.trim()), stderr: text => log(text.trim()) });
    if (!sent.staged) return false;
    withClientGrantLock(home, () => finishExternalAlarm(home, source, job, now(), 'staged'));
    return true;
  };

  const kick = (): void => {
    if (closed) return;
    if (delivering) { deliveryAgain = true; return; }
    if (retry !== null) { clearTimeout(retry); retry = null; }
    delivering = true;
    drain = (async () => {
      let pending = false;
      do {
        deliveryAgain = false;
        const jobs = withClientGrantLock(home, () => pendingExternalAlarms(home));
        for (const { source, job } of jobs) {
          if (closed) break;
          try { if (!await deliver(source, job)) { pending = true;
            if (!held.has(job.id)) { held.add(job.id); log(`external-alarm ${job.id}: delivery remains queued`); }
          } else held.delete(job.id); }
          catch { pending = true; if (!held.has(job.id)) { held.add(job.id); log(`external-alarm ${job.id}: delivery remains queued`); } }
        }
      } while (deliveryAgain && !closed);
      if (pending && !closed) {
        // A retry exists only while a durable job awaits transport; idle intake never polls.
        retry = setTimeout(kick, retryMs); retry.unref?.(); retryMs = Math.min(30_000, retryMs * 2);
      } else retryMs = 1_000;
    })().catch(() => { log('external-alarm queue cannot be read; pending records retained');
      if (!closed) { retry = setTimeout(kick, 30_000); retry.unref?.(); }
    }).finally(() => { delivering = false; drain = null; });
  };

  const refresh = (): void => {
    refreshQueued = false;
    if (closed) return;
    if (watcher === null) { stopListener(); publish({ state: 'failed', port: null, why: 'external alarm grant watcher unavailable' }); return; }
    if (expiry !== null) { clearTimeout(expiry); expiry = null; }
    const grants = withClientGrantLock(home, () => activeExternalAlarmGrants(home, now()));
    if (!grants.length) {
      stopListener(); publish({ state: 'disabled', port: null, why: 'no active external-alarm grant' });
      return;
    }
    const until = Math.min(...grants.map(grant => Date.parse(grant.expires))) - now().getTime();
    expiry = setTimeout(scheduleRefresh, Math.min(2_147_483_647, Math.max(1, until))); expiry.unref?.();
    if (listener === null) {
      const Bun = httpRuntime();
      hostedCommit('Bun.serve');
      listener = Bun.serve({ hostname: '127.0.0.1', port: EXTERNAL_ALARM_PORT, maxRequestBodySize: MAX_BODY, idleTimeout: 5,
        async fetch(request, server) {
          if (closed || server.requestIP(request)?.address !== '127.0.0.1' || request.headers.has('origin')) return reply(403, 'loopback external alarm requests only');
          if (new URL(request.url).pathname !== '/v1/external-alarm') return reply(404, 'unknown external alarm endpoint');
          if (request.method !== 'POST') return reply(405, 'external alarms require POST');
          if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return reply(415, 'external alarms require application/json');
          let envelope: unknown;
          try { envelope = await bodyOf(request); } catch (error) {
            const code = error instanceof Error && ['408','413'].includes(error.message) ? Number(error.message) : 400;
            return reply(code, code === 408 ? 'alarm body read timed out' : code === 413 ? 'alarm body exceeds 16 KiB' : 'invalid alarm JSON');
          }
          try {
            const accepted = withClientGrantLock(home, () => {
              if (closed) return { status: 503, why: 'external alarm intake is closing' };
              const verified = verifyExternalAlarm(home, envelope, now());
              if (!verified.ok) return verified;
              if (externalAlarmTarget(home, verified.grant.entity, verified.request.target) === null) return { status: 403, why: 'external alarm recipient is not an exact non-human target in this entity' };
              const nonce = claimExternalAlarmNonce(home, verified.request, now());
              if (!nonce.ok) return nonce;
              return acceptExternalAlarm(home, verified, envelope, now(), log);
            });
            if ([200, 202, 429].includes(accepted.status)) kick(); // outside the lock; refused ingress never wakes a recipient
            return reply(accepted.status, accepted.why, 'id' in accepted ? accepted.id as string : undefined);
          } catch { return reply(503, 'external alarm admission is unavailable'); }
        },
        error: () => reply(503, 'external alarm request could not be completed'),
      });
      publish({ state: 'listening', port: listener.port ?? null, why: null });
    }
    kick();
  };
  function scheduleRefresh(): void {
    if (closed || refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => { try { refresh(); } catch { stopListener(); publish({ state: 'failed', port: null, why: `external alarm grants unreadable or 127.0.0.1:${EXTERNAL_ALARM_PORT} unavailable` }); } });
  }
  try {
    const folder = externalAlarmFolder(home, 'grants');
    // The shared grant lock and publication temps live here too. Watching those would
    // recursively trigger a refresh every time a refresh takes the lock itself.
    watcher = watch(folder, (_event, name) => {
      if (name === null) { stopListener(); if (expiry !== null) clearTimeout(expiry);
        publish({ state: 'failed', port: null, why: 'external alarm grant watch lost its file identity' }); watcher?.close(); watcher = null; return; }
      const file = String(name);
      if (/^cg_[0-9a-f]{24}\.json$/.test(file) || file.startsWith('revoke-cg_')) scheduleRefresh();
    });
    watcher.on('error', () => { stopListener(); if (expiry !== null) clearTimeout(expiry);
      publish({ state: 'failed', port: null, why: 'external alarm grant watcher unavailable' }); watcher?.close(); watcher = null; });
    log('external-alarm intake disabled until an active grant is verified');
    scheduleRefresh();
  } catch { publish({ state: 'failed', port: null, why: 'external alarm grant watcher unavailable' }); }
  return { status: () => ({ ...state }), kick,
    async close() {
      closed = true; stopListener(); watcher?.close();
      if (expiry !== null) clearTimeout(expiry);
      if (retry !== null) clearTimeout(retry);
      state = { state: 'disabled', port: null, why: 'daemon is closing' };
      if (drain !== null) await drain;
    },
  };
}

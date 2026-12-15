// Durable data-only intake. Call acceptance under the client-grant/revocation lock.
// The dedupe marker is also the pending job: a crash never turns an accepted alarm into
// a missing delivery. Transport retries keep the same message identity.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, readSync, readdirSync } from 'node:fs';
import { openSync, renameSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import { dirname, join } from 'node:path';
import { createExclusive, fsyncFolder, removeDurable } from '../queue/durable.ts';
import { externalAlarmFolder, verifyExternalAlarm, type ExternalAlarmVerified } from '../client/external-alarm.ts';
import { EXTERNAL_SOURCE, externalAlarmId, readExternalAlarmGrant } from '../client/external-alarm-grant.ts';

const HOUR = 3_600_000, MINUTE = 60_000, RETENTION = 30 * 24 * HOUR;
export type ExternalAlarmJob = { v: 1; id: string; received_at: string; envelope: unknown; summary?: { window: number; bucket: number; count: number } };
type RateState = { v: 1; accepted: { at: number; target: string }[]; drops: Record<string, { window: number; bucket: number; count: number }> };
type Verified = Extract<ExternalAlarmVerified, { ok: true }>;
const JOB_ID = /^ext-[a-z0-9][a-z0-9-]{0,63}-[a-f0-9]{32}$/;
function summaryId(source: string, target: string, window: number, bucket: number): string {
  return `ext-${source}-${createHash('sha256').update(JSON.stringify(['summary', source, target, window, bucket])).digest('hex').slice(0, 32)}`;
}

/** Bounded descriptor read; unknown files never stand for an absent claim or empty rate state. */
export function readExternalAlarmFile(path: string): unknown | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try {
    const st = fstatSync(fd), cap = 128 * 1024;
    if (!st.isFile() || st.nlink !== 1 || st.size > cap || (st.mode & 0o022) !== 0 || (process.getuid && st.uid !== process.getuid())) throw new Error('alarm state is not an owned regular file');
    const bytes = Buffer.alloc(cap + 1); let size = 0, count = 0;
    while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += count;
    if (size > cap) throw new Error('alarm state exceeds its byte limit');
    return JSON.parse(bytes.subarray(0, size).toString('utf8'));
  } finally { closeSync(fd); }
}
function replaceState(path: string, value: unknown): void {
  const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const bytes = Buffer.from(JSON.stringify(value) + '\n'); let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(temp, path); fsyncFolder(dirname(path)); }
  finally { try { unlinkSync(temp); } catch { /* moved or already absent */ } }
}
function rateState(path: string, now: number): RateState {
  const raw = readExternalAlarmFile(path);
  if (raw === undefined) return { v: 1, accepted: [], drops: {} };
  const state = raw as RateState;
  if (!state || state.v !== 1 || !Array.isArray(state.accepted) || state.accepted.length > 30
    || !state.drops || typeof state.drops !== 'object' || Array.isArray(state.drops)
    || state.accepted.some(row => !Number.isFinite(row.at) || row.at > now || typeof row.target !== 'string')
    || Object.values(state.drops).some(row => !row || ![MINUTE, HOUR].includes(row.window) || !Number.isSafeInteger(row.bucket) || !Number.isSafeInteger(row.count) || row.count < 1)) throw new Error('alarm rate state cannot be verified');
  state.accepted = state.accepted.filter(row => row.at > now - HOUR);
  for (const [target, row] of Object.entries(state.drops)) if ((row.bucket + 1) * row.window <= now) delete state.drops[target];
  return state;
}
function jobPath(home: string, source: string, id: string): string {
  if (!EXTERNAL_SOURCE.test(source) || !JOB_ID.test(id)) throw new Error('invalid alarm job identity');
  return join(externalAlarmFolder(home, 'external-alarm-dedupe', source), `${id}.json`);
}
function finished(path: string): boolean {
  const done = readExternalAlarmFile(`${path}.done`) as { at?: unknown; outcome?: unknown } | undefined;
  if (done === undefined) return false;
  if (!done || !['staged', 'refused'].includes(String(done.outcome)) || typeof done.at !== 'string' || !Number.isFinite(Date.parse(done.at))) throw new Error('alarm completion marker is invalid');
  return true;
}
function saveJob(path: string, job: ExternalAlarmJob): void {
  const made = createExclusive(path, JSON.stringify(job) + '\n');
  if (made === 'failed') throw new Error('alarm delivery could not be made durable');
}
function prune(home: string, source: string, now: number): void {
  const folder = externalAlarmFolder(home, 'external-alarm-dedupe', source);
  let removed = 0;
  for (const name of readdirSync(folder)) {
    if (removed >= 64 || !name.endsWith('.json') || !JOB_ID.test(name.slice(0, -5))) continue;
    const path = join(folder, name), job = readExternalAlarmFile(path) as ExternalAlarmJob | undefined;
    if (job && Number.isFinite(Date.parse(job.received_at)) && Date.parse(job.received_at) < now - RETENTION && finished(path)) {
      // Remove the job first: an interrupted prune can only retain a completion marker.
      if (removeDurable(path) === 'removed') { removeDurable(`${path}.done`); removed++; }
    }
  }
}

export type ExternalAlarmAcceptance = { status: 200 | 202 | 429 | 503; why: string; id?: string };
export function acceptExternalAlarm(home: string, verified: Verified, envelope: unknown, now: Date, audit: (line: string) => void): ExternalAlarmAcceptance {
  const request = verified.request, at = now.getTime();
  try {
    prune(home, request.source_id, at);
    const id = externalAlarmId(request.source_id, request.target, request.kind, request.dedupe_key);
    const path = jobPath(home, request.source_id, id);
    const previous = readExternalAlarmFile(path) as ExternalAlarmJob | undefined;
    if (previous !== undefined) {
      if (!previous || previous.v !== 1 || previous.id !== id || !Number.isFinite(Date.parse(previous.received_at))) throw new Error('alarm dedupe marker is invalid');
      return { status: 200, why: 'alarm already accepted', id };
    }
    // A crash during retention cleanup may leave only its completion marker. Keep that
    // conservative dedupe, rather than accept a new job which that marker would hide.
    if (finished(path)) return { status: 200, why: 'alarm already accepted', id };
    const rates = join(externalAlarmFolder(home, 'external-alarm-rates'), `${request.source_id}.json`);
    const state = rateState(rates, at), targetRows = state.accepted.filter(row => row.target === request.target);
    const window = targetRows.filter(row => row.at > at - MINUTE).length >= 3 ? MINUTE
      : targetRows.length >= 10 || state.accepted.length >= 30 ? HOUR : null;
    if (window !== null) {
      const bucket = Math.floor(at / window), previous = state.drops[request.target];
      const count = previous?.window === window && previous.bucket === bucket ? previous.count + 1 : 1;
      state.drops[request.target] = { window, bucket, count };
      replaceState(rates, state);
      audit(`external-alarm dropped: source=${request.source_id} kind=${request.kind} target=${request.target} dedupe_key=${request.dedupe_key} reason=rate-limit`);
      const id = summaryId(request.source_id, request.target, window, bucket);
      saveJob(jobPath(home, request.source_id, id), { v: 1, id, received_at: now.toISOString(), envelope, summary: { window, bucket, count } });
      return { status: 429, why: 'external alarm rate limit reached', id };
    }
    state.accepted.push({ at, target: request.target });
    // Reserve allowance first. A failed job write may consume allowance, never bypass it.
    replaceState(rates, state);
    saveJob(path, { v: 1, id, received_at: now.toISOString(), envelope });
    return { status: 202, why: 'alarm queued for delivery', id };
  } catch { return { status: 503, why: 'external alarm queue or rate state is unavailable' }; }
}

/** Restart recovery enumerates the durable jobs, not a volatile list of accepted requests. */
export function pendingExternalAlarms(home: string): { source: string; job: ExternalAlarmJob }[] {
  const folder = externalAlarmFolder(home, 'external-alarm-dedupe'), out: { source: string; job: ExternalAlarmJob }[] = [];
  for (const source of readdirSync(folder).filter(name => EXTERNAL_SOURCE.test(name))) {
    const own = externalAlarmFolder(home, 'external-alarm-dedupe', source);
    for (const name of readdirSync(own)) {
      if (!name.endsWith('.json') || !JOB_ID.test(name.slice(0, -5))) continue;
      const path = join(own, name);
      if (finished(path)) continue;
      const job = readExternalAlarmFile(path) as ExternalAlarmJob | undefined;
      if (!job || job.v !== 1 || job.id !== name.slice(0, -5) || !Number.isFinite(Date.parse(job.received_at))) throw new Error('external alarm pending job is invalid');
      out.push({ source, job });
    }
  }
  return out.sort((a, b) => a.job.received_at.localeCompare(b.job.received_at));
}

/** Verify the original signed data at acceptance, then the current grant again at delivery.
 * A durable queue cannot turn expiry or revocation into permission for a later transport. */
export function externalAlarmDelivery(home: string, source: string, job: ExternalAlarmJob, now: Date): (Verified & { body: string }) | null {
  const accepted = new Date(job.received_at);
  if (!Number.isFinite(accepted.getTime()) || accepted > now) return null;
  const verified = verifyExternalAlarm(home, job.envelope, accepted);
  if (!verified.ok || verified.request.source_id !== source) return null;
  const request = verified.request, fresh = readExternalAlarmGrant(home, request.grant_id, now);
  if (!fresh.ok || !fresh.grant.targets.includes(request.target) || !fresh.grant.kinds.includes(request.kind)) return null;
  let body: string;
  if (job.summary !== undefined) {
    const { window, bucket, count } = job.summary;
    if (![MINUTE, HOUR].includes(window) || !Number.isSafeInteger(bucket) || bucket !== Math.floor(accepted.getTime() / window)
      || !Number.isSafeInteger(count) || count < 1 || job.id !== summaryId(source, request.target, window, bucket)) return null;
    body = `[external-alarm ${source}] rate limit reached; ${count} alarms dropped; check daemon log`;
  } else {
    if (job.id !== externalAlarmId(source, request.target, request.kind, request.dedupe_key)) return null;
    body = `[external-alarm ${source}/${request.kind}] ${request.text} (data only)`;
  }
  return { ...verified, grant: fresh.grant, body };
}
export function finishExternalAlarm(home: string, source: string, job: ExternalAlarmJob, now: Date, outcome: 'staged' | 'refused'): void {
  if (createExclusive(`${jobPath(home, source, job.id)}.done`, JSON.stringify({ at: now.toISOString(), outcome }) + '\n') === 'failed') throw new Error('alarm completion could not be made durable');
}

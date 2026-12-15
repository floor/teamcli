// Signed data only. This verifier never reads a source private key or any credential store.
import { closeSync, constants, fsyncSync, lstatSync, readdirSync } from 'node:fs';
import { mkdirSync, openSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import { dirname, join } from 'node:path';
import { fsyncFolder } from '../queue/durable.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { publicKeyObject } from './records.ts';
import { signDomain, verifyDomain, type Json } from '../store/keys.ts';
import type { KeyObject } from 'node:crypto';
import { EXTERNAL_KIND, EXTERNAL_SOURCE, readExternalAlarmGrant, type ExternalAlarmGrant } from './external-alarm-grant.ts';

export const EXTERNAL_ALARM_DOMAIN = 'team-external-alarm-v1\n';
export const EXTERNAL_ALARM_SKEW_MS = 300_000;
export const EXTERNAL_NONCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export type ExternalAlarmRequest = {
  v: 1; grant_id: string; source_id: string; key_id: string; kind: string; target: string;
  dedupe_key: string; text: string; nonce: string; issued_at: string;
};
export type ExternalAlarmVerified = { ok: true; grant: ExternalAlarmGrant; request: ExternalAlarmRequest }
  | { ok: false; status: 400 | 401 | 403 | 409 | 503; why: string };
const KEYS = ['v','grant_id','source_id','key_id','kind','target','dedupe_key','text','nonce','issued_at'].sort().join(',');
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Reject rather than strip or truncate. Hash-number references are the sole markdown exception. */
export function externalAlarmTextProblem(text: unknown, maximum: number): string | null {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > Math.min(240, maximum)) return 'alarm text is empty or over its byte limit';
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(text) || /https?:\/\/|www\./i.test(text)
    || /[*`\[\]()<>]|#(?![0-9])|\$\(|;|\||&&/u.test(text)) return 'alarm text must be plain data, without controls, URLs, markup or command syntax';
  return null;
}
export function externalAlarmRequestBody(request: ExternalAlarmRequest): Json {
  return { v: request.v, grant_id: request.grant_id, source_id: request.source_id, key_id: request.key_id, kind: request.kind, target: request.target,
    dedupe_key: request.dedupe_key, text: request.text, nonce: request.nonce, issued_at: request.issued_at };
}
export function signExternalAlarm(request: ExternalAlarmRequest, key: KeyObject): string { return signDomain(EXTERNAL_ALARM_DOMAIN, externalAlarmRequestBody(request), key); }

/** Both supported envelopes cover the same exact fields: {payload,signature} or flat fields + signature. */
export function verifyExternalAlarm(home: string, value: unknown, now: Date): ExternalAlarmVerified {
  const no = (status: 400 | 401 | 403 | 409 | 503, why: string): ExternalAlarmVerified => ({ ok: false, status, why });
  if (!object(value) || typeof value.signature !== 'string' || value.signature.length > 256) return no(401, 'alarm signature required');
  let raw: unknown;
  if ('payload' in value) {
    if (Object.keys(value).sort().join(',') !== 'payload,signature') return no(400, 'unexpected alarm fields');
    raw = value.payload;
  } else { const { signature: _signature, ...payload } = value; raw = payload; }
  if (!object(raw) || Object.keys(raw).sort().join(',') !== KEYS || raw.v !== 1) return no(400, 'invalid alarm payload');
  if (['grant_id','source_id','key_id','kind','target','dedupe_key','text','nonce','issued_at'].some(key => typeof raw[key] !== 'string')) return no(400, 'invalid alarm field types');
  const request = raw as ExternalAlarmRequest;
  if (!/^cg_[0-9a-f]{24}$/.test(request.grant_id) || !EXTERNAL_SOURCE.test(request.source_id) || !EXTERNAL_KIND.test(request.kind)
    || !EXTERNAL_NONCE.test(request.nonce) || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(request.dedupe_key)
    || request.target.length > 129 || request.key_id.length > 128 || request.issued_at.length > 40) return no(400, 'invalid alarm identifiers');
  const at = Date.parse(request.issued_at);
  if (!Number.isFinite(at) || !Number.isFinite(now.getTime()) || Math.abs(now.getTime() - at) > EXTERNAL_ALARM_SKEW_MS) return no(401, 'alarm issued_at is outside the 300 second window');
  const read = readExternalAlarmGrant(home, request.grant_id, now);
  if (!read.ok) return no(403, 'external alarm grant is not active');
  const grant = read.grant;
  if (grant.clientId !== request.source_id || grant.keyId !== request.key_id || !grant.targets.includes(request.target) || !grant.kinds.includes(request.kind)) return no(403, 'alarm source, key, target or kind is not granted');
  const publicKey = publicKeyObject(grant.publicKey);
  if (publicKey === null || !verifyDomain(EXTERNAL_ALARM_DOMAIN, externalAlarmRequestBody(request), value.signature, publicKey)) return no(401, 'alarm signature does not verify');
  const text = externalAlarmTextProblem(request.text, grant.maxTextBytes); if (text) return no(400, text);
  return { ok: true, request, grant };
}

/** A private machine subfolder, checked component by component; never follow a replaced link. */
export function externalAlarmFolder(home: string, ...segments: string[]): string {
  let folder = machineConfigDir(home);
  for (const segment of [null, ...segments]) {
    if (segment !== null) { if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(segment)) throw new Error('invalid alarm folder'); folder = join(folder, segment); }
    try { mkdirSync(folder, { mode: 0o700 }); fsyncFolder(dirname(folder)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (stat.mode & 0o022) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error('alarm folder is not privately owned');
  }
  return folder;
}

/** O_EXCL precedes every side effect. A crash or uncertain write spends this nonce too. */
export function claimExternalAlarmNonce(home: string, request: ExternalAlarmRequest, now: Date): { ok: true } | { ok: false; status: 409 | 503; why: string } {
  try {
    if (!EXTERNAL_SOURCE.test(request.source_id) || !EXTERNAL_NONCE.test(request.nonce)) return { ok: false, status: 503, why: 'invalid alarm replay claim' };
    const folder = externalAlarmFolder(home, 'external-alarm-replay', request.source_id);
    const names = readdirSync(folder); let pruned = 0;
    for (const name of names) {
      if (pruned >= 256 || !name.endsWith('.json') || !EXTERNAL_NONCE.test(name.slice(0, -5))) continue;
      const path = join(folder, name), stat = lstatSync(path);
      if (stat.isFile() && stat.nlink === 1 && stat.mtimeMs < now.getTime() - 2 * EXTERNAL_ALARM_SKEW_MS - 60_000) { unlinkSync(path); pruned++; }
    }
    const fd = openSync(join(folder, `${request.nonce}.json`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, JSON.stringify({ at: now.toISOString(), grant_id: request.grant_id }) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
    fsyncFolder(folder);
    return { ok: true };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? { ok: false, status: 409, why: 'alarm nonce already used' } : { ok: false, status: 503, why: 'alarm replay claim unavailable' };
  }
}

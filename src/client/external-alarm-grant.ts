// A disjoint, owner-signed ingress right. No send, inbox, general-grant or sub-grant rights.
import { createHash, type KeyObject } from 'node:crypto';
import { constants, closeSync, fstatSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { openSync } from '../host/guarded-fs.ts';
import { isAbsolute, join, resolve } from 'node:path';
import { keyOf, keyState, signDomain, verifyDomain, type Json } from '../store/keys.ts';
import { clientGrantPath, clientGrantsFolder, clientRevocations, keyIdOf } from './records.ts';
import { createExclusive } from '../queue/durable.ts';
import { readTeams } from '../registry/teams.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import { ownerMachinePinned } from './owner-pin-path.ts';
import { verifiedPinnedGrantRequest, type OwnerAnswerProof } from './pinned-grant.ts';

export const EXTERNAL_ALARM_GRANT_DOMAIN = 'team-external-alarm-grant-v1\n';
export const EXTERNAL_ALARM_ACTION = 'team-client-grant';
export const EXTERNAL_SOURCE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const EXTERNAL_KIND = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ADDRESS = /^([a-z0-9][a-z0-9._-]{0,63})@([a-z0-9][a-z0-9-]{0,63})$/;
const GRANT_ID = /^cg_[0-9a-f]{24}$/;
export type ExternalAlarmTerms = {
  clientId: string; entity: string; publicKey: string; keyId: string; keyDir: string;
  targets: string[]; kinds: string[]; maxTextBytes: number; expires: string;
};
export type ExternalAlarmGrant = ExternalAlarmTerms & { grantId: string; issued: string; vocabulary: 8; allowedOps: ['external-alarm'] };
export type ExternalAlarmGrantRead = { ok: true; grant: ExternalAlarmGrant } | { ok: false; why: string };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = ['clientId', 'entity', 'publicKey', 'keyId', 'keyDir', 'targets', 'kinds', 'maxTextBytes', 'expires'].sort().join(',');

/** Exact terms only; the arrays are canonical, distinct, bounded lists, never wildcards. */
export function externalAlarmTerms(value: unknown): ExternalAlarmTerms | null {
  if (!object(value) || Object.keys(value).sort().join(',') !== fields) return null;
  const p = value as unknown as ExternalAlarmTerms;
  if (typeof p.clientId !== 'string' || !EXTERNAL_SOURCE.test(p.clientId) || typeof p.entity !== 'string' || !EXTERNAL_SOURCE.test(p.entity)
    || typeof p.publicKey !== 'string' || !/^[0-9a-f]{64}$/.test(p.publicKey) || p.keyId !== keyIdOf(p.publicKey)
    || typeof p.keyDir !== 'string' || !isAbsolute(p.keyDir) || p.keyDir.length > 4096 || /[\p{C}\p{Zl}\p{Zp}]/u.test(p.keyDir)
    || !Number.isSafeInteger(p.maxTextBytes) || p.maxTextBytes < 1 || p.maxTextBytes > 240
    || typeof p.expires !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(p.expires) || !Number.isFinite(Date.parse(p.expires))
    || new Date(p.expires).toISOString() !== p.expires) return null;
  if (!Array.isArray(p.targets) || !p.targets.length || p.targets.length > 32 || p.targets.some(target => typeof target !== 'string'
    || !ADDRESS.test(target) || target.split('@')[0] === 'owner') || new Set(p.targets).size !== p.targets.length) return null;
  if (!Array.isArray(p.kinds) || !p.kinds.length || p.kinds.length > 32 || p.kinds.some(kind => typeof kind !== 'string' || !EXTERNAL_KIND.test(kind))
    || new Set(p.kinds).size !== p.kinds.length) return null;
  return { clientId: p.clientId, entity: p.entity, publicKey: p.publicKey, keyId: p.keyId, keyDir: p.keyDir,
    targets: [...p.targets].sort(), kinds: [...p.kinds].sort(), maxTextBytes: p.maxTextBytes, expires: p.expires };
}
export function externalAlarmGrantWords(terms: ExternalAlarmTerms): string[] { return ['--external-alarm', JSON.stringify(terms)]; }
export function externalAlarmTermsFromWords(words: readonly string[]): ExternalAlarmTerms | null {
  if (words.length !== 2 || words[0] !== '--external-alarm') return null;
  try { return externalAlarmTerms(JSON.parse(words[1]!)); } catch { return null; }
}

export type ExternalAlarmTarget = { kind: 'local'; root: string; session: string; seat: string; team: string; entity: string }
  | { kind: 'remote-main'; seat: 'orchestrator'; team: string; entity: string };
/** Resolve names exactly, within the grant's entity. A remote hop exists only for its main.
 * Local roster, team-file and human-seat checks run both at issuance and at every use. */
export function externalAlarmTarget(home: string, entity: string, address: string): ExternalAlarmTarget | null {
  const match = ADDRESS.exec(address); if (!match || match[1] === 'owner') return null;
  const seat = match[1]!, name = match[2]!;
  try {
    const teams = Object.values(readTeams(home)).filter(team => team.entity === entity && team.project === name);
    if (!teams.length) return seat === 'orchestrator' && name === entity ? { kind: 'remote-main', seat, team: name, entity } : null;
    if (teams.length !== 1) return null;
    const team = teams[0]!;
    if (team.lifecycle === 'archived' || !isAbsolute(team.root) || team.roster.filter(row => row.seat === seat).length !== 1) return null;
    const loaded = readTeamConfigForMail(team.root, { home });
    if (!loaded.ok || loaded.root !== team.root || loaded.team.entity !== entity || loaded.team.project !== name || loaded.team.session !== team.session) return null;
    const seats = loaded.team.seats.filter(row => row.name === seat);
    if (seats.length !== 1 || seats[0]!.human || seats[0]!.role === 'owner') return null;
    return { kind: 'local', root: loaded.root, session: team.session, seat, team: name, entity };
  } catch { return null; }
}
export function externalAlarmTargetsProblem(home: string, terms: ExternalAlarmTerms): string | null {
  return terms.targets.every(target => externalAlarmTarget(home, terms.entity, target) !== null) ? null
    : 'an external alarm target is unregistered, ambiguous, human, owner-reserved, or outside this entity';
}

function proofMatches(home: string, grant: ExternalAlarmGrant, proof: unknown, now: Date): boolean {
  const record = verifiedPinnedGrantRequest(home, proof, EXTERNAL_ALARM_ACTION, now);
  if (!record || record.params.root !== realpathSync(resolve(home)) || record.params.team !== grant.entity || grant.grantId !== `cg_${record.request_id.slice(3)}`) return false;
  const terms = externalAlarmTermsFromWords(record.params.words?.[EXTERNAL_ALARM_ACTION] ?? []);
  const { grantId: _id, issued: _issued, allowedOps: _ops, vocabulary: _v, ...expected } = grant;
  return terms !== null && JSON.stringify(terms) === JSON.stringify(expected);
}

/** Fresh canonical file, exact shape, owner signature, expiry, then append-only revocations.
 * A pinned owner additionally signs the exact carried parameters; this account's key is insufficient. */
export function readExternalAlarmGrant(home: string, id: string, now = new Date()): ExternalAlarmGrantRead {
  const no = (why: string): ExternalAlarmGrantRead => ({ ok: false, why });
  if (!GRANT_ID.test(id)) return no('invalid external alarm grant id');
  try {
    const fd = openSync(clientGrantPath(home, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let disk: unknown;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > 128 * 1024 || (st.mode & 0o022) !== 0 || (process.getuid && st.uid !== process.getuid())) return no('external alarm grant is not an owned regular file');
      const bytes = Buffer.alloc(128 * 1024 + 1);
      let size = 0, count = 0;
      while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += count;
      if (size > 128 * 1024) return no('external alarm grant exceeds its size limit');
      disk = JSON.parse(bytes.subarray(0, size).toString('utf8'));
    } finally { closeSync(fd); }
    if (!object(disk) || Object.keys(disk).some(key => !['external_alarm_grant', 'signature', 'approval'].includes(key)) || !object(disk.external_alarm_grant) || typeof disk.signature !== 'string') return no('not an external alarm grant');
    const g = disk.external_alarm_grant;
    const { grantId, issued, vocabulary, allowedOps, ...raw } = g;
    const terms = externalAlarmTerms(raw);
    if (!terms || grantId !== id || vocabulary !== 8 || !Array.isArray(allowedOps) || allowedOps.length !== 1 || allowedOps[0] !== 'external-alarm'
      || typeof issued !== 'string' || !Number.isFinite(Date.parse(issued)) || Date.parse(issued) > now.getTime() || Date.parse(terms.expires) <= Date.parse(issued)) return no('invalid external alarm grant');
    const key = keyState(home);
    if (key.kind !== 'key' || !verifyDomain(EXTERNAL_ALARM_GRANT_DOMAIN, g as Json, disk.signature, key.key)) return no('external alarm grant signature refused');
    const grant: ExternalAlarmGrant = { ...terms, grantId: id, issued, vocabulary: 8, allowedOps: ['external-alarm'] };
    if (ownerMachinePinned(home) && !proofMatches(home, grant, disk.approval, now)) return no('external alarm grant lacks the pinned owner’s exact approval');
    if (Date.parse(terms.expires) <= now.getTime()) return no('external alarm grant expired');
    const revoked = clientRevocations(home, id);
    if (!revoked.ok) return no('external alarm grant revocations unreadable');
    if (revoked.records.length) return no('external alarm grant revoked');
    return { ok: true, grant };
  } catch { return no('external alarm grant cannot be verified'); }
}

export function writeExternalAlarmGrant(home: string, terms: ExternalAlarmTerms, options: { now: Date; id: string; proof?: OwnerAnswerProof; key?: KeyObject }): ExternalAlarmGrantRead & { path?: string } {
  if (!externalAlarmTerms(terms) || !GRANT_ID.test(options.id) || Date.parse(terms.expires) <= options.now.getTime()) return { ok: false, why: 'invalid external alarm grant terms' };
  const problem = externalAlarmTargetsProblem(home, terms); if (problem) return { ok: false, why: problem };
  const grant: ExternalAlarmGrant = { ...terms, grantId: options.id, issued: options.now.toISOString(), vocabulary: 8, allowedOps: ['external-alarm'] };
  if (ownerMachinePinned(home) && !proofMatches(home, grant, options.proof, options.now)) return { ok: false, why: 'the pinned owner must approve these exact external alarm terms' };
  const signature = signDomain(EXTERNAL_ALARM_GRANT_DOMAIN, grant as unknown as Json, options.key ?? keyOf(home));
  const path = clientGrantPath(home, grant.grantId);
  const result = createExclusive(path, JSON.stringify({ external_alarm_grant: grant, signature, ...(options.proof ? { approval: options.proof } : {}) }) + '\n');
  if (result !== 'created') return { ok: false, why: 'external alarm grant was already published or could not be made durable' };
  return { ok: true, grant, path };
}

/** Inventory only: an invalid/expired/revoked grant never enables the listener. */
export function activeExternalAlarmGrants(home: string, now: Date): ExternalAlarmGrant[] {
  try { return readdirSync(clientGrantsFolder(home)).filter(name => /^cg_[0-9a-f]{24}\.json$/.test(name)).flatMap(name => {
    const read = readExternalAlarmGrant(home, name.slice(0, -5), now); return read.ok ? [read.grant] : [];
  }); } catch { return []; }
}
export function externalAlarmId(source: string, target: string, kind: string, dedupe: string): string {
  return `ext-${source}-${createHash('sha256').update(JSON.stringify([source, target, kind, dedupe])).digest('hex').slice(0, 32)}`;
}

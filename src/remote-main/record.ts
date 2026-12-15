// The remote main orchestrator: an entity's main orchestrator runs on one machine (the
// Mac) and some of its teams on another (a server). On the server, this record is the owner's
// signed word that one seat of the other machine is the entity's main orchestrator here: it names
// the entity, the seat (`<seat>@<team>`) and the machine it runs on.
//
// It is written once, by `team remote-main allow … --approval <id>`, after the owner answered the
// `team-remote-main` request (carried between machines with `team approvals export/sign/answer`
// on a machine whose owner seat is pinned). The record keeps that request and its signed answer
// whole, and every admission verifies them again: the request is whole and bound to its own hash,
// names this action, this machine and exactly the words the record states, and its answer verifies
// against this machine's owner key source (the pin) and is not a denial. A record edited by hand,
// one copied from another machine, or one whose answer does not verify admits nothing.
//
// The record alone admits nothing either: `admitRemoteMain` also asks that the process descends
// from an sshd session with no terminal host and no agent CLI between it and that session, so a
// seat running on this machine cannot claim the place (src/remote-main/ancestry.ts).
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalRoot, boundOwnerActionAnswer, readOwnerActionRecord, type OwnerActionRecord } from '../client/owner-action.ts';
import { carriedAnswerTimeProblem, ownerActionRecordOf } from '../client/owner-request-record.ts';
import { requestMachineProblem } from '../client/owner-pin.ts';
import { actionRequestsFolder } from '../client/team-create.ts';
import type { OwnerSeatKeyStore, SignedOwnerAnswer } from '../client/owner-seat.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { isEntityName } from '../file/sections/entity.ts';
import { mkdirSync, renameSync, writeFileSync } from '../host/guarded-fs.ts';

export const REMOTE_MAIN_ACTION = 'team-remote-main' as const;

/** A seat and team name as an address spells them; a machine name as the card shows it. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const MACHINE = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const KEY_DIGEST = /^[0-9a-f]{64}$/;
const MAX_RECORD_BYTES = 256 * 1024;

export type LeadRouteKeys = { from: string; local: string };
export type RemoteMainClaim = { entity: string; seat: string; team: string; fromMachine: string; leadKeys?: LeadRouteKeys };

export type RemoteMainRecord = {
  format: 1;
  kind: 'remote-main';
  entity: string;
  seat: string;
  team: string;
  from_machine: string;
  lead_keys?: LeadRouteKeys;
  allowed_at: string;
  request: OwnerActionRecord;
  answer: SignedOwnerAnswer;
};

export type RemoteMainVerdict =
  | { ok: true; claim: RemoteMainClaim; requestId: string; signer: string }
  | { ok: false; why: string; missing?: true };

/** The folder the records live in; it is also the folder an allow request binds. */
export function remoteMainDir(home: string): string {
  return join(machineConfigDir(home), 'remote-main');
}

export function remoteMainPath(home: string, entity: string): string {
  return join(remoteMainDir(home), `${entity}.json`);
}

/** Why the words of a claim cannot be a record's, or null. */
export function claimProblem(claim: RemoteMainClaim): string | null {
  if (!isEntityName(claim.entity)) return `"${claim.entity}" is not an entity name`;
  if (!NAME.test(claim.seat) || !NAME.test(claim.team)) return `"${claim.seat}@${claim.team}" is not a <seat>@<team> address`;
  if (!MACHINE.test(claim.fromMachine)) return `"${claim.fromMachine}" is not a machine name: lower case letters, digits, dots and dashes`;
  if (claim.leadKeys !== undefined && !validLeadRouteKeys(claim.leadKeys)) {
    return 'lead transport needs two distinct full lowercase SHA-256 public key fingerprints';
  }
  return null;
}

function validLeadRouteKeys(value: unknown): value is LeadRouteKeys {
  if (value === null || typeof value !== 'object') return false;
  const { from, local } = value as Partial<LeadRouteKeys>;
  return typeof from === 'string' && typeof local === 'string' && from !== local
    && KEY_DIGEST.test(from) && KEY_DIGEST.test(local);
}

/** Splits an address with an optional machine selector. The wire identity stays seat/team. */
export function splitSeatAddress(text: string): { seat: string; team: string; node?: string } | null {
  const [seat, team, node, extra] = text.split('@');
  if (seat === undefined || team === undefined || extra !== undefined || !NAME.test(seat) || !NAME.test(team)
    || (node !== undefined && (!MACHINE.test(node) || MACHINE.exec(node)?.[0] !== node))) return null;
  return { seat, team, ...(node === undefined ? {} : { node }) };
}

/** Signed claims and existing administration verbs have separate machine fields. Never
 * silently discard a new routing selector where only the old wire identity is supported. */
export function splitUnqualifiedSeatAddress(text: string): { seat: string; team: string } | null {
  const parsed = splitSeatAddress(text);
  return parsed === null || parsed.node !== undefined ? null : parsed;
}

/** The words an allow request binds: exactly the claim, nothing of how it was asked. */
export function allowWords(claim: RemoteMainClaim): string[] {
  return ['allow', `entity=${claim.entity}`, `seat=${claim.seat}@${claim.team}`, `from-machine=${claim.fromMachine}`,
    ...(claim.leadKeys === undefined ? [] : [`lead-key=${claim.leadKeys.from}`, `local-lead-key=${claim.leadKeys.local}`])];
}

/** Writes the record for a request the owner answered and the allow run just spent. */
export function writeRemoteMainRecord(home: string, claim: RemoteMainClaim, request: OwnerActionRecord, answer: SignedOwnerAnswer, now: Date): { ok: true; path: string } | { ok: false; why: string } {
  const record: RemoteMainRecord = {
    format: 1, kind: 'remote-main', entity: claim.entity, seat: claim.seat, team: claim.team, from_machine: claim.fromMachine,
    ...(claim.leadKeys === undefined ? {} : { lead_keys: claim.leadKeys }),
    allowed_at: now.toISOString(), request, answer,
  };
  const path = remoteMainPath(home, claim.entity);
  try {
    mkdirSync(remoteMainDir(home), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    return { ok: true, path };
  } catch (error) {
    return { ok: false, why: `the record could not be written: ${(error as Error).message}` };
  }
}

/** Moves the record aside: it admits nothing from then on. Nothing is deleted. */
export function revokeRemoteMainRecord(home: string, entity: string, now: Date): { ok: true; kept: string } | { ok: false; why: string } {
  const path = remoteMainPath(home, entity);
  try {
    if (!lstatSync(path).isFile()) return { ok: false, why: `no remote main orchestrator record for entity "${entity}"` };
  } catch {
    return { ok: false, why: `no remote main orchestrator record for entity "${entity}"` };
  }
  const kept = join(remoteMainDir(home), `${entity}.revoked-${now.toISOString().replace(/[:.]/g, '-')}.json`);
  try {
    renameSync(path, kept);
    return { ok: true, kept };
  } catch (error) {
    return { ok: false, why: `the record could not be moved aside: ${(error as Error).message}` };
  }
}

/**
 * The record for `entity`, verified now. Every check is made on every read: the record's own
 * words, the request it carries (whole, bound to its hash, this action, this folder, this entity,
 * exactly these words, this machine), and the owner's signed answer to it (verified against this
 * machine's owner key source, bound to the request, given inside its window, and not a denial).
 */
export function verifyRemoteMain(home: string, entity: string, store: OwnerSeatKeyStore, now: Date): RemoteMainVerdict {
  if (!isEntityName(entity)) return { ok: false, why: `"${entity}" is not an entity name` };
  const path = remoteMainPath(home, entity);
  let raw: unknown;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return { ok: false, why: `the remote main orchestrator record of entity "${entity}" is not a plain file` };
    if (stat.size > MAX_RECORD_BYTES) return { ok: false, why: `the remote main orchestrator record of entity "${entity}" is too large` };
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, missing: true, why: `no remote main orchestrator is allowed for entity "${entity}" on this machine (team remote-main allow --entity ${entity} … --request asks the owner)` };
    }
    return { ok: false, why: `the remote main orchestrator record of entity "${entity}" cannot be read` };
  }
  const record = raw as Partial<RemoteMainRecord> | null;
  if (record === null || typeof record !== 'object' || record.format !== 1 || record.kind !== 'remote-main') {
    return { ok: false, why: `the remote main orchestrator record of entity "${entity}" is not one this build reads` };
  }
  if (record.lead_keys !== undefined && !validLeadRouteKeys(record.lead_keys)) {
    return { ok: false, why: 'the record has invalid lead-transport key fingerprints' };
  }
  const claim: RemoteMainClaim = {
    entity: String(record.entity), seat: String(record.seat), team: String(record.team), fromMachine: String(record.from_machine),
    ...(record.lead_keys === undefined ? {} : { leadKeys: record.lead_keys }),
  };
  if (claim.entity !== entity) return { ok: false, why: `the remote main orchestrator record of entity "${entity}" names entity "${claim.entity}"` };
  const shape = claimProblem(claim);
  if (shape !== null) return { ok: false, why: `the remote main orchestrator record of entity "${entity}": ${shape}` };
  const requestId = typeof record.request?.request_id === 'string' ? record.request.request_id : '';
  const request = ownerActionRecordOf(record.request, requestId);
  if (typeof request === 'string') return { ok: false, why: `the remote main orchestrator record of entity "${entity}" carries no whole owner request: ${request}` };
  const p = request.params;
  if (p.actions.length !== 1 || p.actions[0] !== REMOTE_MAIN_ACTION) return { ok: false, why: `request ${requestId} does not approve ${REMOTE_MAIN_ACTION}` };
  if (p.team !== entity) return { ok: false, why: `request ${requestId} is for entity "${p.team}", not "${entity}"` };
  if (p.root !== canonicalRoot(remoteMainDir(home))) return { ok: false, why: `request ${requestId} was made for another home's records` };
  const words = p.words?.[REMOTE_MAIN_ACTION] ?? [];
  const expected = allowWords(claim);
  if (words.length !== expected.length || words.some((word, index) => word !== expected[index])) {
    return { ok: false, why: `request ${requestId} approved other words than the record states; the record admits nothing` };
  }
  const elsewhere = requestMachineProblem(home, p.machine, requestId, p.account);
  if (elsewhere !== null) return { ok: false, why: elsewhere };
  if (record.answer === undefined || record.answer === null || typeof record.answer !== 'object') {
    return { ok: false, why: `the remote main orchestrator record of entity "${entity}" carries no owner answer` };
  }
  const bound = boundOwnerActionAnswer(home, record.answer, request, store, now);
  if (!bound.ok) return { ok: false, why: `the owner answer in the remote main orchestrator record of entity "${entity}" does not verify: ${bound.why}` };
  if (bound.answer.choice === 'deny') return { ok: false, why: `the owner denied request ${requestId}` };
  if (p.machine !== undefined) {
    const given = carriedAnswerTimeProblem(request, bound.answer.at, now);
    if (given !== null) return { ok: false, why: given };
  }
  return { ok: true, claim, requestId, signer: bound.signer };
}

/** The request record and its held answer, as the allow run reads them after the door admitted it. */
export function answeredRequestOf(home: string, id: string): { request: OwnerActionRecord; answer: SignedOwnerAnswer } | { why: string } {
  const request = readOwnerActionRecord(home, id);
  if (typeof request === 'string') return { why: request };
  try {
    const answer = JSON.parse(readFileSync(join(actionRequestsFolder(home), `${id}.seat-answer.json`), 'utf8')) as SignedOwnerAnswer;
    return { request, answer };
  } catch {
    return { why: `request ${id} holds no owner answer this run can keep` };
  }
}

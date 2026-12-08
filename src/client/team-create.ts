// Team creation approved by the owner seat: `team init --request` by a caller that is not the
// owner records a pending request (repository root, team name, HEAD, their hash, fifteen minutes)
// and drops a confirmation in the owner seat inbox. The owner answers from the owner seat
// (`team init --approve-as-owner-seat <id> oui|always|non`), signed by an accepted owner signer
// whose key is confirmed against the credential store. `team init --execute <id>`, run in that
// repository, writes the team file only with that signed answer or a signed `always` rule for
// action kind `team-create` whose scope (the parent folder) holds the repository. Nothing else
// approves: no chat text, no file an agent writes without an owner signer's signature. A rule
// never covers a grant: its signed `kind` is `team-create`.
//
// All of that is a machine with its own owner seat. On a machine whose owner seat is pinned from
// another machine, `team init` records an owner-action request instead (src/client/owner-action.ts),
// which is already bound to the machine, carried between machines and spent in the machine's
// ledger: one verification path there, and nothing in this file admits a creation on it.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { mkdirSync, openSync, renameSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { answerCard, cardPrompt, PROMPT_MAX, teamCreateCard } from './approval-card.ts';
import { answerChoiceOf, approvalRuleExpired, LOCAL_PRESENCE_CHANNEL, type PresenceOutcome } from './emission.ts';
import { presentOwnerRequest } from './owner-page-link.ts';
import { ownerMachinePinned } from './owner-pin-path.ts';
import { acceptedSigners, answerDeadline, deliverToOwnerSeat, readOwnerSeat, signOwnerAnswer, verifyOwnerAnswer, type AnswerWindow, type OwnerSeatAnswer, type OwnerSeatKeyStore, type SignedOwnerAnswer } from './owner-seat.ts';
import { readSecurityProfile, ruleRelaxed } from '../security/profile.ts';

export const TEAM_CREATE_TTL_MS = 15 * 60 * 1000;
export const TEAM_CREATE_ID_PATTERN = /^tc_[0-9a-f]{24}$/;

export type TeamCreateParams = {
  kind: 'team-create';
  root: string;
  team: string;
  head: string | null;
  /** Who asked, in their own log label. Display only: not part of `teamCreateHash`. */
  requested_by?: string;
  /** Why they asked, in their own words. Display only: not part of `teamCreateHash`. */
  reason?: string;
};
export type TeamCreateRecord = { request_id: string; params: TeamCreateParams; params_sha256: string; created: string; expires_at: string };

/** The binding a deferral must name and the window an extension counts from. */
function windowOf(record: TeamCreateRecord): AnswerWindow {
  return { params_sha256: record.params_sha256, created: record.created, expires_at: record.expires_at };
}

export function teamCreateHash(p: TeamCreateParams): string {
  // `requested_by` and `reason` are display only and stay out of the hash: the owner's answer signs
  // the folder, team and HEAD, and the asker's words about why must not change what it covers.
  return createHash('sha256').update(JSON.stringify({ kind: p.kind, root: p.root, team: p.team, head: p.head }), 'utf8').digest('hex');
}

export function actionRequestsFolder(home: string = homedir()): string {
  return join(home, '.config', 'team', 'action-requests');
}
export function actionApprovalsFolder(home: string = homedir()): string {
  return join(home, '.config', 'team', 'action-approvals');
}
export function actionAuditFolder(home: string = homedir()): string {
  return join(home, '.config', 'team', 'action-audit');
}

function writeExclusive(path: string, text: string): 'written' | 'exists' | 'failed' {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'failed';
  }
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return 'written';
}

function canonicalRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

export function teamCreateSummary(p: TeamCreateParams): string {
  return `Create team "${p.team}" in ${p.root}${p.head ? ` (HEAD ${p.head.slice(0, 12)})` : ''}.`;
}

/** Records one request and delivers its confirmation to the owner seat. Refused with no owner seat. */
export function createTeamCreateRequest(
  home: string,
  root: string,
  head: string | null,
  now: Date = new Date(),
  ask: { requestedBy?: string; reason?: string } = {},
): { ok: true; record: TeamCreateRecord; inbox: string | null; text: string } | { ok: false; why: string } {
  if (readOwnerSeat(home) === null) return { ok: false, why: 'no owner seat is registered, so no owner-seat approval is possible; the owner registers one (team grant --add-owner-seat) or runs team init from a terminal' };
  const why = ask.reason?.replace(/\s+/g, ' ').trim();
  const params: TeamCreateParams = {
    kind: 'team-create',
    root: canonicalRoot(root),
    team: basename(canonicalRoot(root)),
    head,
    ...(ask.requestedBy === undefined ? {} : { requested_by: ask.requestedBy }),
    ...(why === undefined || why === '' ? {} : { reason: why }),
  };
  const record: TeamCreateRecord = {
    request_id: `tc_${randomBytes(12).toString('hex')}`,
    params,
    params_sha256: teamCreateHash(params),
    created: now.toISOString(),
    expires_at: new Date(now.getTime() + TEAM_CREATE_TTL_MS).toISOString(),
  };
  mkdirSync(actionRequestsFolder(home), { recursive: true, mode: 0o700 });
  if (writeExclusive(join(actionRequestsFolder(home), `${record.request_id}.json`), `${JSON.stringify(record, null, 2)}\n`) !== 'written') {
    return { ok: false, why: 'the request could not be recorded' };
  }
  const text = `Team request ${record.request_id}: ${teamCreateSummary(params)} Authorized? reply oui/approved, always, or non/deny (team init --approve-as-owner-seat ${record.request_id} <oui|always|non>)`;
  const inbox = deliverToOwnerSeat(home, { kind: 'team-create-confirmation', request_id: record.request_id, params_sha256: record.params_sha256, text, summary: params, at: now.toISOString() });
  presentOwnerRequest(home);
  return { ok: true, record, inbox, text };
}

/** The record at `id`, or why it cannot be read; `team approvals details` shows what this returns. */
export function readTeamCreateRecord(home: string, id: string): TeamCreateRecord | string {
  if (!TEAM_CREATE_ID_PATTERN.test(id)) return `"${id}" is not a team request id`;
  try {
    const path = join(actionRequestsFolder(home), `${id}.json`);
    if (!lstatSync(path).isFile()) return `request ${id} is not a plain file`;
    const record = JSON.parse(readFileSync(path, 'utf8')) as TeamCreateRecord;
    if (record.request_id !== id || record.params?.kind !== 'team-create') return `request ${id} is not a team request`;
    if (teamCreateHash(record.params) !== record.params_sha256) return `request ${id}'s parameters do not match its hash`;
    return record;
  } catch {
    return `no team request ${id} can be read`;
  }
}

/** Whether the file at `path` holds a verified owner-seat answer bound to this request. */
function heldAnswer(home: string, path: string, id: string, paramsSha256: string, store: OwnerSeatKeyStore, now: Date): boolean {
  try {
    if (!lstatSync(path).isFile()) return false;
    const signed = JSON.parse(readFileSync(path, 'utf8')) as SignedOwnerAnswer;
    const verified = verifyOwnerAnswer(home, signed, store, now);
    return verified.ok && verified.answer.kind === 'team-create' && verified.answer.request_id === id && verified.answer.params_sha256 === paramsSha256;
  } catch {
    return false;
  }
}

/** Replaces a file whole through a fresh temporary file and a rename. */
function replaceFile(path: string, text: string): boolean {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  if (writeExclusive(temp, text) !== 'written') return false;
  try {
    renameSync(temp, path);
    return true;
  } catch {
    try { unlinkSync(temp); } catch {}
    return false;
  }
}

/** The owner seat answers one team request; `always` signs the scope (the parent folder).
 *  The record is read once: the card, the challenge and the signed answer are all drawn from that
 *  one read, and `expect` — the parameter hash the owner was shown — is held against it, so a
 *  request swapped between what was shown and what is signed signs nothing. */
export function approveTeamCreate(
  home: string,
  id: string,
  word: string,
  store: OwnerSeatKeyStore,
  now: Date = new Date(),
  via: { signer?: string; assertion?: { authenticator_data: string; client_data_json: string; signature: string }; expect?: string } = {},
): { ok: true; choice: 'once' | 'always' | 'deny'; ruleId?: string } | { ok: false; why: string } {
  const choice = answerChoiceOf(word);
  if (choice === null) return { ok: false, why: `"${word}" is not an answer: oui/approved/yes, always, or non/deny` };
  const record = readTeamCreateRecord(home, id);
  if (typeof record === 'string') return { ok: false, why: record };
  if (via.expect !== undefined && record.params_sha256 !== via.expect) return { ok: false, why: `request ${id} changed since it was shown; nothing was signed` };
  const deadline = answerDeadline(home, actionRequestsFolder(home), id, windowOf(record), store, now, TEAM_CREATE_TTL_MS);
  if (deadline <= now.getTime()) return { ok: false, why: `request ${id} expired at ${record.expires_at}` };
  const seat = readOwnerSeat(home);
  if (seat === null) return { ok: false, why: 'no owner seat is registered' };
  const answer: OwnerSeatAnswer = {
    kind: 'team-create', request_id: id, params_sha256: record.params_sha256, choice, team: seat.team, seat: 'owner', at: now.toISOString(),
    ...(choice === 'always' ? { scope: dirname(record.params.root) } : {}),
  };
  // The Touch ID prompt is the card, one line; the repository and request id stay in the record.
  const signed = signOwnerAnswer(home, answer, via.signer, store, cardPrompt(answerCard(teamCreateCard(record.params), choice)), via.assertion);
  if (!signed.ok) return signed;
  const text = `${JSON.stringify(signed.signed, null, 2)}\n`;
  const path = join(actionRequestsFolder(home), `${id}.seat-answer.json`);
  const written = writeExclusive(path, text);
  if (written === 'failed') return { ok: false, why: 'the answer could not be written' };
  // Only an answer that verifies and is bound to this request blocks this one; a file any
  // same-user process could have dropped there first is replaced.
  if (written === 'exists') {
    if (heldAnswer(home, path, id, record.params_sha256, store, now)) return { ok: false, why: `request ${id} was already answered` };
    if (!replaceFile(path, text)) return { ok: false, why: 'the answer could not be written' };
  }
  if (choice === 'always') {
    mkdirSync(actionApprovalsFolder(home), { recursive: true, mode: 0o700 });
    const rulePath = join(actionApprovalsFolder(home), `${id}.json`);
    const ruleWritten = writeExclusive(rulePath, text);
    const ruleHeld = ruleWritten === 'written' || (ruleWritten === 'exists' && (heldAnswer(home, rulePath, id, record.params_sha256, store, now) || replaceFile(rulePath, text)));
    if (!ruleHeld) return { ok: false, why: `the answer was recorded but the always rule ${id} could not be written; the request can still run once` };
    return { ok: true, choice, ruleId: id };
  }
  return { ok: true, choice };
}

/**
 * Presents one recorded team-create request through the local user-presence adapter
 * (`mac-keystore` signer behind Touch ID). Never executes `team init`. Reports confirmed
 * `touch-id` delivery only after `approveTeamCreate` signs the exact request hash and the
 * written `.seat-answer.json` verifies under the credential store.
 */
export function presentTeamCreateToOwnerSeat(
  home: string,
  requestId: string,
  store: OwnerSeatKeyStore,
  now: Date = new Date(),
): PresenceOutcome {
  const channel = LOCAL_PRESENCE_CHANNEL;
  const no = (why: string): PresenceOutcome => ({ delivered: false, approved: false, channel, why });
  if (ownerMachinePinned(home)) return no("this machine's owner signs on another machine");
  const seat = readOwnerSeat(home);
  if (seat === null) return no('no owner seat is registered');
  const accepted = acceptedSigners(home, seat, now);
  if ('why' in accepted) return no(accepted.why);
  const signer = seat.signers.find((s) => s.type === 'mac-keystore' && accepted.names.includes(s.name));
  if (signer === undefined) {
    return seat.signers.some((s) => s.type === 'mac-keystore')
      ? no('the Touch ID (mac-keystore) signer is not accepted by the owner-signers policy')
      : no('the owner seat has no Touch ID (mac-keystore) signer');
  }
  if (!store.available()) return no(`the ${store.name} adapter is not available here`);
  const record = readTeamCreateRecord(home, requestId);
  if (typeof record === 'string') return no(record);
  const prompt = cardPrompt(answerCard(teamCreateCard(record.params), 'once'));
  if (prompt.length > PROMPT_MAX) return no(`request ${requestId} does not fit the confirmation prompt; answer it on the owner page; nothing was signed`);
  const answered = approveTeamCreate(home, requestId, 'oui', store, now, { signer: signer.name, expect: record.params_sha256 });
  if (!answered.ok) return no(answered.why);
  const path = join(actionRequestsFolder(home), `${requestId}.seat-answer.json`);
  if (!heldAnswer(home, path, requestId, record.params_sha256, store, now)) {
    return no("the Touch ID answer did not verify as the owner seat's");
  }
  return { delivered: true, approved: true, channel, signer: signer.name };
}

export type TeamCreateRule = { rule_id: string; kind: 'team-create'; scope: string; signer: string; created: string };

/** Every `team-create` rule whose owner-signer signature verifies now and that is inside its approval-rule-ttl; others are ignored. */
export function listTeamCreateRules(home: string, store: OwnerSeatKeyStore, now: Date = new Date()): { rules: TeamCreateRule[]; ignored: string[] } {
  let names: string[];
  try {
    names = readdirSync(actionApprovalsFolder(home)).filter((n) => /^tc_[0-9a-f]{24}\.json$/.test(n)).sort();
  } catch {
    return { rules: [], ignored: [] };
  }
  const rules: TeamCreateRule[] = [];
  const ignored: string[] = [];
  for (const name of names) {
    const id = name.slice(0, -5);
    try {
      const signed = JSON.parse(readFileSync(join(actionApprovalsFolder(home), name), 'utf8')) as SignedOwnerAnswer;
      const verified = verifyOwnerAnswer(home, signed, store, now);
      const a = signed.owner_seat_answer;
      if (!verified.ok || a.kind !== 'team-create' || a.choice !== 'always' || typeof a.scope !== 'string' || a.request_id !== id) throw new Error('rule');
      const seat = readOwnerSeat(home);
      if (seat === null || approvalRuleExpired(home, seat.entity, a.at, now)) throw new Error('expired');
      rules.push({ rule_id: id, kind: 'team-create', scope: a.scope, signer: signed.signer, created: a.at });
    } catch {
      ignored.push(id);
    }
  }
  return { rules, ignored };
}

export function revokeTeamCreateRule(home: string, ruleId: string): { ok: true } | { ok: false; why: string } {
  if (!TEAM_CREATE_ID_PATTERN.test(ruleId)) return { ok: false, why: `"${ruleId}" is not a rule id` };
  try {
    unlinkSync(join(actionApprovalsFolder(home), `${ruleId}.json`));
    return { ok: true };
  } catch {
    return { ok: false, why: `no team-create rule ${ruleId}` };
  }
}

/**
 * Admits one `--execute`: the request is whole, for this repository, unexpired, and approved by a
 * verified owner-seat answer for exactly this id and hash, or by a verified `always` rule whose
 * scope holds the repository. Claims the request single-use and writes an audit entry.
 */
export function admitTeamCreate(home: string, id: string, root: string, store: OwnerSeatKeyStore, now: Date = new Date()): { ok: true; via: 'owner-seat' | 'rule' | 'policy' | 'security-profile'; ruleId?: string; signer: string } | { ok: false; why: string } {
  // Neither a local seat's answer, a standing rule, an approval mode nor a relaxed profile stands
  // in for the pinned owner seat.
  if (ownerMachinePinned(home)) return { ok: false, why: `this machine's owner seat is pinned from another machine, and request ${id} cannot be answered for it; record the creation again with team init --request` };
  const record = readTeamCreateRecord(home, id);
  if (typeof record === 'string') return { ok: false, why: record };
  if (record.params.root !== canonicalRoot(root)) return { ok: false, why: `request ${id} is for ${record.params.root}, not this repository` };
  const deadline = answerDeadline(home, actionRequestsFolder(home), id, windowOf(record), store, now, TEAM_CREATE_TTL_MS);
  if (deadline <= now.getTime()) return { ok: false, why: `request ${id} expired at ${record.expires_at}` };
  let via: 'owner-seat' | 'rule' | 'policy' | 'security-profile' | null = null;
  let ruleId: string | undefined;
  let signer = '';
  let answerText: string | null = null;
  try {
    answerText = readFileSync(join(actionRequestsFolder(home), `${id}.seat-answer.json`), 'utf8');
  } catch {}
  if (answerText !== null) {
    let signed: SignedOwnerAnswer;
    try {
      signed = JSON.parse(answerText);
    } catch {
      return { ok: false, why: `the owner-seat answer to ${id} is not whole JSON` };
    }
    const verified = verifyOwnerAnswer(home, signed, store, now);
    if (!verified.ok) return verified;
    const a = verified.answer;
    if (a.kind !== 'team-create' || a.request_id !== id || a.params_sha256 !== record.params_sha256) return { ok: false, why: `the owner-seat answer is not bound to request ${id} and its parameters` };
    if (!(Date.parse(a.at) <= answerDeadline(home, actionRequestsFolder(home), id, windowOf(record), store, now, TEAM_CREATE_TTL_MS))) return { ok: false, why: `the owner-seat answer to ${id} was given after the request expired` };
    if (a.choice === 'deny') return { ok: false, why: `the owner seat denied request ${id}` };
    via = 'owner-seat';
    signer = verified.signer.name;
  } else {
    const rule = listTeamCreateRules(home, store, now).rules.find((r) => dirname(record.params.root) === r.scope);
    const none = rule === undefined ? noApprovalFor(home, record.params.root, store, now) : undefined;
    if (rule !== undefined) {
      via = 'rule';
      ruleId = rule.rule_id;
      signer = rule.signer;
    } else if (none !== undefined) {
      via = 'policy';
      ruleId = none.mode_id;
      signer = none.signer;
    } else if (ruleRelaxed(home, 'team-create.owner-answer', store, { now, what: `team-create ${id} ${record.params.root}` })) {
      // The owner-signed security profile relaxes the per-request answer; the profile's own
      // signer is the authority recorded in the audit.
      const profile = readSecurityProfile(home, store, now);
      via = 'security-profile';
      signer = profile.source === 'record' ? profile.record.signer : '';
    } else {
      return { ok: false, why: `request ${id} has no verified owner-seat answer and no always rule covers it; the owner answers with team init --approve-as-owner-seat ${id} oui` };
    }
  }
  const used = writeExclusive(join(actionRequestsFolder(home), `${id}.used`), `${now.toISOString()}\n`);
  if (used !== 'written') return { ok: false, why: used === 'exists' ? `request ${id} was already used: an approval is single-use` : `request ${id} could not be claimed` };
  mkdirSync(actionAuditFolder(home), { recursive: true, mode: 0o700 });
  writeExclusive(join(actionAuditFolder(home), `${id}.json`), `${JSON.stringify({ request_id: id, kind: 'team-create', params: record.params, params_sha256: record.params_sha256, via, signer, ...(ruleId !== undefined ? { rule_id: ruleId } : {}), at: now.toISOString() }, null, 2)}\n`);
  return { ok: true, via, signer, ...(ruleId !== undefined ? { ruleId } : {}) };
}

// Approval mode, a policy per action kind: `per-action` (default: one signed answer per request),
// `always-rule` (a signed `always` answer covers a folder), or `none` (no answer at action time).
// `none` is itself an owner-signed record, signed once at setup by an accepted owner signer: the
// requester never writes it, and it only ever names `team-create`, an action that grants no
// authority. A grant, an owner-signers change or an approval-mode change can never be set to
// `none`, so no principal widens its own authority through it.

export const APPROVAL_MODES = ['none', 'always-rule', 'per-action'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
/** The only action kinds an approval mode of `none` may name. */
export const NO_APPROVAL_ACTIONS = ['team-create'] as const;
export const APPROVAL_MODE_ID_PATTERN = /^am_[0-9a-f]{24}$/;

export type ApprovalModeParams = { action: string; mode: ApprovalMode; scope: string };
export type ApprovalModeRecord = { mode_id: string; action: string; mode: ApprovalMode; scope: string; signer: string; created: string };

export function approvalModeHash(p: ApprovalModeParams): string {
  return createHash('sha256').update(JSON.stringify({ action: p.action, mode: p.mode, scope: p.scope }), 'utf8').digest('hex');
}

/** The owner signs one approval-mode record. Only `none` for `team-create` is stored; `per-action` and `always-rule` remove the `none` records of that scope. A call admitted by `team init` has passed the owner gate before this runs; a `none` replacement is signed and written before the records it replaces are removed, so a refusal or a signer failure leaves every existing record byte-identical. */
export function setApprovalMode(
  home: string,
  action: string,
  mode: string,
  scope: string,
  store: OwnerSeatKeyStore,
  now: Date = new Date(),
  via: { signer?: string; assertion?: { authenticator_data: string; client_data_json: string; signature: string } } = {},
): { ok: true; modeId?: string; revoked: string[] } | { ok: false; why: string } {
  if (!(APPROVAL_MODES as readonly string[]).includes(mode)) return { ok: false, why: `"${mode}" is not an approval mode: ${APPROVAL_MODES.join(', ')}` };
  if (!(NO_APPROVAL_ACTIONS as readonly string[]).includes(action)) return { ok: false, why: `approval mode applies to ${NO_APPROVAL_ACTIONS.join(', ')} only; "${action}" grants or widens authority and keeps per-action owner approval` };
  const seat = readOwnerSeat(home);
  if (seat === null) return { ok: false, why: 'no owner seat is registered: the owner runs team grant --add-owner-seat --team <team> --signer <name>' };
  const folder = canonicalRoot(scope);
  const replaced = listApprovalModes(home, store, now).modes.filter((r) => r.action === action && r.scope === folder).map((r) => r.mode_id);
  // Nothing replaces the record in these two modes; the caller was admitted before this call.
  if (mode !== 'none') return { ok: true, revoked: removeApprovalModes(home, replaced) };
  const params: ApprovalModeParams = { action, mode: 'none', scope: folder };
  const id = `am_${randomBytes(12).toString('hex')}`;
  const answer: OwnerSeatAnswer = { kind: 'approval-mode', request_id: id, params_sha256: approvalModeHash(params), choice: 'always', team: seat.team, seat: 'owner', at: now.toISOString(), scope: folder };
  const signed = signOwnerAnswer(home, answer, via.signer, store, `TeamCLI: no per-action approval for ${action} under ${folder}`, via.assertion);
  if (!signed.ok) return signed;
  mkdirSync(actionApprovalsFolder(home), { recursive: true, mode: 0o700 });
  if (writeExclusive(join(actionApprovalsFolder(home), `${id}.json`), `${JSON.stringify({ ...signed.signed, params }, null, 2)}\n`) !== 'written') return { ok: false, why: 'the approval mode could not be written' };
  // The replacement is signed and on disk; only now are the records it replaces removed.
  return { ok: true, modeId: id, revoked: removeApprovalModes(home, replaced) };
}

/** Unlinks the named approval-mode records and returns the ids actually removed. */
function removeApprovalModes(home: string, ids: readonly string[]): string[] {
  const removed: string[] = [];
  for (const id of ids) {
    try { unlinkSync(join(actionApprovalsFolder(home), `${id}.json`)); removed.push(id); } catch {}
  }
  return removed;
}

/** Every approval-mode record whose owner-signer signature verifies now and binds its parameters; others are ignored. */
export function listApprovalModes(home: string, store: OwnerSeatKeyStore, now: Date = new Date()): { modes: ApprovalModeRecord[]; ignored: string[] } {
  let names: string[];
  try {
    names = readdirSync(actionApprovalsFolder(home)).filter((n) => /^am_[0-9a-f]{24}\.json$/.test(n)).sort();
  } catch {
    return { modes: [], ignored: [] };
  }
  const modes: ApprovalModeRecord[] = [];
  const ignored: string[] = [];
  for (const name of names) {
    const id = name.slice(0, -5);
    try {
      const path = join(actionApprovalsFolder(home), name);
      if (!lstatSync(path).isFile()) throw new Error('kind');
      const file = JSON.parse(readFileSync(path, 'utf8')) as SignedOwnerAnswer & { params: ApprovalModeParams };
      const verified = verifyOwnerAnswer(home, file, store, now);
      const a = file.owner_seat_answer;
      const p = file.params;
      if (!verified.ok || a.kind !== 'approval-mode' || a.request_id !== id || a.choice !== 'always') throw new Error('sig');
      if (p === undefined || p.mode !== 'none' || !(NO_APPROVAL_ACTIONS as readonly string[]).includes(p.action) || p.scope !== a.scope || approvalModeHash(p) !== a.params_sha256) throw new Error('params');
      modes.push({ mode_id: id, action: p.action, mode: p.mode, scope: p.scope, signer: file.signer, created: a.at });
    } catch {
      ignored.push(id);
    }
  }
  return { modes, ignored };
}

function within(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
}

/** The verified `none` record for `team-create` whose scope holds this repository, if any. */
export function noApprovalFor(home: string, root: string, store: OwnerSeatKeyStore, now: Date = new Date()): ApprovalModeRecord | undefined {
  return listApprovalModes(home, store, now).modes.find((m) => m.action === 'team-create' && within(m.scope, root));
}

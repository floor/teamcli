import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Args } from '../args.ts';
import type { Io } from '../io.ts';
import { callerLabel, callerOf, isOwner, walkCaller } from '../caller.ts';
import { refuse, writeJson } from '../output/index.ts';
import { shellQuote } from '../profiles/profile.ts';
import { actionRequestsFolder } from './team-create.ts';
import { createOwnerActionRequest, admitOwnerAction, readOwnerActionRecord, OWNER_ACTION_ID_PATTERN } from './owner-action.ts';
import { ownerMachinePinned } from './owner-pin-path.ts';
import { ownerSeatHelperPath, systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from './owner-seat.ts';
import { chooseGrantExpiry } from './grant-duration.ts';
import { appendClientRevocation, clientPublicInput, withClientGrantLock } from './records.ts';
import { readExternalAlarmGrant } from './external-alarm-grant.ts';
import { externalAlarmGrantWords, externalAlarmTargetsProblem, externalAlarmTerms, externalAlarmTermsFromWords, writeExternalAlarmGrant, EXTERNAL_ALARM_ACTION } from './external-alarm-grant.ts';
import type { OwnerAnswerProof } from './pinned-grant.ts';

/** A separate form, never a default bundle, a master grant, or a development-mode lift. */
export function runExternalAlarmGrant(args: Args, io: Io, options: { home: string; now?: Date; ownerSeatStore?: OwnerSeatKeyStore }): number {
  const { home, now = new Date() } = options;
  const json = args.flags.has('json'), request = args.flags.has('request'), dry = args.flags.has('dry-run'), approval = args.values.approval;
  const fail = (why: string, invocation = false) => { refuse(io, json, 'grant', { id: invocation ? 'grant.invocation' : 'grant.refused', message: why, repair: null }); return invocation ? 2 : 1; };
  const known = ['client','entity','public-key','targets','kinds','max-text-bytes','expires','reason','approval'];
  if (args.error || args.rest.length || Object.keys(args.values).some(key => !known.includes(key))
    || [...args.flags].some(flag => !['external-alarm','request','dry-run','json'].includes(flag)) || (request && (dry || approval !== undefined))
    || (args.values.reason !== undefined && !request) || (approval !== undefined && !OWNER_ACTION_ID_PATTERN.test(approval))) return fail(args.error ?? 'external-alarm grants take only their own scope and one of --request or --approval', true);
  if (!args.values.client || !args.values.entity || !args.values['public-key'] || !args.values.targets || !args.values.kinds) return fail('--client, --entity, --public-key, --targets and --kinds are required', true);
  const key = clientPublicInput(args.values['public-key'], io.cwd); if (!key.ok) return fail(key.why);
  let proof: OwnerAnswerProof | undefined;
  if (approval !== undefined) {
    try {
      const record = readOwnerActionRecord(home, approval); if (typeof record === 'string') return fail(record);
      proof = { record, answer: JSON.parse(readFileSync(join(actionRequestsFolder(home), `${approval}.seat-answer.json`), 'utf8')) };
    } catch { return fail('the owner’s signed answer could not be read'); }
  }
  const prior = proof === undefined ? null : externalAlarmTermsFromWords(proof.record.params.words?.[EXTERNAL_ALARM_ACTION] ?? []);
  const expiry = chooseGrantExpiry({ home, kind: 'send', entity: args.values.entity, now,
    expires: args.values.expires ?? prior?.expires, allowNever: false, noun: 'external alarm grant' });
  if (!expiry.ok || expiry.expires === null) return fail(expiry.ok ? 'external alarm grants need an end date' : expiry.why);
  const terms = externalAlarmTerms({ clientId: args.values.client, entity: args.values.entity, ...key.key,
    targets: args.values.targets.split(','), kinds: args.values.kinds.split(','), maxTextBytes: Number(args.values['max-text-bytes'] ?? '240'), expires: expiry.expires });
  if (terms === null) return fail('invalid external alarm scope: distinct exact targets and kinds, and a 1–240 byte text ceiling are required', true);
  const targetProblem = externalAlarmTargetsProblem(home, terms); if (targetProblem) return fail(targetProblem);
  const words = externalAlarmGrantWords(terms), root = resolve(home);
  if (request) {
    const made = createOwnerActionRequest(home, { actions: [EXTERNAL_ALARM_ACTION], root, team: terms.entity, head: null,
      args: { [EXTERNAL_ALARM_ACTION]: words }, requestedBy: callerLabel(callerOf(io)), ...(args.values.reason ? { reason: args.values.reason } : {}) }, now);
    if (!made.ok) return fail(made.why);
    const rerun = ['team','grant','--client',terms.clientId,'--entity',terms.entity,'--public-key',resolve(io.cwd, args.values['public-key']),
      '--external-alarm','--targets',terms.targets.join(','),'--kinds',terms.kinds.join(','),'--max-text-bytes',String(terms.maxTextBytes),'--expires',terms.expires,'--approval',made.record.request_id].map(shellQuote).join(' ');
    if (json) writeJson(io, 'team.grant', { format: 1, status: 'requested', request_id: made.record.request_id, text: made.text, run: rerun });
    else io.stdout(`external alarm grant request ${made.record.request_id} recorded for the owner\n${made.text}\napply after approval: ${rerun}\nA pinned owner can answer through team approvals export, sign and answer.\n`);
    return 0;
  }
  if (approval !== undefined) {
    const admitted = admitOwnerAction(home, approval, { action: EXTERNAL_ALARM_ACTION, root, team: terms.entity, head: null, words, claim: !dry },
      options.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(home)), now);
    if (!admitted.ok || admitted.via === 'rule') return fail(admitted.ok ? 'an external alarm grant needs an exact single-use owner answer' : admitted.why);
  } else if (!isOwner(walkCaller(io)) || ownerMachinePinned(home)) {
    return fail('only the owner issues an external alarm grant; use --request and --approval for the owner’s signed answer');
  }
  const id = approval === undefined ? `cg_${randomBytes(12).toString('hex')}` : `cg_${approval.slice(3)}`;
  if (dry) { if (json) writeJson(io, 'team.grant', { format: 1, status: 'dry-run', dry_run: true, ops: ['external-alarm'], targets: terms.targets, kinds: terms.kinds, max_text_bytes: terms.maxTextBytes });
    else io.stdout('would issue an external-alarm-only grant with the exact listed targets and kinds\n'); return 0; }
  const result = withClientGrantLock(home, () => writeExternalAlarmGrant(home, terms, { now, id, proof }));
  if (!result.ok) return fail(result.why);
  if (json) writeJson(io, 'team.grant', { format: 1, status: 'updated', grant_id: id, grant_file: result.path, ops: ['external-alarm'], targets: terms.targets, kinds: terms.kinds, max_text_bytes: terms.maxTextBytes, expires: terms.expires });
  else io.stdout(`external alarm grant: ${id}\nops: external-alarm\ntargets: ${terms.targets.join(', ')}\nkinds: ${terms.kinds.join(', ')}\nmax text bytes: ${terms.maxTextBytes}\nexpires: ${terms.expires}\ngrant file: ${result.path}\n`);
  return 0;
}

/** The same exact-answer carried door narrows an external right; it never creates another op. */
export function runExternalAlarmRevoke(args: Args, io: Io, id: string, options: { home: string; now?: Date; ownerSeatStore?: OwnerSeatKeyStore }): number {
  const { home, now = new Date() } = options;
  const json = args.flags.has('json'), request = args.flags.has('request'), approval = args.values.approval;
  const fail = (why: string) => { refuse(io, json, 'revoke', { id: 'revoke.refused', message: why, repair: null }); return 1; };
  if (args.error || args.rest.length > 1 || Object.keys(args.values).some(key => !['client', 'reason', 'approval'].includes(key))
    || [...args.flags].some(flag => !['request','json'].includes(flag)) || request && approval !== undefined
    || !request && args.values.reason !== undefined || approval !== undefined && !OWNER_ACTION_ID_PATTERN.test(approval)) return fail('an external alarm revocation takes its id and one of --request or --approval');
  const read = readExternalAlarmGrant(home, id, now);
  if (!read.ok) return fail(read.why);
  const { grantId: _id, issued: _issued, vocabulary: _vocabulary, allowedOps: _ops, ...terms } = read.grant;
  const words = ['--external-alarm-revoke', id, JSON.stringify(terms)], root = resolve(home), team = terms.entity;
  if (request) {
    const made = createOwnerActionRequest(home, { actions: [EXTERNAL_ALARM_ACTION], root, team, head: null,
      args: { [EXTERNAL_ALARM_ACTION]: words }, requestedBy: callerLabel(callerOf(io)), ...(args.values.reason ? { reason: args.values.reason } : {}) }, now);
    if (!made.ok) return fail(made.why);
    if (json) writeJson(io, 'team.revoke', { format: 1, status: 'requested', request_id: made.record.request_id, text: made.text });
    else io.stdout(`external alarm revocation request ${made.record.request_id} recorded for the owner\n${made.text}\napply after approval: team revoke ${id} --approval ${made.record.request_id}\n`);
    return 0;
  }
  if (approval !== undefined) {
    const admitted = admitOwnerAction(home, approval, { action: EXTERNAL_ALARM_ACTION, root, team, head: null, words, claim: true },
      options.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(home)), now);
    if (!admitted.ok || admitted.via === 'rule') return fail(admitted.ok ? 'external alarm revocation needs an exact owner answer' : admitted.why);
  } else if (!isOwner(walkCaller(io)) || ownerMachinePinned(home)) return fail('only the owner revokes an external alarm grant; use --request and --approval for the owner’s signed answer');
  const result = appendClientRevocation(home, id, { now });
  if (!result.ok) return fail(result.why);
  if (json) writeJson(io, 'team.revoke', { format: 1, status: 'updated', grant_id: id, revocation_file: result.path });
  else io.stdout(`external alarm grant revoked: ${id}\nrevocation file: ${result.path}\n`);
  return 0;
}

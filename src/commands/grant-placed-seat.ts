import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Args } from '../args.ts';
import { ownerRequestDoor } from '../client/owner-action-step.ts';
import { readOwnerActionRecord, OWNER_ACTION_ID_PATTERN } from '../client/owner-action.ts';
import { pinnedGrantProblem, type OwnerAnswerProof } from '../client/pinned-grant.ts';
import { localPlacedGrantBinding } from '../client/mac-placed-grant.ts';
import { ownerStateRoots } from '../client/owner-state-roots.ts';
import { actionRequestsFolder } from '../client/team-create.ts';
import { placedGrantRoots } from '../grant.ts';
import type { Io } from '../io.ts';
import { plainLine } from '../launch/plain.ts';
import { refuse, writeJson } from '../output/index.ts';
import {
  isGrantExpiry, requestedSeatGrantOps, placedGrantWords, PLACED_SEAT_GRANT_ACTION, PLACED_SEAT_GRANT_OPS,
} from '../permissions/placed-seat-grant.ts';
import { placedGrantSubject, placedSeatGrantFolder, verifyPlacedGrant } from '../permissions/placed-seat-grant-runtime.ts';
import { createExclusive } from '../queue/durable.ts';

type Options = {
  home: string;
  now?: () => Date;
  subject?: typeof placedGrantSubject;
  canSpend?: typeof pinnedGrantProblem;
  roots?: typeof placedGrantRoots;
};

export function runPlacedSeatGrant(argv: string[], args: Args, io: Io, options: Options): number {
  const { home, now = () => new Date() } = options;
  const json = args.flags.has('json');
  const dry = args.flags.has('dry-run');
  const request = args.flags.has('request');
  const approval = args.values.approval;
  const fail = (id: 'grant.invocation' | 'grant.refused', message: string, exit: number): number => {
    refuse(io, json, 'grant', { id, message, repair: null });
    return exit;
  };
  const supported = new Set(['placed-seat', 'entity', 'ops', 'expires', 'reason', 'approval']);
  if (args.error !== undefined || args.rest.length > 0
    || Object.keys(args.values).some(key => !supported.has(key))
    || [...args.flags].some(flag => flag !== 'dry-run' && flag !== 'json' && flag !== 'request')
    || (request && (dry || approval !== undefined)) || (args.values.reason !== undefined && !request)) {
    return fail('grant.invocation', args.error ?? 'use --placed-seat <seat@team> --entity <entity> --ops <list|all> [--expires <ISO>] with --dry-run, --request or --approval <id>', 2);
  }
  const address = args.values['placed-seat'];
  const entity = args.values.entity;
  const ops = requestedSeatGrantOps(args.values.ops ?? '');
  const expires = args.values.expires ?? null;
  if (!address || !entity || ops === null || (expires !== null && (!isGrantExpiry(expires) || Date.parse(expires) <= now().getTime()))) {
    return fail('grant.invocation', `give a placed seat address, its entity, all or distinct ops (${PLACED_SEAT_GRANT_OPS.join(", ")}), and a future UTC expiry if needed`, 2);
  }
  if (approval !== undefined && !OWNER_ACTION_ID_PATTERN.test(approval)) {
    return fail('grant.invocation', 'give an owner-seat approval id', 2);
  }
  const shared = ownerStateRoots().shared != null;
  const local = shared ? null : localPlacedGrantBinding(home);
  const hostProblem = options.canSpend !== undefined ? options.canSpend(home) : shared ? pinnedGrantProblem(home)
    : local === null ? 'the administrator-owned Mac placed-seat pin is missing or belongs to another account' : null;
  if (hostProblem !== null) return fail('grant.refused', hostProblem, 1);
  const subject = (options.subject ?? placedGrantSubject)(home, entity, address);
  if (subject === null) return fail('grant.refused', 'the seat could not be proven live and placed in this entity on this machine', 1);
  const roots = (options.roots ?? placedGrantRoots)(home, entity);
  if (roots.length === 0) return fail('grant.refused', 'this entity declares no verified project roots on this machine', 1);
  const words = placedGrantWords({ subject, roots, ops, expires, ...(local === null ? {} : { local }) });
  if (dry && approval === undefined) {
    const summary = `would authorize ${plainLine(address)} (${subject.agent}, ${plainLine(subject.session)}/${plainLine(subject.pane)}) on this machine for ${entity}: ${ops.join(', ')}; ${expires ?? 'no expiry'}; roots ${roots.map(plainLine).join(', ')}`;
    if (json) writeJson(io, 'team.grant', {
      format: 1, dry_run: true, status: 'dry-run', action_summary: summary,
      target: address, project: address.split('@')[1]!, session: subject.session, subject, ops, scope: roots, expires,
    });
    else io.stdout(`grant: ${summary}\n`);
    return 0;
  }
  if (!request && approval === undefined) return fail('grant.invocation', 'use --request to ask the owner or --approval to apply an answered request', 2);
  const id = approval === undefined ? null : `sg_${approval.slice(3)}`;
  let proof: OwnerAnswerProof | null = null;
  if (approval !== undefined) {
    try {
      const record = readOwnerActionRecord(home, approval);
      if (typeof record !== 'string') {
        proof = { record, answer: JSON.parse(readFileSync(join(actionRequestsFolder(home), `${approval}.seat-answer.json`), 'utf8')) };
      }
    } catch { /* the owner door below names the refusal */ }
  }
  const alreadySpent = id !== null && proof !== null ? verifyPlacedGrant(home, id, proof, now()) : null;
  // A retry can recover a spent owner decision if interrupted before the grant file became durable.
  const same = alreadySpent !== null && JSON.stringify(placedGrantWords(alreadySpent)) === JSON.stringify(words);
  // A Mac grant's protected signer already approved these exact terms. Unlike a server
  // helper ledger, an account's local used marker cannot extend its publishing window.
  const mayRecover = same && (shared || (proof !== null && Date.parse(proof.record.expires_at ?? '') > now().getTime()));
  if (!mayRecover) {
    const step = ownerRequestDoor('grant', PLACED_SEAT_GRANT_ACTION, argv,
      { request, approval, dry, json, ...(args.values.reason === undefined ? {} : { reason: args.values.reason }) },
      io, { home, now }, { root: resolve(home), team: entity, head: null, words,
        rerun: ['--placed-seat', address, '--entity', entity, '--ops', ops.join(','), ...(expires === null ? [] : ['--expires', expires])] });
    if (step.kind === 'requested') return 0;
    if (step.kind !== 'admitted') return 1;
  }
  if (dry) return 0;
  if (id === null || proof === null || verifyPlacedGrant(home, id, proof, now()) === null) {
    return fail('grant.refused', 'the owner’s approval could not be verified against this machine’s grant authority', 1);
  }
  const path = join(placedSeatGrantFolder(home), `${id}.json`);
  const result = createExclusive(path, `${JSON.stringify(proof)}\n`);
  if (result === 'failed') return fail('grant.refused', 'the grant record could not be written durably; retry the same approval', 1);
  if (result === 'exists') {
    try {
      if (verifyPlacedGrant(home, id, JSON.parse(readFileSync(path, 'utf8')), now()) === null) throw new Error('unverified');
    } catch {
      return fail('grant.refused', 'the existing grant record could not be verified', 1);
    }
  }
  const summary = `placed-seat grant ${id} issued to ${plainLine(address)} for ${entity}: ${ops.join(', ')}`;
  if (json) writeJson(io, 'team.grant', {
    format: 1, dry_run: false, status: 'updated', action_summary: summary, target: address,
    project: address.split('@')[1]!, session: subject.session, grant_id: id, subject, ops, scope: roots, expires,
  });
  else io.stdout(`${summary}\n`);
  return 0;
}

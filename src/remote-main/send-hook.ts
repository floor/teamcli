// `team send` across the entity's machines, asked before the ordinary send resolves a
// `<seat>@<team>` that no team of this machine answers:
//
//   - on the machine the entity's main orchestrator runs on, the placed main orchestrator's send
//     to a team of another machine of the entity goes over ssh (src/remote-main/route.ts);
//   - on a machine whose record names a main orchestrator elsewhere, a team lead's send to that
//     orchestrator (`<seat>@<team>` as the record names it, or `lead@<team>` /
//     `orchestrator@<entity>`) is kept in the main orchestrator outbox, which the orchestrator's
//     machine pulls (src/remote-main/outbox.ts).
//
// Null for every other send: it goes on exactly as before, and is refused as before.
import { callerOf, describeCaller } from '../caller.ts';
import { hostedFallbackPoint, hostedRequest } from '../host/request-scope.ts';
import { systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from '../client/owner-seat.ts';
import type { Io } from '../io.ts';
import { refuse } from '../output/index.ts';
import { placedCallerTeam } from '../registry/binding.ts';
import { findTeams, findTeamsByPreviousName } from '../registry/teams.ts';
import { parseSpec, type ParsedSpec } from '../send/resolve.ts';
import { queueMainMessage } from './outbox.ts';
import type { LeadSignerClient } from './lead-signer.ts';
import { localLeadSigner } from './lead-client.ts';
import { verifyRemoteMain } from './record.ts';
import { knownRemoteTeams, LEAD_ROUTE_NOT_CONFIGURED, realRemoteMainRun, remoteRouteOf, remoteSendArgs, reportRemote, type RemoteMainRun } from './route.ts';

export type CrossMachineSend = {
  io: Io;
  home: string;
  now: Date;
  spec: string;
  words: readonly string[];
  subject?: string;
  json: boolean;
  /** Set when the line asks for what a send across machines does not carry yet. */
  unsupported: string | null;
  ownerSeatStore?: OwnerSeatKeyStore;
  remoteRun?: RemoteMainRun;
  leadSigner?: LeadSignerClient | null;
};

function outsideLocalRegistry(home: string, spec: string, now: Date): Extract<ParsedSpec, { kind: 'at' }> | null {
  const parsed = parseSpec(spec);
  if ('error' in parsed || parsed.kind !== 'at') return null;
  try {
    if (findTeams(home, parsed.scope).length > 0 || findTeamsByPreviousName(home, parsed.scope, now).length > 0) return null;
  } catch {
    return null;
  }
  return parsed;
}

/** Before the lead gate can write its audit, hand a possible remote send back to the caller.
 *  The caller still resolves the route and proves its authority through the usual send path. */
export function handBackRemoteSend(home: string, spec: string, now: () => Date): void {
  if (hostedRequest() !== null && outsideLocalRegistry(home, spec, now()) !== null) {
    hostedFallbackPoint('a send outside the local team registry runs in the caller’s own process');
  }
}

export async function crossMachineSend(input: CrossMachineSend): Promise<number | null> {
  const { io, home, now, spec } = input;
  const parsed = outsideLocalRegistry(home, spec, now);
  if (parsed === null) return null;
  const route = remoteRouteOf(home, io, spec, now);
  if (route !== null) {
    // The ssh runs in the caller's own process, with its own ssh agent: never in the warm host.
    hostedFallbackPoint('a send to another machine of the entity runs over the caller\'s own ssh');
    if ('refused' in route) return refused(io, input.json, route.refused);
    if (input.unsupported !== null) return refused(io, input.json, `${spec} is on machine ${route.node}: ${input.unsupported}; nothing was sent`);
    const body = input.words.join(' ');
    const ran = (input.remoteRun ?? realRemoteMainRun)(route.target, remoteSendArgs(route.main, spec, { ...(input.subject === undefined ? {} : { subject: input.subject }), json: input.json }), body);
    return reportRemote(io, 'send', route.node, ran);
  }
  const legacy = toMainOutbox(input, parsed.target, parsed.scope);
  if (legacy !== null) return legacy;
  const signer = input.leadSigner === undefined ? localLeadSigner(home) : input.leadSigner;
  const placed = placedCallerTeam(home, io);
  if (placed === null || placed.entity === null) return null;
  const caller = callerOf(io, placed.session);
  const leads = placed.roster.filter((entry) => entry.leads === true);
  const isLead = caller.kind === 'seat' && leads.length === 1 && caller.name === leads[0]?.seat;
  if (signer == null) {
    return isLead && knownRemoteTeams(home, placed.entity, now).has(parsed.scope)
      ? refused(io, input.json, `${spec}: ${LEAD_ROUTE_NOT_CONFIGURED}; nothing was sent`)
      : null;
  }
  if (!isLead) {
    return refused(io, input.json, `${spec}: only a placed team lead can send across machines`);
  }
  if (input.unsupported !== null) return refused(io, input.json, input.unsupported);
  hostedFallbackPoint('a lead send to another machine is queued by its host signer');
  const queued = await signer({
    kind: 'send', to: spec, body: input.words.join(' '),
    ...(input.subject === undefined ? {} : { subject: input.subject }),
  });
  if (!queued.ok) return refused(io, input.json, queued.why);
  const to = `${queued.to.seat}@${queued.to.team}`;
  if (input.json) io.stdout(`${JSON.stringify({ format: 1, status: 'queued', id: queued.id, to, machine: queued.to.machine })}\n`);
  else io.stdout(`team send: queued for ${to} on ${queued.to.machine} (message ${queued.id})\n`);
  // exit: send.main-outbox-queued
  return 0;
}

/** A team lead of this machine writing to the entity's main orchestrator of another machine. */
function toMainOutbox(input: CrossMachineSend, target: string, scope: string): number | null {
  const { io, home, now, spec } = input;
  const placed = placedCallerTeam(home, io);
  if (placed === null || placed.entity === null) return null;
  const record = verifyRemoteMain(home, placed.entity, input.ownerSeatStore ?? systemOwnerSeatKeyStore(), now);
  if (!record.ok) return null;
  const claim = record.claim;
  const names = (target === claim.seat && scope === claim.team)
    || ((target === 'lead' || target === 'orchestrator') && (scope === claim.team || scope === claim.entity));
  if (!names) return null;
  hostedFallbackPoint('a send to the main orchestrator of another machine is kept in its outbox by the caller\'s own process');
  if (input.unsupported !== null) return refused(io, input.json, `${spec} is the main orchestrator on machine ${claim.fromMachine}: ${input.unsupported}; nothing was sent`);
  const caller = callerOf(io, placed.session);
  const lead = placed.roster.find((entry) => entry.leads === true)?.seat;
  if (caller.kind !== 'seat' || lead === undefined || caller.name !== lead) {
    return refused(io, input.json, `${spec} is the entity's main orchestrator on machine ${claim.fromMachine}: a team's lead writes to it, and any seat answers it with team reply; this call is ${describeCaller(caller)}; nothing was sent`);
  }
  const queued = queueMainMessage(home, {
    entity: claim.entity, seat: caller.name, project: placed.project, body: input.words.join(' '), at: now.toISOString(),
    ...(input.subject === undefined || input.subject === '' ? {} : { subject: input.subject }),
  });
  if (!queued.ok) return refused(io, input.json, `${queued.why}; nothing was sent`);
  const line = `queued for ${claim.seat}@${claim.team} on ${claim.fromMachine} in the main orchestrator outbox (message ${queued.id}); that machine's alarm pull delivers it`;
  if (input.json) io.stdout(`${JSON.stringify({ format: 1, status: 'queued', id: queued.id, to: `${claim.seat}@${claim.team}`, machine: claim.fromMachine })}\n`);
  else io.stdout(`team send: ${line}\n`);
  // exit: send.main-outbox-queued
  return 0;
}

function refused(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'send', { id: 'send.cross-machine-refused', message, repair: null });
  // exit: send.cross-machine-refused
  return 1;
}

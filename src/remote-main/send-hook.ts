import { defaultMachineName } from '../client/owner-pin.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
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
import { readTeamConfigForMail } from '../file/team-config.ts';
import { refuse } from '../output/index.ts';
import { placedCallerTeam, teamBinding } from '../registry/binding.ts';
import { teamIdOf } from '../registry/teams.ts';
import { sameEntityAcrossTeams } from '../send/admit.ts';
import { crossTeamsFor } from '../send/cross-teams.ts';
import { parseSpec, type ParsedSpec } from '../send/resolve.ts';
import { queueMainMessage } from './outbox.ts';
import type { LeadSignerClient } from './lead-signer.ts';
import { localLeadSigner } from './lead-client.ts';
import { verifyRemoteMain, type RemoteMainClaim } from './record.ts';
import { hasRunningLocalTeam, readRemoteTeams, machineAddressAmbiguity, LEAD_ROUTE_NOT_CONFIGURED, realRemoteMainRun, remoteRouteOf, remoteSendArgs, reportRemote, type RemoteMainRun } from './route.ts';

export type CrossMachineSend = {
  io: Io;
  home: string;
  now: Date;
  spec: string;
  words: readonly string[];
  subject?: string;
  json: boolean;
  dryRun?: boolean;
  /** Set when the line asks for what a send across machines does not carry yet. */
  unsupported: string | null;
  ownerSeatStore?: OwnerSeatKeyStore;
  remoteRun?: RemoteMainRun;
  leadSigner?: LeadSignerClient | null;
};

export function outsideLocalRegistry(home: string, spec: string, now: Date): Extract<ParsedSpec, { kind: 'at' }> | null {
  const parsed = parseSpec(spec);
  if ('error' in parsed || parsed.kind !== 'at' || parsed.node === defaultMachineName()) return null;
  if (parsed.node !== undefined) return parsed;
  try {
    if (hasRunningLocalTeam(home, parsed.scope, now)) return null;
  } catch {
    return null;
  }
  return parsed;
}

/** Transport authority does not reopen a source seat's explicit crossing closure. Read only
 * its placed home chain, using the same signed reader and default as ordinary entity sends. */
function crossingProblem(home: string, io: Io, now: Date): string | null {
  try {
    const placed = placedCallerTeam(home, io);
    if (placed === null || placed.entity === null) return 'the sending team placement cannot be verified';
    const caller = callerOf(io, placed.session);
    if (caller.kind !== 'seat') return 'only a placed seat can send across machines';
    const roster = placed.roster.filter((entry) => entry.seat === caller.name);
    if (roster.length !== 1) return 'the sending seat has no unique home roster entry';
    const loaded = readTeamConfigForMail(placed.root, { home });
    if (!loaded.ok || loaded.root !== placed.root || loaded.team.project !== placed.project
      || loaded.team.entity !== placed.entity || loaded.team.session !== placed.session
      || !loaded.team.seats.some((seat) => seat.name === caller.name)) return 'the sending team declaration cannot be verified';
    const id = placed.id ?? teamIdOf(placed.root);
    const chain = crossTeamsFor(home, loaded.team, id, { id: roster[0]!.agent, reach: { team: id, seat: caller.name } }, now);
    if (!chain.ok) return `the sender's seats-cross-teams policy could not be verified: ${chain.why}`;
    return sameEntityAcrossTeams(chain.declared) ? null : 'the sender\'s seats-cross-teams policy closes cross-team sends';
  } catch {
    return 'the sender\'s seats-cross-teams policy could not be verified';
  }
}

/** Before the lead gate can write its audit, hand a possible remote send back to the caller.
 *  The caller still resolves the route and proves its authority through the usual send path. */
export function handBackRemoteSend(home: string, spec: string, _now: () => Date): void {
  const parsed = parseSpec(spec);
  // The caller must also check local/peer name collisions before any hosted owner door.
  if (hostedRequest() !== null && !('error' in parsed) && parsed.kind === 'at' && parsed.node !== defaultMachineName()) {
    hostedFallbackPoint('a send outside the local team registry runs in the caller’s own process');
  }
}

export async function crossMachineSend(input: CrossMachineSend): Promise<number | null> {
  const { io, home, now, spec } = input;
  const parsed = parseSpec(spec);
  if ('error' in parsed) return spec.includes('@') ? refused(io, input.json, parsed.error) : null;
  if (parsed.kind !== 'at' || parsed.node === defaultMachineName()) return null;
  const route = remoteRouteOf(home, io, spec, now);
  if (route !== null) {
    // The ssh runs in the caller's own process, with its own ssh agent: never in the warm host.
    hostedFallbackPoint('a send to another machine of the entity runs over the caller\'s own ssh');
    if ('refused' in route) return refused(io, input.json, route.refused);
    const closed = crossingProblem(home, io, now);
    if (closed !== null) return refused(io, input.json, `${closed}; nothing was sent`);
    if (input.unsupported !== null) return refused(io, input.json, `${spec} is on machine ${route.node}: ${input.unsupported}; nothing was sent`);
    const body = input.words.join(' ');
    const ran = (input.remoteRun ?? realRemoteMainRun)(route.target, remoteSendArgs(route.main, spec, { ...(input.subject === undefined ? {} : { subject: input.subject }), dryRun: input.dryRun === true, json: input.json }), body);
    return reportRemote(io, 'send', route.node, ran);
  }
  let local: boolean;
  try { local = parsed.node === undefined && hasRunningLocalTeam(home, parsed.scope, now); }
  catch { return refused(io, input.json, `${spec}: the local registry cannot be read; nothing was sent`); }
  const placed = placedCallerTeam(home, io);
  const caller = placed === null ? null : callerOf(io, placed.session);
  const leads = placed?.roster.filter(entry => entry.leads === true) ?? [];
  const isLead = caller?.kind === 'seat' && leads.length === 1 && caller.name === leads[0]?.seat;
  // Ordinary local seats retain local resolution; a machine selector grants them no route.
  if (local && !isLead) return null;
  const mainOutbox = mainOutboxRoute(input, parsed);
  if (mainOutbox !== null && (!local || !('refused' in mainOutbox))) {
    if ('refused' in mainOutbox) return refused(io, input.json, `${mainOutbox.refused}; nothing was sent`);
    if (local) return refused(io, input.json,
      machineAddressAmbiguity(parsed.target, parsed.scope, [defaultMachineName(), mainOutbox.claim.fromMachine]).refused);
    // The caller's process supplies placement; the send host has no standing of its own.
    hostedFallbackPoint('a send to the main orchestrator of another machine is kept in its outbox by the caller\'s own process');
    const closed = crossingProblem(home, io, now);
    if (closed !== null) return refused(io, input.json, `${closed}; nothing was sent`);
    if (input.dryRun === true) return refused(io, input.json, 'a send across machines has no dry run; nothing was sent');
    return toMainOutbox(input, mainOutbox);
  }
  if (placed === null || placed.entity === null) return parsed.node === undefined ? null
    : refused(io, input.json, `${spec}: no placed entity route admits that machine; nothing was sent`);
  const peers = resolveAlarmSources(home, placed.entity, now);
  const peerNodes = peers.ok ? peers.nodes.map(one => one.node) : [];
  if (parsed.node !== undefined && !peerNodes.includes(parsed.node)) {
    // The existing signed main record also identifies the sole host-signer peer on a
    // receiving machine. It is checked before invoking the signer, never inferred from input.
    const record = verifyRemoteMain(home, placed.entity, input.ownerSeatStore ?? systemOwnerSeatKeyStore(), now);
    if (!record.ok || record.claim.fromMachine !== parsed.node) return refused(io, input.json,
      `${spec}: machine ${parsed.node} has no admitted route for entity ${placed.entity}; nothing was sent`);
  }
  const signer = input.leadSigner === undefined ? localLeadSigner(home) : input.leadSigner;
  const holding = peerNodes.filter(node => readRemoteTeams(home, node, placed.entity!)?.includes(parsed.scope));
  if (local) return signer == null || holding.length === 0 ? null : refused(io, input.json,
    machineAddressAmbiguity(parsed.target, parsed.scope, [defaultMachineName(), ...holding]).refused);
  if (signer == null) {
    return parsed.node !== undefined || (isLead && holding.length > 0)
      ? refused(io, input.json, `${spec}: ${LEAD_ROUTE_NOT_CONFIGURED}; nothing was sent`) : null;
  }
  if (!isLead) {
    return refused(io, input.json, `${spec}: only a placed team lead can send across machines`);
  }
  const closed = crossingProblem(home, io, now);
  if (closed !== null) return refused(io, input.json, `${closed}; nothing was sent`);
  if (input.unsupported !== null) return refused(io, input.json, input.unsupported);
  if (input.dryRun === true) return refused(io, input.json, 'a send across machines has no dry run');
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

export const MAIN_OUTBOX_RULE = 'a placed team lead sending to the owner-authorized remote main orchestrator';

type MainOutboxRoute = {
  claim: RemoteMainClaim;
  from: { seat: string; agent: string; project: string; root: string; session: string };
};

/** Resolve the signed outbox route for a qualified address the local registry did not answer.
 *  A checkout identifies the entity for a refusal only. Sending requires a placed lead. */
export function mainOutboxRoute(
  { io, home, now, spec, ownerSeatStore }: Pick<CrossMachineSend, 'io' | 'home' | 'now' | 'spec' | 'ownerSeatStore'>,
  { target, scope, node }: Extract<ParsedSpec, { kind: 'at' }>,
): MainOutboxRoute | { refused: string } | null {
  const alias = target === 'lead' || target === 'orchestrator';
  const placed = placedCallerTeam(home, io);
  if (placed === null) {
    if (!alias) return null;
    const binding = teamBinding(home, io.cwd);
    return binding.kind === 'bound' && binding.team.entity === scope
      ? { refused: `${spec}: only a placed team lead can send to the remote main orchestrator` }
      : null;
  }
  if (placed.entity === null) return null;
  const entityAlias = alias && scope === placed.entity;
  const record = verifyRemoteMain(home, placed.entity, ownerSeatStore ?? systemOwnerSeatKeyStore(), now);
  if (!record.ok) return entityAlias ? { refused: `${spec}: ${record.why}` } : null;
  const claim = record.claim;
  const names = (target === claim.seat && scope === claim.team)
    || (alias && (scope === claim.team || scope === claim.entity));
  if (!names) return null;
  if (node !== undefined && node !== claim.fromMachine) return { refused: `${spec}: the signed main route names machine ${claim.fromMachine}, not ${node}` };
  const caller = callerOf(io, placed.session);
  const leads = placed.roster.filter((entry) => entry.leads === true);
  const lead = leads.length === 1 ? leads[0] : undefined;
  if (caller.kind !== 'seat' || lead === undefined || caller.name !== lead.seat) {
    return { refused: `${spec} is the entity's main orchestrator on machine ${claim.fromMachine}: a team's lead writes to it, and any seat answers it with team reply; this call is ${describeCaller(caller)}` };
  }
  return { claim, from: { seat: caller.name, agent: lead.agent, project: placed.project, root: placed.root, session: placed.session } };
}

function toMainOutbox(input: CrossMachineSend, { claim, from }: MainOutboxRoute): number {
  const { io, home, now, spec } = input;
  if (input.unsupported !== null) return refused(io, input.json, `${spec} is the main orchestrator on machine ${claim.fromMachine}: ${input.unsupported}; nothing was sent`);
  const queued = queueMainMessage(home, {
    entity: claim.entity, seat: from.seat, project: from.project, body: input.words.join(' '), at: now.toISOString(),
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

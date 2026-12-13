import { join } from 'node:path';
import { announceArrival, stageSendRecord, walkReplyDelivery, type SendHost } from '../commands/send.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import type { Io } from '../io.ts';
import { createExclusive } from '../queue/durable.ts';
import { cycleBuildRefusalMessage, cycleSendBlockedKind, logCycleRefusal } from '../policy/cycle-gate.ts';
import { teamCyclePhase } from '../policy/cycle.ts';
import { seatDropDir } from '../queue/mail-tree.ts';
import { findTeams, teamIdOf } from '../registry/teams.ts';
import { defaultNaming } from '../send/names.ts';
import type { RecordPayload } from '../send/record.ts';
import { verifyLeadEnvelope, type LeadReceiver } from './lead.ts';
import { leadInboxId, leadOriginPath, readLeadOrigin, REMOTE_LEAD_RULE } from './lead-origin.ts';

/** Imports one envelope on the signed route. The receiving registry and live declaration must
 * agree on a single lead. No fallback to a main seat, nickname, or other team's matching name. */
export async function deliverLeadMessage(input: {
  packet: unknown;
  route: LeadReceiver;
  io: Io;
  host: SendHost;
}): Promise<{ ok: true; id: string; remoteId: string; existing: boolean } | { ok: false; why: string }> {
  const { host, route, io } = input;
  const verified = verifyLeadEnvelope(input.packet, route);
  if (!verified.ok) return verified;
  const p = verified.message.payload;
  try {
    const teams = findTeams(host.home, p.to.team).filter((entry) => entry.project === p.to.team
      && entry.entity === p.entity && entry.lifecycle === 'running');
    const team = teams.length === 1 ? teams[0] : undefined;
    const lead = team?.roster.filter((entry) => entry.leads === true);
    if (team === undefined || lead?.length !== 1 || lead[0]?.seat !== p.to.seat) {
      return { ok: false, why: 'the signed target is not a registered lead of this entity here' };
    }
    const loaded = readTeamConfigForMail(team.root, { home: host.home });
    const seat = loaded.ok && loaded.root === team.root && loaded.team.session === team.session
      && loaded.team.entity === p.entity && loaded.team.project === p.to.team && loaded.team.orchestrator === p.to.seat
      ? loaded.team.seats.find((row) => row.name === p.to.seat && !row.stopped) : undefined;
    if (!loaded.ok || seat === undefined) return { ok: false, why: 'the receiving lead declaration could not be verified' };
    const from = `${p.seat}@${p.project} (${p.machine})`;
    const blockedKind = cycleSendBlockedKind(lead[0].role, p.body);
    if (blockedKind !== null && teamCyclePhase(host.home, team.root, host.now(), loaded.team) === 'build') {
      logCycleRefusal(join(team.root, '.agents'), 'send', seat.name, from, host.now(), blockedKind);
      return { ok: false, why: cycleBuildRefusalMessage(team.project, blockedKind) };
    }
    const id = leadInboxId(p.machine, p.id);
    const made = createExclusive(leadOriginPath(host.home, id), `${JSON.stringify(verified.message)}\n`);
    if (made !== 'created' && (made !== 'exists' || readLeadOrigin(host.home, id, route)?.signature !== verified.message.signature)) {
      return { ok: false, why: 'the signed return route could not be stored under its id' };
    }
    const payload: RecordPayload = {
      kind: 'message', id, to: seat.name, to_id: lead[0].agent, root: team.root, session: team.session,
      from, from_id: null, at: p.at, body: p.body, rule: REMOTE_LEAD_RULE, thread: p.thread,
      ...(p.subject === undefined ? {} : { subject: p.subject }),
      ...(p.in_reply_to === undefined ? {} : { in_reply_to: p.in_reply_to }),
    };
    const written = await stageSendRecord(seatDropDir(team.root, team.session, seat.name), payload, host.home, host.now, team.project);
    if (!written.ok) return { ok: false, why: written.reason };
    if (written.existing !== true) {
      await announceArrival(payload);
      try {
        await walkReplyDelivery({
          io, host, dir: join(team.root, '.agents'), root: team.root, session: team.session,
          project: team.project, seat: seat.name, cli: seat.cli, payload, naming: defaultNaming(),
          file: loaded.team, sender: { teamId: p.project, project: p.project }, address: null, who: from,
          recipient: { agentId: lead[0].agent, teamId: teamIdOf(team.root) },
        });
      } catch {
        // The arrival and durable copy stand even if a wake leg failed.
      }
    }
    return { ok: true, id, remoteId: p.id, existing: written.existing === true };
  } catch {
    return { ok: false, why: 'the addressed lead message could not be imported' };
  }
}

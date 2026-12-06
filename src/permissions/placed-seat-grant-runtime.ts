import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { callerOf } from '../caller.ts';
import { pinnedRevocationProblem, verifiedPinnedGrantRequest, type OwnerAnswerProof } from '../client/pinned-grant.ts';
import { localPlacedGrantBinding, verifyMacPlacedGrantRequest } from '../client/mac-placed-grant.ts';
import { ownerStateRoots } from '../client/owner-state-roots.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import { declaredGrantPathAllowed } from '../grant.ts';
import { agentList, paneProcesses } from '../herdr.ts';
import type { Io } from '../io.ts';
import { processStartOf } from '../launch/codex-endpoint.ts';
import { getAgent } from '../registry/agents.ts';
import { readTeams, type TeamRecord } from '../registry/teams.ts';
import { readState } from '../state.ts';
import {
  grantTermsLive, matchesPlacedSeat, parsePlacedGrantWords, PLACED_SEAT_GRANT_ACTION, PLACED_SEAT_GRANT_ID,
  type PlacedGrantTerms, type PlacedSeatGrantOp, type PlacedSeatIdentity,
} from './placed-seat-grant.ts';

export const placedSeatGrantFolder = (home: string): string => join(home, '.config', 'team', 'placed-seat-grants');

type LiveSources = {
  agents: typeof agentList;
  processes: typeof paneProcesses;
  start: typeof processStartOf;
};

const live: LiveSources = { agents: agentList, processes: paneProcesses, start: processStartOf };

function currentSeat(home: string, team: TeamRecord, seat: string, sources: LiveSources): PlacedSeatIdentity | null {
  if (!team.id || !team.entity || team.lifecycle !== 'running') return null;
  const entries = team.roster.filter(row => row.seat === seat);
  if (entries.length !== 1) return null;
  const agent = getAgent(home, entries[0]!.agent);
  const reach = agent?.reach;
  if (agent?.lifecycle !== 'running' || !reach?.pane || reach.team !== team.id || reach.session !== team.session || reach.seat !== seat) return null;
  const loaded = readTeamConfigForMail(team.root, { home });
  if (!loaded.ok || loaded.root !== team.root || loaded.team.session !== team.session || loaded.team.entity !== team.entity
    || !loaded.team.seats.some(entry => entry.name === seat && !entry.human && !entry.stopped)) return null;
  const held = readState(dirname(loaded.path)).sessions[team.session]?.seats[seat];
  if (held?.stage !== 'ready' || held.pane !== reach.pane || held.waiting || held.launch_attempt) return null;
  const launch = held.launched;
  const pid = launch?.cli_anchor ?? (launch?.cli.length === 1 ? launch.cli[0] : undefined);
  const expected = pid === undefined ? undefined : launch?.cli_start?.[launch.cli.indexOf(pid)];
  if (pid === undefined || expected === undefined || sources.start(pid) !== expected) return null;
  const pane = sources.processes(held.pane, team.session);
  if (pane === null || pane.shell !== launch?.shell || !pane.foreground.includes(pid) || held.pane_shell_start === undefined
    || sources.start(pane.shell) !== held.pane_shell_start) return null;
  const matches = sources.agents(team.session)?.filter(entry => entry.pane === held.pane || entry.name === seat);
  if (matches?.length !== 1 || matches[0]?.name !== seat || matches[0].pane !== held.pane) return null;
  return { entity: team.entity, team: team.id, agent: agent.id, session: team.session, pane: held.pane, seat,
    process: { pid, started: expected } };
}

export function placedGrantSubject(home: string, entity: string, address: string, sources: LiveSources = live): PlacedSeatIdentity | null {
  const fields = address.split('@');
  if (fields.length !== 2 || !fields[0] || !fields[1]) return null;
  const [seat, selector] = fields as [string, string];
  try {
    const matches = Object.values(readTeams(home)).filter(team =>
      team.entity === entity && [team.id, team.session, team.project].includes(selector));
    return matches.length === 1 ? currentSeat(home, matches[0]!, seat, sources) : null;
  } catch {
    return null;
  }
}

export function verifyPlacedGrant(
  home: string, id: string, proof: OwnerAnswerProof, now: Date,
): PlacedGrantTerms | null {
  if (!PLACED_SEAT_GRANT_ID.test(id)) return null;
  const shared = ownerStateRoots().shared != null;
  if (shared && pinnedRevocationProblem(home, id) !== null) return null;
  const record = shared ? verifiedPinnedGrantRequest(home, proof, PLACED_SEAT_GRANT_ACTION, now)
    : verifyMacPlacedGrantRequest(home, id, proof, now);
  if (record === null || id !== `sg_${record.request_id.slice(3)}` || record.params.root !== resolve(home)) return null;
  const terms = parsePlacedGrantWords(record.params.words?.[PLACED_SEAT_GRANT_ACTION] ?? []);
  if (terms === null || record.params.team !== terms.subject.entity || !grantTermsLive(terms, now)) return null;
  if (shared) return terms.local === undefined ? terms : null;
  const local = localPlacedGrantBinding(home);
  return local !== null && terms.local?.machine === local.machine && terms.local.account === local.account ? terms : null;
}

function readPlacedGrants(home: string, now: Date): PlacedGrantTerms[] {
  try {
    const folder = placedSeatGrantFolder(home);
    if (!lstatSync(folder).isDirectory()) return [];
    const result: PlacedGrantTerms[] = [];
    for (const name of readdirSync(folder)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!PLACED_SEAT_GRANT_ID.test(id)) continue;
      try {
        const path = join(folder, name);
        const info = lstatSync(path);
        if (!info.isFile() || info.size > 64 * 1024) continue;
        const grant = verifyPlacedGrant(home, id, JSON.parse(readFileSync(path, 'utf8')) as OwnerAnswerProof, now);
        if (grant !== null) result.push(grant);
      } catch {
        // A bad record is not an authority.
      }
    }
    return result;
  } catch {
    return [];
  }
}

type GrantCaller = Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>;
export function placedSeatGrantAdmits(input: {
  home: string; io: GrantCaller; entity: string | null; root: string; cwd: string; op: PlacedSeatGrantOp; now?: Date;
}, subjectOf = placedGrantSubject): boolean {
  const { home, io, entity, root, cwd, op, now = new Date() } = input;
  if (entity === null) return false;
  const grants = readPlacedGrants(home, now).filter(grant => grant.subject.entity === entity && grant.ops.includes(op));
  if (grants.length === 0) return false;
  if (op !== 'init') {
    const target = readTeamConfigForMail(root, { home });
    if (!target.ok || target.root !== root || target.team.entity !== entity) return false;
  }
  return grants.some(({ subject, roots }) => {
    if (!declaredGrantPathAllowed(home, entity, root, cwd, roots)) return false;
    const caller = callerOf(io, subject.session);
    if (caller.kind !== 'seat' || caller.session !== subject.session || caller.pane !== subject.pane || caller.name !== subject.seat) return false;
    const at = subjectOf(home, entity, `${subject.seat}@${subject.team}`);
    return at !== null && matchesPlacedSeat(subject, at);
  });
}

export function placedGrantOpsForRules(home: string, root: string, entity: string, seat: string): PlacedSeatGrantOp[] {
  const all = readPlacedGrants(home, new Date());
  if (all.length === 0) return [];
  const teams = Object.values(readTeams(home)).filter(team => team.root === root && team.entity === entity);
  if (teams.length !== 1) return [];
  const grants = all.filter(grant =>
    grant.subject.team === teams[0]!.id && grant.subject.seat === seat && grant.subject.entity === entity);
  if (grants.length === 0) return [];
  const current = currentSeat(home, teams[0]!, seat, live);
  if (current === null) return [];
  return [...new Set(grants.filter(grant => matchesPlacedSeat(grant.subject, current)).flatMap(grant => grant.ops))];
}

// `team forget`: removes one team registry record.
//
// The record is the machine's note that the team exists. Forgetting it does not stop panes,
// close workspaces, or delete the team file. The owner at a terminal runs it, or the owner seat
// signs a `team-forget` answer for that id. A key that names more than one team is refused, so
// a project name shared by two teams never deletes both.

import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { readArgs } from '../args.ts';
import { ownerSeatRuleAdmits, ownerSeatRuleCovers, ownerSeatStep } from '../client/owner-action-step.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { callerOf, describeCaller, detachedRefusal, isOwner } from '../caller.ts';
import { hasJsonFlag } from '../output/index.ts';
import type { Command, Io } from '../io.ts';
import { findTeams, forgetTeam, isTeamId } from '../registry/teams.ts';
import { retireUnusedSkeleton } from '../registry/retire-skeleton.ts';
import type { SessionState } from '../herdr.ts';
import { devModeOwnerLift } from '../dev_mode.ts';
import { readTeamConfig } from '../file/team-config.ts';

export const USAGE = `Usage: team forget <id...> [--unused-skeleton] [--json]
       team forget <id...> --request [--reason <text>] [--json]
       team forget <id...> --approval <request-id> [--json]

Removes every named team from this machine's registry, in one command. Each word is a team id,
a project name, or a session name; a word that names more than one team is refused, and so is a
repeated team. Each team's place in any project record is dropped with it. Panes are not stopped
and the team file is not deleted. A bad word removes nothing.

--unused-skeleton takes one team id from that checkout. A placed lead in local-fast
may retire its untouched init definition and empty registry row, within the same
root scope as init, if there has been no launch and there are no grants.

The owner runs it from a terminal outside herdr, and a charter never refuses that run. A charter
admits anyone else only when it covers every team being forgotten, not the caller's folder. --request records every id as one request
(--reason <text> is the short reason the card shows) and removes nothing, including when that
charter covers the teams; --approval <request-id> runs it once the owner has answered on the owner page.
One card and one Touch ID cover the whole list. A signed always rule for team-forget admits the
run only when it covers every team being forgotten. With dev mode on, a team's placed lead forgets
its own team and the main orchestrator a team under it, with a warning; their --request records no
card and says to run the line without it.

Exits 0 when the records are removed or a request is recorded, 1 when it is refused or a record
is not there, 2 when the invocation can't be read.
`;

export type ForgetSources = { home?: string; now?: () => Date; ownerSeatStore?: OwnerSeatKeyStore; sessionState?: (name: string) => SessionState | null };

export const forget: Command = (argv, io) => runForget(argv, io);
export default forget;

export async function runForget(argv: string[], io: Io, sources: ForgetSources = {}): Promise<number> {
  const args = readArgs(argv, ['approval', 'reason'], ['json', 'request', 'unused-skeleton']);
  const json = hasJsonFlag(argv);
  if (args.error || args.rest.length === 0) {
    io.stderr(`team forget: ${args.error ?? 'a team id is required'}\n${USAGE}`);
    // exit: forget.invocation
    return 2;
  }
  const keys = args.rest;
  const home = sources.home ?? homedir();
  if (args.flags.has('unused-skeleton')) {
    const id = keys[0]!;
    if (keys.length !== 1 || !isTeamId(id) || args.flags.has('request')
      || args.values.approval !== undefined || args.values.reason !== undefined) {
      return refused(io, json, '--unused-skeleton takes one team id and no approval flags');
    }
    const retired = retireUnusedSkeleton(home, id, io, sources.sessionState);
    if (!retired.ok) return refused(io, json, retired.why);
    if (json) io.stdout(`${JSON.stringify({ format: 1, forgot: [{ id, project: retired.project }] })}\n`);
    else io.stdout(`team forget: retired unused skeleton ${id} (${retired.project}); run team init from the placed lead's pane\n`);
    return 0;
  }
  const now = sources.now?.() ?? new Date();
  const seatSources = { home, now: () => now, ...(sources.ownerSeatStore ? { ownerSeatStore: sources.ownerSeatStore } : {}) };
  const caller = callerOf(io);
  let seatApproved = false;
  let seatRefused = false;
  // Every key is resolved before the charter is asked, and before a request is recorded,
  // so one bad word removes nothing and the owner is never sent a card for a team that is
  // not there. A missing id on a real forget is said only to the owner. Anyone else gets
  // the owner answers and learns nothing about whether the record is there. A --request
  // is not that hide: the ask itself refuses, and nothing is recorded.
  const resolved = resolveKeys(home, keys);
  const hiddenMiss = !args.flags.has('request') && !resolved.ok && resolved.missing === true && !isOwner(caller);
  if (!resolved.ok && !hiddenMiss) return resolved.missing ? missing(io, json, resolved.key) : refused(io, json, `${resolved.why}; nothing was forgotten`);
  const targets = resolved.ok ? resolved.teams.map((team) => team.root) : [];
  const seat = ownerSeatStep('forget', 'team-forget', argv, { request: args.flags.has('request'), approval: args.values.approval, dry: args.values.approval !== undefined, json, reason: args.values.reason, devGate: 'forget' }, io, seatSources, targets);
  if (seat.kind === 'requested') {
    // exit: forget.approval-requested
    return 0;
  }
  if (seat.kind === 'refused') seatRefused = true;
  else if (seat.kind === 'admitted') seatApproved = true;
  else if (!isOwner(caller)) {
    seatApproved = ownerSeatRuleCovers(io.cwd, targets) && ownerSeatRuleAdmits('team-forget', io.cwd, false, io, seatSources);
  }
  let devAudits: (() => void)[] = [];
  if (!seatRefused && !seatApproved && args.values.approval === undefined) {
    const refusal = `only the owner forgets a team record, from a terminal outside herdr; this call is ${describeCaller(caller)}`;
    // Dev mode admits a team's placed lead for its own team, and the entity's main orchestrator
    // for any team of its entity, as it does for `remove`: every team in the list must admit.
    const lifted = isOwner(caller) || !resolved.ok ? null : devModeForget(io, home, resolved.teams.map((team) => team.root), now, refusal);
    if (lifted !== null) {
      if (!json) io.stderr(`team forget: ${lifted.warning}\n`);
      devAudits = lifted.audits;
      seatApproved = true;
    } else {
      const detached = detachedRefusal(caller, { who: 'the owner', where: 'a terminal outside herdr' });
      if (detached !== undefined) return refused(io, json, detached);
      if (!isOwner(caller)) return refused(io, json, refusal);
      seatApproved = true;
    }
  }
  if (args.values.approval !== undefined && !seatRefused) {
    const claimed = ownerSeatStep('forget', 'team-forget', argv, { request: false, approval: args.values.approval, dry: false, json }, io, seatSources, targets);
    if (claimed.kind !== 'admitted') seatRefused = true;
  }
  if (seatRefused) {
    // exit: forget.approval-refused
    return 1;
  }
  if (!resolved.ok) return refused(io, json, `only the owner forgets a team record, from a terminal outside herdr; this call is ${describeCaller(caller)}`);
  const forgot: { id: string; project: string }[] = [];
  for (const team of resolved.teams) {
    let removed;
    try {
      removed = forgetTeam(home, team.id);
    } catch (error) {
      return refused(io, json, `the team registry was not updated: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (removed === null) return missing(io, json, team.id);
    forgot.push({ id: team.id, project: removed.project });
    const line = `forgot ${team.id} (${removed.project}); panes were not stopped and the team file was not deleted`;
    if (!json) io.stdout(`team forget: ${line}\n`);
  }
  for (const audit of devAudits) audit();
  if (json) io.stdout(`${JSON.stringify({ format: 1, forgot })}\n`);
  // exit: forget.forgotten
  return 0;
}

/** Dev mode's owner lift for every team being forgotten, asked of each team's own file. Null
 *  when any team's file cannot be read or any one of them does not admit the caller. */
function devModeForget(io: Io, home: string, roots: readonly string[], now: Date, refusal: string): { warning: string; audits: (() => void)[] } | null {
  let warning: string | null = null;
  const audits: (() => void)[] = [];
  for (const root of roots) {
    let loaded: ReturnType<typeof readTeamConfig>;
    try {
      loaded = readTeamConfig(root, { home });
    } catch {
      return null;
    }
    if (!loaded.ok) return null;
    const lift = devModeOwnerLift(io, { command: 'forget', gate: 'forget', refusal, home, team: loaded.team, root: loaded.root, dir: dirname(loaded.path), now, audit: 'later' });
    if (!lift.lifted || lift.warning === null) return null;
    warning ??= lift.warning;
    audits.push(lift.audit);
  }
  return warning === null ? null : { warning, audits };
}

function resolveKeys(home: string, keys: string[]): { ok: true; teams: { id: string; root: string }[] } | { ok: false; missing?: boolean; key: string; why: string } {
  const teams: { id: string; root: string }[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    let found;
    try {
      found = findTeams(home, key);
    } catch (error) {
      return { ok: false, key, why: `the team registry cannot be read: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (found.length === 0) return { ok: false, missing: true, key, why: `no team record for "${key}"` };
    if (found.length > 1) return { ok: false, key, why: `"${key}" names ${String(found.length)} teams (${found.map((team) => team.id).join(', ')}); name one team id` };
    const id = found[0]!.id;
    if (id === undefined) return { ok: false, key, why: 'the team record has no id' };
    if (seen.has(id)) return { ok: false, key, why: `"${key}" names ${id}, which is already in this forget` };
    seen.add(id);
    teams.push({ id, root: found[0]!.root });
  }
  return { ok: true, teams };
}

function missing(io: Io, json: boolean, key: string): number {
  const message = `no team record for "${key}"`;
  if (json) io.stdout(`${JSON.stringify({ format: 1, status: 'missing', message })}\n`);
  else io.stderr(`team forget: ${message}\n`);
  // exit: forget.missing
  return 1;
}

function refused(io: Io, json: boolean, message: string): number {
  if (json) io.stdout(`${JSON.stringify({ format: 1, status: 'refused', message })}\n`);
  else io.stderr(`team forget: ${message}\n`);
  // exit: forget.refused
  return 1;
}

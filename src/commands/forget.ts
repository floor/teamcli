// `team forget`: removes one or more team registry records.
//
// The record is the machine's note that the team exists. Forgetting it does not stop panes,
// close workspaces, or delete the team file. The owner at a terminal runs it, or the owner seat
// signs a `team-forget` answer for that id. A key that names more than one team is refused, so
// a project name shared by two teams never deletes both.

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { isLite, noteLiteOnce } from '../lite.ts';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { notifyDaemonRootRemoved } from '../daemon/health.ts';
import { daemonSocketPath } from '../daemon/paths.ts';
import { readArgs } from '../args.ts';
import { generalGrantsFolder, grantCoversOp, readGeneralGrant, type GeneralOp } from '../client/general-grant.ts';
import { ownerSeatRuleAdmits, ownerSeatRuleCovers, ownerSeatStep } from '../client/owner-action-step.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { callerOf, describeCaller, detachedRefusal, isOwner, type Caller } from '../caller.ts';
import { hasJsonFlag } from '../output/index.ts';
import type { Command, Io } from '../io.ts';
import { findTeams, forgetTeam, forgetUnchangedTeams, getTeam, isTeamId, readTeams, type TeamRecord } from '../registry/teams.ts';
import { retireUnusedSkeleton } from '../registry/retire-skeleton.ts';
import { folderProblemAt } from '../held.ts';
import { sessionState, type SessionState } from '../herdr.ts';
import { acquireRunLock, runLockText } from '../launch/run-lock.ts';
import { devModeOwnerLift, devModeState, machineLocalFast, placedDevLead } from '../dev_mode.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { createRunMemo, withRunMemo } from '../run-memo.ts';
import { logLine } from '../log.ts';
import { proveStaleTeam, type StaleTeamProof } from '../registry/stale-team.ts';

export const USAGE = `Usage: team forget <id...> [--dry-run | --unused-skeleton] [--json]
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
card and says to run the line without it. The placed entity main orchestrator may also forget an
inactive team of the same entity after checking that its sessions are stopped, it has no live seat,
unread mail, outstanding work or unpublished changes, and its last activity was at least 14 days ago.
--dry-run prints this proof or what prevents it, without removing records or recording an approval.

Exits 0 when the records are removed or a request is recorded, 1 when it is refused or a record
is not there, 2 when the invocation can't be read.
`;

export type ForgetSources = { home?: string; now?: () => Date; ownerSeatStore?: OwnerSeatKeyStore; sessionState?: (name: string) => SessionState | null };

export const forget: Command = (argv, io) => runForget(argv, io);
export default forget;

export async function runForget(argv: string[], io: Io, sources: ForgetSources = {}): Promise<number> {
  const args = readArgs(argv, ['approval', 'reason'], ['json', 'request', 'unused-skeleton', 'dry-run']);
  const json = hasJsonFlag(argv);
  if (args.error || args.rest.length === 0) {
    io.stderr(`team forget: ${args.error ?? 'a team id is required'}\n${USAGE}`);
    // exit: forget.invocation
    return 2;
  }
  const dry = args.flags.has('dry-run');
  if (dry && (args.flags.has('unused-skeleton') || args.flags.has('request')
    || args.values.approval !== undefined || args.values.reason !== undefined)) {
    return refused(io, json, '--dry-run takes team names or ids and no approval or skeleton options');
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
    await notifyForgottenRoot(home, retired.root, io);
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
  const seat = ownerSeatStep('forget', 'team-forget', argv, { request: args.flags.has('request'), approval: args.values.approval, dry: dry || args.values.approval !== undefined, json, reason: args.values.reason, devGate: 'forget' }, io, seatSources, targets);
  if (seat.kind === 'requested') {
    // exit: forget.approval-requested
    return 0;
  }
  if (seat.kind === 'refused') seatRefused = true;
  else if (seat.kind === 'admitted') seatApproved = true;
  else if (!isOwner(caller)) {
    seatApproved = ownerSeatRuleCovers(io.cwd, targets) && ownerSeatRuleAdmits('team-forget', io.cwd, dry, io, seatSources);
  }
  let devAudits: (() => void)[] = [];
  let stale: { entries: ProvenTeam[]; caller: string } | null = null;
  const prove = (team: TeamRecord) => proveStaleTeam({ team, home, now, sessionState: sources.sessionState ?? sessionState });
  if (!seatRefused && !seatApproved && args.values.approval === undefined) {
    const refusal = `only the owner forgets a team record, from a terminal outside herdr; this call is ${describeCaller(caller)}`;
    // Dev mode admits a team's placed lead for its own team, and the entity's main orchestrator
    // for any team of its entity, as it does for `remove`: every team in the list must admit.
    const lifted = isOwner(caller) || !resolved.ok ? null : devModeForget(io, home, resolved.teams.map((team) => team.root), now, refusal);
    if (lifted !== null) {
      if (!json && !dry) io.stderr(`team forget: ${lifted.warning}\n`);
      devAudits = lifted.audits;
      seatApproved = true;
    } else {
      if (!isOwner(caller)) {
        const detached = detachedRefusal(caller, { who: 'the owner', where: 'a terminal outside herdr' });
        if (detached !== undefined || !resolved.ok) return refused(io, json, detached ?? refusal);
        const main = staleOrchestrator(io, home, now, resolved.teams);
        if (!main.ok) return refused(io, json, `stale-team forget refused: ${main.why}; nothing was forgotten`);
        const entries: ProvenTeam[] = [];
        for (const team of resolved.teams) {
          const proof = prove(team);
          if (!proof.ok) return refused(io, json, `${team.project}: ${proof.why}; nothing was forgotten`);
          entries.push({ team, proof });
        }
        stale = { entries, caller: describeCaller(main.caller) };
      }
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
  if (dry) {
    const preview = stale?.entries ?? [];
    if (!stale) {
      for (const team of resolved.teams) {
        const proof = prove(team);
        if (!proof.ok) return refused(io, json, `${team.project}: ${proof.why}; nothing was forgotten`);
        preview.push({ team, proof });
      }
    }
    const rows = preview.map(({ team, proof }) => ({ id: team.id, project: team.project, proof: proof.summary }));
    if (json) io.stdout(`${JSON.stringify({ format: 1, planned: rows })}\n`);
    else for (const row of rows) io.stdout(`team forget: would forget ${row.id} (${row.project}); ${row.proof}\n`);
    return 0;
  }
  if (stale) return forgetStale(io, json, home, now, stale, prove);
  const forgot: { id: string; project: string }[] = [];
  for (const team of resolved.teams) {
    let removed;
    try {
      removed = forgetTeam(home, team.id);
    } catch (error) {
      return refused(io, json, `the team registry was not updated: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (removed === null) return missing(io, json, team.id);
    await notifyForgottenRoot(home, removed.root, io);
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

type NamedTeam = TeamRecord & { id: string };
type ProvenTeam = { team: NamedTeam; proof: Extract<StaleTeamProof, { ok: true }> };

type StaleAdmission = { ok: true; caller: Caller } | { ok: false; why: string };

/** True when the machine holds an active, verified owner general grant covering `entity` and `op`. */
export function entityHasGeneralGrant(home: string, entity: string | null, op: GeneralOp, now: Date): boolean {
  if (isLite({ home, entity })) {
    noteLiteOnce({ home, entity });
    return true;
  }
  if (entity === null || entity === '') return false;
  const folder = generalGrantsFolder(home);
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => name.endsWith('.json'));
  } catch {
    return false;
  }
  for (const name of names) {
    const read = readGeneralGrant(home, join(folder, name), now);
    if (!read.ok) continue;
    const entities = read.grant.entities;
    const entityCovered = entities.includes('*') || entities.includes(entity);
    const opCovered = read.grant.ops.includes('*') || grantCoversOp(read.grant, op).ok;
    if (entityCovered && opCovered) return true;
  }
  return false;
}

/** True when `target` belongs to `main.entity` or is an entity-less legacy registration whose
 *  canonical checkout sits strictly inside `main.root` (never `main` itself). */
export function teamInsideEntityMain(target: TeamRecord, main: TeamRecord): boolean {
  if (target.root === main.root || (target.project === target.entity && target.entity !== null)) return false;
  if (target.entity !== null) return target.entity === main.entity;
  try {
    const root = realpathSync(main.root);
    const candidate = realpathSync(target.root);
    const rel = relative(root, candidate);
    return root === main.root && candidate === target.root
      && rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function staleOrchestrator(io: Io, home: string, now: Date, teams: readonly NamedTeam[]): StaleAdmission {
  const fail = (why: string): StaleAdmission => ({ ok: false, why });
  let mains: TeamRecord[];
  try {
    mains = Object.values(readTeams(home)).filter((team) => team.entity !== null && team.project === team.entity);
  } catch {
    return fail('the team registry could not be read');
  }
  const matches = mains.filter((team) => {
    const caller = callerOf(io, team.session);
    return caller.kind === 'seat' && caller.session === team.session;
  });
  const main = matches[0];
  if (main === undefined) return fail('the caller is not placed in an entity main session');
  if (matches.length !== 1 || mains.filter((team) => team.entity === main.entity).length !== 1) {
    return fail('the entity main team could not be resolved uniquely');
  }
  let loaded: ReturnType<typeof readTeamConfig>;
  try { loaded = readTeamConfig(main.root, { home }); }
  catch { return fail('the entity main team configuration could not be read'); }
  if (!loaded.ok) return fail('the entity main team configuration could not be read');
  const placed = placedDevLead(io, home, (root, entity) => root === main.root && entity === main.entity);
  if (placed === null) return fail('could not prove the main lead on its recorded pane');
  const mode = machineLocalFast(home) ?? devModeState(io, { home, root: main.root, team: loaded.team, now });
  const generalGranted = entityHasGeneralGrant(home, main.entity, 'forget', now);
  if (!mode.on && !generalGranted) return fail('development mode is off and no general grant covers forget for the entity main team');
  for (const team of teams) {
    if (team.root === main.root || (team.project === team.entity && team.entity !== null)) {
      return fail(`${team.project}: an entity main team is outside this retirement scope`);
    }
    if (team.entity !== null) {
      if (team.entity !== main.entity) return fail(`${team.project}: its declared entity differs from the main team’s entity`);
      continue;
    }
    if (!teamInsideEntityMain(team, main)) {
      return fail(`${team.project}: an entity-less team must be inside the main team’s checkout`);
    }
  }
  return { ok: true, caller: placed.caller };
}

async function forgetStale(
  io: Io, json: boolean, home: string, now: Date, plan: { entries: ProvenTeam[]; caller: string },
  prove: (team: TeamRecord) => StaleTeamProof,
): Promise<number> {
  const locks: { release(): void }[] = [];
  const entries = [...plan.entries].sort((a, b) => a.team.root.localeCompare(b.team.root));
  try {
    for (const { team, proof } of entries) {
      const dir = join(team.root, '.agents');
      for (const session of proof.sessions) {
        for (const folder of [dir, join(dir, 'seat-locks'), join(dir, 'seat-locks', session)]) {
          const problem = folderProblemAt(folder);
          if (problem !== null) return refused(io, json, problem);
        }
        const lock = acquireRunLock(dir, session);
        if ('held' in lock) return refused(io, json, runLockText(lock.held, session, dir, lock.startedAt));
        locks.push(lock);
      }
    }
    const fresh: ProvenTeam[] = [];
    for (const { team, proof } of entries) {
      const held = withRunMemo(createRunMemo(), () => getTeam(home, team.id));
      if (held === null || JSON.stringify(held) !== JSON.stringify(team)) {
        return refused(io, json, `${team.project}: the registry record changed; nothing was forgotten`);
      }
      const checked = prove(held);
      if (!checked.ok) return refused(io, json, `${team.project}: ${checked.why}; nothing was forgotten`);
      if (checked.sessions.join('\0') !== proof.sessions.join('\0')) {
        return refused(io, json, `${team.project}: its list of sessions changed; nothing was forgotten`);
      }
      fresh.push({ team, proof: checked });
    }
    const admission = withRunMemo(createRunMemo(), () => staleOrchestrator(io, home, now, fresh.map(({ team }) => team)));
    if (!admission.ok) return refused(io, json, `stale-team forget refused on recheck: ${admission.why}; nothing was forgotten`);
    const forgot: { id: string; project: string }[] = [];
    if (!forgetUnchangedTeams(home, fresh.map(({ team }) => team))) {
      return refused(io, json, 'a registry record changed after the proof; nothing was forgotten');
    }
    for (const { team, proof } of fresh) {
      const note = `warning: dev mode admits the main orchestrator to forget ${team.project}; ${proof.summary}`;
      logLine(join(team.root, '.agents'), 'forget', plan.caller, note, now);
      await notifyForgottenRoot(home, team.root, io);
      forgot.push({ id: team.id, project: team.project });
      if (!json) {
        io.stderr(`team forget: ${note}\n`);
        io.stdout(`team forget: forgot ${team.id} (${team.project}); panes were not stopped and the team file was not deleted\n`);
      }
    }
    if (json) io.stdout(`${JSON.stringify({ format: 1, forgot })}\n`);
    return 0;
  } catch (error) {
    return refused(io, json, `the team registry was not updated: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    for (const lock of locks.reverse()) lock.release();
  }
}

async function notifyForgottenRoot(home: string, root: string, io: Io): Promise<void> {
  if (root === '' || !existsSync(daemonSocketPath(home))) return;
  try {
    const reply = await notifyDaemonRootRemoved(home, root);
    if (reply.kind === 'answered') return;
  } catch { /* The registry commit already succeeded. */ }
  io.stderr('team forget: the registration was removed, but the daemon did not confirm route retirement\n');
}

function resolveKeys(home: string, keys: string[]): { ok: true; teams: NamedTeam[] } | { ok: false; missing?: boolean; key: string; why: string } {
  const teams: NamedTeam[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    let found;
    try {
      found = findTeams(home, key);
      if (found.length === 0 && (isAbsolute(key) || key.includes(sep))) {
        let canonical: string | null = null;
        try { canonical = realpathSync(key); } catch { /* path may no longer exist on disk */ }
        found = Object.entries(readTeams(home))
          .filter(([, record]) => record.root === key || (canonical !== null && record.root === canonical))
          .map(([id, record]) => ({ ...record, id }));
      }
    } catch (error) {
      return { ok: false, key, why: `the team registry cannot be read: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (found.length === 0) return { ok: false, missing: true, key, why: `no team record for "${key}"` };
    if (found.length > 1) return { ok: false, key, why: `"${key}" names ${String(found.length)} teams (${found.map((team) => team.id).join(', ')}); name one team id` };
    const id = found[0]!.id;
    if (id === undefined) return { ok: false, key, why: 'the team record has no id' };
    if (seen.has(id)) return { ok: false, key, why: `"${key}" names ${id}, which is already in this forget` };
    seen.add(id);
    teams.push({ ...found[0]!, id });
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

// The command side of the standing grants: the forms `team grant <seat|@team> --capabilities …`
// and `team revoke <name>` that write the owner-signed records in the grants folder. The gate is
// the team-file editors' own — walkCaller plus isOwner, the same refusal sentence — because these
// write the same kind of owner-only authority the file forms do, and no mode waives it. The file
// forms stay where they were: this module is reached only for a `--capabilities` grant, and for a
// revoke whose bare name is a standing grant's.
//
// What each form resolves before anything is written:
//   - the team file of io.cwd must load: a standing grant names this project's root, and a
//     `@team` grant this project's team id;
//   - a seat names a *registered* agent (`findAgent`), and the record carries that agent's id,
//     never the seat name — the id is what `covers` matches;
//   - `@team` names the registered team of this root;
//   - the name is the seat's or team's default (`seat-<id>`, `team-<id>`) or `--name`, minus the
//     spellings the file forms read (`grant`, `delegate`, `revoke-…`), so a standing record and a
//     team-file edit can never share a word.
// Nothing here signs or writes files itself: `planGrant`/`writeGrant` and
// `planRevocation`/`writeRevocation` own that, and a dry run refuses exactly what a write refuses.

import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AuthorityEditOptions, AuthorityEditResult } from '../authority-edit.ts';
import { callerLabel, describeCaller, isOwner, walkCaller } from '../caller.ts';
import { charterGate, passCharterOwner } from '../charter/check.ts';
import { ownerRequestDoor } from '../client/owner-action-step.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { devModeOwnerLiftAtCwd } from '../dev_mode.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { grantsDir } from '../grant.ts';
import { cleanedIo, type Io } from '../io.ts';
import { plainText } from '../launch/plain.ts';
import { writeJson, writeJsonError } from '../output/index.ts';
import { findAgent } from '../registry/agents.ts';
import { getTeam, teamIdOf } from '../registry/teams.ts';
import {
  planGrant,
  planRevocation,
  readGrants,
  RECORD_NAME_PATTERN,
  standingRevocationName,
  writeGrant,
  writeRevocation,
  type GrantRecord,
  type GrantRequest,
  type RevocationRequest,
} from './grants.ts';
import { planSendGrant, writeSendGrant } from '../send/grants.ts';

/** A `team grant <seat|@team> --capabilities …` invocation, as far as its flags. */
export type StandingGrantEdit = {
  /** The positional: a seat name of a registered agent, or `@team` for this project's team. */
  seat: string;
  /** The comma-separated capability list, split; the record's check owns its shape. */
  capabilities: string[];
  scope?: string[];
  expires?: string;
  name?: string;
};

/** A `team revoke <name>` invocation: the standing grant's name as typed. */
export type StandingRevokeEdit = { name: string };

/**
 * The standing grant with this name, if there is one. The command layer asks before treating a
 * bare `team revoke <word>` as a record: a word no grant holds stays the invocation error.
 */
export function standingGrantNamed(home: string, name: string): GrantRecord | null {
  return readGrants(home).grants.find((grant) => grant.name === name) ?? null;
}

/** Writes the standing grant `edit` describes, or explains what a write would do. */
export function runStandingGrant(rawIo: Io, edit: StandingGrantEdit, options: AuthorityEditOptions & { ownerSeatStore?: OwnerSeatKeyStore } = {}): AuthorityEditResult {
  const io = cleanedIo(rawIo);
  const json = Boolean(options.json);
  const caller = walkCaller(io);
  const home = options.home ?? homedir();
  const gate = charterGate(home, { operation: 'grant', cwd: io.cwd }, options.ownerSeatStore);
  if (gate.kind === 'block' && !isOwner(caller)) {
    if (json) writeJsonError(rawIo, 'grant.refused', plainText(gate.message), `the owner widens the charter with team setup --edit`, 1, 'owner-only');
    else io.stderr(`team grant: ${gate.message}\n`);
    return 'refused';
  }
  if (gate.kind === 'block') {
    passCharterOwner(io, gate.message, { dir: join(io.cwd, '.agents'), command: 'grant', caller: callerLabel(caller) });
  }
  // A charter never admits a grant. A covered folder is not the owner's signature, and an
  // entity-wide or cross-team grant has no one folder the charter can cover.
  if (!isOwner(caller)) {
    const msg = `only the owner runs this, from a terminal outside herdr; this call is ${describeCaller(caller)}`;
    // The owner's dev-mode admission for exactly this gate.
    const lift = devModeOwnerLiftAtCwd(rawIo, { command: 'grant', gate: 'grant', refusal: msg, home: options.home ?? homedir() });
    if (lift === null || !lift.lifted) {
      if (json) {
        writeJsonError(rawIo, 'grant.refused', plainText(msg), 'the owner runs `team grant` from a terminal outside herdr', 1, 'owner-only');
      } else {
        io.stderr(`team grant: ${msg}\n`);
      }
      return 'refused';
    }
    io.stderr(`${lift.warning}\n`);
  }

  try {
    const loaded = readTeamConfig(io.cwd, { home });
    if (!loaded.ok) {
      const msg = loaded.errors[0]?.message ?? 'the team file cannot be read';
      if (json) {
        writeJsonError(rawIo, 'grant.invalid', plainText(msg), null);
      } else {
        io.stderr(`team grant: ${msg}\n`);
      }
      return 'invalid';
    }
    const resolved = resolveGrantee(home, loaded.root, edit);
    if (resolved.kind === 'problem') {
      if (json) {
        writeJsonError(rawIo, 'grant.invalid', plainText(resolved.why), null);
      } else {
        io.stderr(`team grant: ${resolved.why}\n`);
      }
      return 'invalid';
    }
    const plan = planGrant(home, resolved.request);
    if (!plan.ok) {
      if (json) {
        writeJsonError(rawIo, 'grant.invalid', plainText(plan.why), null);
      } else {
        io.stderr(`team grant: ${plan.why}\n`);
      }
      return 'invalid';
    }
    if (options.dryRun) {
      const record = plan.record;
      const who = resolved.seat === null ? `team ${record.grantee}` : `${resolved.seat} (${record.grantee})`;
      const expiry = record.expires === null ? 'no expiry' : `expires ${record.expires}`;
      const summary = `grant: would write the ${record.kind} grant ${record.name} for ${who}: capabilities ${record.capabilities.join(', ')}; scope ${record.scope.join(', ')}; ${expiry}`;
      if (json) {
        writeJson(rawIo, 'team.grant', {
          format: 1 as const,
          dry_run: true,
          status: 'dry-run',
          action_summary: summary,
          project: loaded.team.project,
          session: loaded.team.session,
          target: edit.seat,
          capabilities: record.capabilities,
          scope: record.scope,
          plan: [{ step: 'grant', detail: summary, prefix: '+' as const }],
        });
      } else {
        io.stdout(`${summary}\n`);
      }
      return 'ok';
    }
    const written = writeGrant(home, resolved.request);
    if (!written.ok) {
      if (json) {
        writeJsonError(rawIo, 'grant.invalid', plainText(written.why), null);
      } else {
        io.stderr(`team grant: ${written.why}\n`);
      }
      return 'invalid';
    }
    if (json) {
      writeJson(rawIo, 'team.grant', {
        format: 1 as const,
        dry_run: false,
        status: 'updated',
        action_summary: 'grant: updated',
        project: loaded.team.project,
        session: loaded.team.session,
        target: edit.seat,
        capabilities: plan.record.capabilities,
        scope: plan.record.scope,
      });
    } else {
      io.stdout('grant: updated\n');
    }
    return 'ok';
  } catch (error) {
    const msg = reasonOf(error);
    if (json) {
      writeJsonError(rawIo, 'grant.refused', plainText(msg), null);
    } else {
      io.stderr(`team grant: ${msg}\n`);
    }
    return 'refused';
  }
}

/** A `team grant --send …` invocation: the pair the record admits, its expiry, and its name. */
export type SendGrantEdit = { from: string; to: string; expires: string; name?: string };

/**
 * The owner-seat form of `team grant --send`: `--request` files the card, `--approval <id>` writes
 * the grant the owner's signed answer names. `argv` is the line as typed, for the rerun line.
 */
export type SendGrantAsk = { request: boolean; approval: string | undefined; reason?: string; argv: readonly string[] };

/** The team name a send-grant request binds: the record lives in the home's grants folder, which
 *  is no team's. */
export const SEND_GRANT_REQUEST_TEAM = 'send-grant';

/** The words a send-grant request binds, from the validated record: its name, its pair and its
 *  expiry. The owner's answer is bound to exactly these, and the card shows them. */
export function sendGrantWords(record: { name: string; from: string; to: string; expires: string }): string[] {
  return [`name=${record.name}`, `from=${record.from}`, `to=${record.to}`, `expires=${record.expires}`];
}

/**
 * Writes one owner-signed send grant: the record `team send`'s grant rule reads when it admits a
 * pair no other rule admits. The same gate as the standing grant — a charter block refuses, and a
 * caller that is not the owner refuses unless the dev-mode lift applies — because it writes the
 * same kind of owner-signed authority. The name is the pair's slug (`seat-at-team-to-seat-at-
 * team`) or `--name`, under the folder's reserved words; the record is signed with the owner's
 * approval key and written by `writeSendGrant`, never by this layer. A dry run refuses exactly
 * what a write refuses and prints the one record it would write.
 *
 * With `ask`, the owner-seat door stands in for the owner gate (src/client/owner-action-step.ts):
 * any caller may file the card, which binds the validated name, pair and expiry and writes nothing
 * else; the run with `--approval <id>` writes the same record the owner's own run writes, once,
 * and only when the owner's signed answer names exactly these words. A charter block still refuses
 * a caller that is not the owner, in both forms.
 */
export function runSendGrant(rawIo: Io, edit: SendGrantEdit, options: AuthorityEditOptions & { ownerSeatStore?: OwnerSeatKeyStore; now?: Date; ask?: SendGrantAsk } = {}): AuthorityEditResult {
  const io = cleanedIo(rawIo);
  const json = Boolean(options.json);
  const caller = walkCaller(io);
  const home = options.home ?? homedir();
  const gate = charterGate(home, { operation: 'grant', cwd: io.cwd }, options.ownerSeatStore);
  if (gate.kind === 'block' && !isOwner(caller)) {
    if (json) writeJsonError(rawIo, 'grant.refused', plainText(gate.message), `the owner widens the charter with team setup --edit`, 1, 'owner-only');
    else io.stderr(`team grant: ${gate.message}\n`);
    return 'refused';
  }
  if (gate.kind === 'block') {
    passCharterOwner(io, gate.message, { dir: join(io.cwd, '.agents'), command: 'grant', caller: callerLabel(caller) });
  }
  // A charter never admits a grant. A covered folder is not the owner's signature, and an
  // entity-wide or cross-team grant has no one folder the charter can cover. The owner-seat form
  // asks the owner's signed answer instead, below, once the record is validated.
  if (options.ask === undefined && !isOwner(caller)) {
    const msg = `only the owner runs this, from a terminal outside herdr; this call is ${describeCaller(caller)}`;
    // The owner's dev-mode admission for exactly this gate.
    const lift = devModeOwnerLiftAtCwd(rawIo, { command: 'grant', gate: 'grant', refusal: msg, home: options.home ?? homedir() });
    if (lift === null || !lift.lifted) {
      if (json) {
        writeJsonError(rawIo, 'grant.refused', plainText(msg), 'the owner runs `team grant --send` from a terminal outside herdr', 1, 'owner-only');
      } else {
        io.stderr(`team grant: ${msg}\n`);
      }
      return 'refused';
    }
    io.stderr(`${lift.warning}\n`);
  }
  const name = edit.name ?? sendGrantNameOf(edit.from, edit.to);
  const nameProblem = recordNameProblem(name);
  if (nameProblem !== null) {
    if (json) writeJsonError(rawIo, 'grant.invalid', plainText(nameProblem), null);
    else io.stderr(`team grant: ${nameProblem}\n`);
    return 'invalid';
  }
  const request = { name, from: edit.from, to: edit.to, expires: edit.expires };
  const timing = options.now === undefined ? {} : { now: options.now };
  const plan = planSendGrant(home, request, timing);
  if (!plan.ok) {
    if (json) writeJsonError(rawIo, 'grant.invalid', plainText(plan.why), null);
    else io.stderr(`team grant: ${plan.why}\n`);
    return 'invalid';
  }
  const record = plan.record;
  if (options.ask !== undefined) {
    // The card binds the record as validated, so the answer names the exact pair, expiry and name
    // the write will sign; the run's own flags must validate to the same words, or it is refused.
    const ask = options.ask;
    const step = ownerRequestDoor(
      'grant', 'team-send-grant', ask.argv,
      { request: ask.request, approval: ask.approval, dry: Boolean(options.dryRun), json, ...(ask.reason === undefined ? {} : { reason: ask.reason }) },
      io,
      { home, ...(options.now === undefined ? {} : { now: () => options.now! }), ...(options.ownerSeatStore === undefined ? {} : { ownerSeatStore: options.ownerSeatStore }) },
      { root: home, team: SEND_GRANT_REQUEST_TEAM, head: null, words: sendGrantWords(record) },
    );
    if (step.kind === 'requested') return 'ok';
    if (step.kind !== 'admitted') return 'refused';
  }
  if (options.dryRun) {
    const summary = `grant: would write the send grant ${record.name} from ${record.from} to ${record.to}; expires ${record.expires}`;
    if (json) {
      writeJson(rawIo, 'team.grant', {
        format: 1 as const,
        dry_run: true,
        status: 'dry-run',
        action_summary: summary,
        target: record.name,
        plan: [{ step: 'grant', detail: summary, prefix: '+' as const }],
      });
    } else {
      io.stdout(`${summary}\n`);
    }
    return 'ok';
  }
  const written = writeSendGrant(home, request, timing);
  if (!written.ok) {
    if (json) writeJsonError(rawIo, 'grant.invalid', plainText(written.why), null);
    else io.stderr(`team grant: ${written.why}\n`);
    return 'invalid';
  }
  if (json) {
    writeJson(rawIo, 'team.grant', {
      format: 1 as const,
      dry_run: false,
      status: 'updated',
      action_summary: 'grant: updated',
      target: record.name,
    });
  } else {
    io.stdout('grant: updated\n');
  }
  return 'ok';
}

/** The default name of a send grant: the pair as one slug, `seat-at-team-to-seat-at-team`, with
 *  the file-name alphabet and the 64-character cap. A pair whose slug empties falls back to a
 *  fixed word; the writer still checks it against the folder. */
function sendGrantNameOf(from: string, to: string): string {
  const slug = (side: string): string =>
    side
      .trim()
      .toLowerCase()
      .replace(/@/g, '-at-')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const joined = `${slug(from)}-to-${slug(to)}`.replace(/-+$/g, '');
  if (joined === '' || joined === '-to-') return 'send-grant';
  return joined.slice(0, 64).replace(/-+$/g, '') || 'send-grant';
}

/** Writes the revocation of the standing grant `edit.name`, or explains what a write would do. */
export function runStandingRevoke(rawIo: Io, edit: StandingRevokeEdit, options: AuthorityEditOptions = {}): AuthorityEditResult {
  const io = cleanedIo(rawIo);
  const json = Boolean(options.json);
  const caller = walkCaller(io);
  if (!isOwner(caller)) {
    const msg = `only the owner runs this, from a terminal outside herdr; this call is ${describeCaller(caller)}`;
    // The owner's dev-mode admission for exactly this gate.
    const lift = devModeOwnerLiftAtCwd(rawIo, { command: 'revoke', gate: 'revoke', refusal: msg, home: options.home ?? homedir() });
    if (lift === null || !lift.lifted) {
      if (json) {
        writeJsonError(rawIo, 'revoke.refused', plainText(msg), 'the owner runs `team revoke` from a terminal outside herdr', 1, 'owner-only');
      } else {
        io.stderr(`team revoke: ${msg}\n`);
      }
      return 'refused';
    }
    io.stderr(`${lift.warning}\n`);
  }

  const home = options.home ?? homedir();
  try {
    const loaded = readTeamConfig(io.cwd, { home });
    if (!loaded.ok) {
      const msg = loaded.errors[0]?.message ?? 'the team file cannot be read';
      if (json) {
        writeJsonError(rawIo, 'revoke.invalid', plainText(msg), null);
      } else {
        io.stderr(`team revoke: ${msg}\n`);
      }
      return 'invalid';
    }
    const { grants, revocations } = readGrants(home);
    const grant = grants.find((entry) => entry.name === edit.name);
    if (grant === undefined) {
      const msg = `there is no grant ${edit.name} in ${grantsDir(home)}`;
      if (json) {
        writeJsonError(rawIo, 'revoke.invalid', plainText(msg), null);
      } else {
        io.stderr(`team revoke: ${msg}\n`);
      }
      return 'invalid';
    }
    if (revocations.some((entry) => entry.grant === grant.name && entry.grantGeneration === grant.generation)) {
      if (json) {
        const dryRun = Boolean(options.dryRun);
        writeJson(rawIo, 'team.revoke', {
          format: 1 as const,
          dry_run: dryRun,
          status: 'unchanged',
          action_summary: 'revoke: unchanged',
          project: loaded.team.project,
          session: loaded.team.session,
          target: edit.name,
          ...(dryRun ? { plan: [{ step: 'revoke', detail: 'revoke: unchanged', prefix: 'skip' as const }] } : {}),
        });
      } else {
        io.stdout('revoke: unchanged\n');
      }
      return 'ok';
    }
    const request: RevocationRequest = {
      name: standingRevocationName(grant.name, grant.generation, grants, revocations),
      grant: grant.name,
      generation: grant.generation,
    };
    const plan = planRevocation(home, request);
    if (!plan.ok) {
      if (json) {
        writeJsonError(rawIo, 'revoke.invalid', plainText(plan.why), null);
      } else {
        io.stderr(`team revoke: ${plan.why}\n`);
      }
      return 'invalid';
    }
    if (options.dryRun) {
      const summary = `revoke: would revoke the grant ${grant.name} at generation ${grant.generation}, writing the record ${plan.record.name}; nothing written`;
      if (json) {
        writeJson(rawIo, 'team.revoke', {
          format: 1 as const,
          dry_run: true,
          status: 'dry-run',
          action_summary: summary,
          project: loaded.team.project,
          session: loaded.team.session,
          target: edit.name,
          plan: [{ step: 'revoke', detail: summary, prefix: '+' as const }],
        });
      } else {
        io.stdout(`${summary}\n`);
      }
      return 'ok';
    }
    const written = writeRevocation(home, request);
    if (!written.ok) {
      if (json) {
        writeJsonError(rawIo, 'revoke.invalid', plainText(written.why), null);
      } else {
        io.stderr(`team revoke: ${written.why}\n`);
      }
      return 'invalid';
    }
    if (json) {
      writeJson(rawIo, 'team.revoke', {
        format: 1 as const,
        dry_run: false,
        status: 'updated',
        action_summary: 'revoke: updated',
        project: loaded.team.project,
        session: loaded.team.session,
        target: edit.name,
      });
    } else {
      io.stdout('revoke: updated\n');
    }
    return 'ok';
  } catch (error) {
    const msg = reasonOf(error);
    if (json) {
      writeJsonError(rawIo, 'revoke.refused', plainText(msg), null);
    } else {
      io.stderr(`team revoke: ${msg}\n`);
    }
    return 'refused';
  }
}

// ---- resolution ---------------------------------------------------------------------------

type Resolution = { kind: 'resolved'; seat: string | null; request: GrantRequest } | { kind: 'problem'; why: string };

/** The grantee and the name the invocation resolves to, or the reason it names nothing. */
function resolveGrantee(home: string, root: string, edit: StandingGrantEdit): Resolution {
  const teamId = teamIdOf(root);
  let seat: string | null = null;
  let kind: 'seat' | 'team';
  let grantee: string;
  if (edit.seat === '@team') {
    kind = 'team';
    if (getTeam(home, teamId) === null) {
      return { kind: 'problem', why: `the registry holds no team ${teamId} for ${root}: register the team before granting to it` };
    }
    grantee = teamId;
  } else if (edit.seat.startsWith('@')) {
    return { kind: 'problem', why: `"${edit.seat}" is not a grantee: name a seat, or @team for this project's team` };
  } else {
    kind = 'seat';
    const agent = findAgent(home, { team: teamId, seat: edit.seat });
    if (agent === null) {
      return { kind: 'problem', why: `no agent named "${edit.seat}" is registered in team ${teamId}: a seat grant names the agent's id, and an unregistered seat names nothing` };
    }
    seat = edit.seat;
    grantee = agent.id;
  }
  const name = edit.name ?? (kind === 'seat' ? `seat-${grantee}` : `team-${grantee}`);
  const nameProblem = recordNameProblem(name);
  if (nameProblem !== null) return { kind: 'problem', why: nameProblem };
  const request: GrantRequest = { name, kind, grantee, capabilities: edit.capabilities, roots: [root] };
  if (edit.scope !== undefined) request.scope = edit.scope;
  if (edit.expires !== undefined) request.expires = edit.expires;
  return { kind: 'resolved', seat, request };
}

/** Names the rule when a record name collides with the file forms' spellings. A pattern failure
 *  is left to the record's own check, whose message names that rule; this answers the collisions
 *  the grammar cannot see: the two words `team revoke` reads as its file forms, and the stem a
 *  revocation of this record would need — `revoke-<name>` shares the folder. */
function recordNameProblem(name: string): string | null {
  if (!RECORD_NAME_PATTERN.test(name)) return null;
  if (name === 'grant' || name === 'delegate') {
    return `"${name}" is a team-file form: team revoke reads that word as grant or delegate, so a standing record cannot be named it`;
  }
  if (name.startsWith('revoke-')) {
    return `"${name}" is reserved: a revocation record is named revoke-<name> and shares the grants folder`;
  }
  if (!RECORD_NAME_PATTERN.test(`revoke-${name}`)) {
    return `"${name}" is too long for a revocation: revoke-<name> is one file name of at most 64 characters`;
  }
  return null;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

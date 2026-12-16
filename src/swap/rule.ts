// Reading the entity's model rule across every team of the entity (Policies rule 10).
//
// The rule is a file declaration: a seat breaks it when the vendor its team file declares does
// not satisfy the rule for its name and role. A screen that contradicts its own file is the
// model-drift check's report, not this one.
//
// A replacement is a recipe copied from a seat already running in the entity's teams — never
// invented. The target keeps its role, name, nickname and place; it takes the donor's model
// fields only. When the winning rule lists allowed labs (`<subject>=<lab>+<lab>`), candidates
// are ranked by the rule's lab order first, skipping any donor whose lab or seat is currently
// walled/out-of-quota. Within a lab (or for a negated rule), donors from the same team come
// first, a same-CLI donor first within that (a same-CLI swap is the one the tool may try to
// resume), then alphabetical team and seat; a team's visibility is never widened.

import { join, resolve } from 'node:path';
import { readTeamConfig } from '../file/team-config.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { payingAccountOf, payingPoolOf } from '../information/machine-accounts.ts';
import { readMachineReadings, type MachineReading } from '../information/machine-readings.ts';
import { QUOTA_STALE_MS, quotaExpired } from '../information/quota.ts';
import { readEntityModelRule } from '../policy/entity-rule.ts';
import { formatModelRule, labOfModel, modelRuleAllows, modelRuleEntryFor, type ModelRuleEntry } from '../policy/model-rule.ts';
import { canonicalProviderModel } from '../profiles/provider-model.ts';
import { isShippedLauncher } from '../launchers/shipped.ts';
import { profileFor, resolveModelOverride } from '../profiles/profile.ts';
import { accountQuotaHold, quotaRefusalOf, quotaSeat } from '../quota/account-hold.ts';
import { heldWakeRefusal, resetInstant } from '../quota/limit-reset.ts';
import { readTeams, type TeamRecord } from '../registry/teams.ts';

/** The model fields a seat takes when it moves to another vendor's model. */
export type ModelRecipe = {
  cli: string;
  vendor: string;
  model: string;
  version: string;
  display: string;
  launch: string;
  launcher?: string;
  modelFrom?: 'launcher';
  effort?: string;
  /** The target's own account, kept only when it names the recipe's vendor. */
  account?: string;
};

export type RuleDonor = { team: string; root: string; seat: string };

export type RuleBreach = {
  team: string;
  root: string;
  visibility: 'public' | 'private';
  seat: Seat;
  proposal: { donor: RuleDonor; recipe: ModelRecipe } | null;
  /** Why no recipe was proposed, when none was. */
  reason?: string;
};

/** A team of the entity read for the rule: the current team first, then the registry's. */
export type RuleTeam = {
  id: string | null;
  name: string;
  root: string;
  visibility: 'public' | 'private';
  file: TeamFile;
};

export type RuleListing = {
  /** The entity the current team declares, or null: a model rule holds only at entity level. */
  entity: string | null;
  /** The rule in force, canonical; '' when the entity has none. */
  rule: string;
  entries: readonly ModelRuleEntry[];
  teams: readonly RuleTeam[];
  breaches: readonly RuleBreach[];
  /**
   * Records of the entity that could not be read as their own team any more — a moved root, a
   * file that no longer declares the entity, an unreadable file. Named, never silently skipped.
   */
  ignored: readonly { root: string; why: string }[];
};

export type RuleLookup = { ok: true; listing: RuleListing } | { ok: false; why: string };

export type RuleInput = {
  home: string;
  /** The current team's loaded file and root. */
  team: TeamFile;
  root: string;
  /** The team's registry id, when the caller knows it: skips its own registry record. */
  teamId?: string | null;
  /** Clock for checking whether a donor's lab or seat is currently walled/out-of-quota. */
  now?: Date;
};

/**
 * Reads the rule in force and every breach of it in the entity's teams. The read fails closed:
 * an entity source that cannot be verified, or a rule that does not parse, is a refusal — never
 * an empty rule.
 */
export function listModelRuleBreaches(input: RuleInput): RuleLookup {
  const entity = input.team.entity;
  if (!entity) {
    return {
      ok: true,
      listing: { entity: null, rule: '', entries: [], teams: [], breaches: [], ignored: [] },
    };
  }

  const read = readEntityModelRule(input.home, input.team);
  if (read.kind === 'unreadable') return { ok: false, why: read.why };
  const rule = read.kind === 'rule' ? read.rule : '';
  const entries = read.kind === 'rule' ? read.entries : [];

  const teams: RuleTeam[] = [
    {
      id: input.teamId ?? null,
      name: input.team.project,
      root: input.root,
      visibility: input.team.visibility,
      file: input.team,
    },
  ];
  const ignored: { root: string; why: string }[] = [];
  const known = new Set<string>([resolve(input.root)]);

  let records: Record<string, TeamRecord>;
  try {
    records = readTeams(input.home);
  } catch (error) {
    return { ok: false, why: `the team registry cannot be read: ${(error as Error).message}` };
  }

  for (const [id, record] of Object.entries(records)) {
    if (record.entity !== entity) continue;
    if (id === input.teamId) continue;
    const root = resolve(record.root);
    if (known.has(root)) continue;
    known.add(root);
    const loaded = readTeamConfig(record.root, { home: input.home });
    if (!loaded.ok) {
      ignored.push({
        root: record.root,
        why: loaded.errors.map((problem) => problem.message).join('; '),
      });
      continue;
    }
    if (loaded.team.entity !== entity) {
      ignored.push({
        root: record.root,
        why: `the team file now declares ${loaded.team.entity ? `entity "${loaded.team.entity}"` : 'no entity'}`,
      });
      continue;
    }
    teams.push({
      id,
      name: loaded.team.project,
      root: loaded.root,
      visibility: loaded.team.visibility,
      file: loaded.team,
    });
  }

  const nowMs = (input.now ?? new Date()).getTime();
  const quotaCtx: QuotaCheckContext = {
    home: input.home,
    nowMs,
    walledReadings: walledReadingsOf(readMachineReadings(input.home), nowMs),
  };

  const breaches: RuleBreach[] = [];
  for (const team of teams) {
    for (const seat of team.file.seats) {
      if (modelRuleAllows(entries, { name: seat.name, role: seat.role, vendor: seat.vendor })) continue;
      const proposal = propose(entries, teams, team, seat, quotaCtx);
      breaches.push({
        team: team.name,
        root: team.root,
        visibility: team.visibility,
        seat,
        proposal: proposal.proposal,
        ...(proposal.reason ? { reason: proposal.reason } : {}),
      });
    }
  }

  return { ok: true, listing: { entity, rule, entries, teams, breaches, ignored } };
}

export type RecipeLookup = { ok: true; donor: RuleDonor; recipe: ModelRecipe } | { ok: false; why: string };

/**
 * The donor for a swap the caller aimed at one model (`team swap queue <seat> --to <cli>:<model>`).
 * The same rules as a proposal: same visibility only, never the target itself, never a recipe
 * that would break the rule for the target, same team and same CLI first. The words are matched
 * without case, so `Claude-Code:deepseek flash` finds what the file writes.
 */
export function findRecipe(
  listing: RuleListing,
  target: { name: string; role: string; cli: string; account?: string },
  want: { cli: string; model: string },
): RecipeLookup {
  const cli = want.cli.trim().toLowerCase();
  const profile = profileFor(cli);
  const parsed = profile ? resolveModelOverride(profile, want.model) : null;
  // Only an explicit wire ID selects a version/vendor; bare family names keep donor ranking.
  const resolved = parsed?.id.toLowerCase() === want.model.trim().toLowerCase() ? parsed : null;
  const model = (resolved?.model ?? want.model).trim().toLowerCase();
  const vendor = resolved ? resolved.vendor ?? labOfModel(resolved.model) : undefined;
  type Candidate = { donor: RuleDonor; seat: Seat; rank: number; sameTeam: boolean };
  const candidates: Candidate[] = [];
  const self = listing.teams[0];
  for (const team of listing.teams) {
    if (self && team.visibility !== self.visibility) continue;
    const sameTeam = team.root === self?.root;
    for (const seat of team.file.seats) {
      if (sameTeam && seat.name === target.name) continue;
      // A cross-team custom (non-shipped) launcher lives in the donor's own team folder and
      // cannot resolve in another team's root; never copy its bare launch line without it.
      if (!sameTeam && seat.launcher !== undefined && !isShippedLauncher(seat.launcher)) continue;
      const declared = canonicalProviderModel(seat) ?? seat;
      if (seat.cli.toLowerCase() !== cli || declared.model.trim().toLowerCase() !== model) continue;
      if (resolved && declared.version.trim().toLowerCase() !== resolved.version.trim().toLowerCase()) continue;
      if (vendor !== undefined && seat.vendor.trim().toLowerCase() !== vendor.toLowerCase()) continue;
      if (!modelRuleAllows(listing.entries, { name: target.name, role: target.role, vendor: seat.vendor })) continue;
      const rank = (sameTeam ? 0 : 2) + (seat.cli === target.cli ? 0 : 1);
      candidates.push({ donor: { team: team.name, root: team.root, seat: seat.name }, seat, rank, sameTeam });
    }
  }
  if (candidates.length === 0) {
    return { ok: false, why: `no seat of the entity this team may copy from runs ${want.cli}:${want.model}` };
  }
  const order = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);
  candidates.sort(
    (a, b) => a.rank - b.rank || order(a.donor.team, b.donor.team) || order(a.donor.seat, b.donor.seat),
  );
  const winner = candidates[0]!;
  return {
    ok: true,
    donor: winner.donor,
    recipe: recipeOf(winner.seat, target, winner.sameTeam),
  };
}

type QuotaCheckContext = {
  home: string;
  nowMs: number;
  walledReadings: readonly MachineReading[];
};

function walledReadingsOf(readings: readonly MachineReading[], nowMs: number): MachineReading[] {
  return readings.filter((r) =>
    r.observedAt <= nowMs
    && !quotaExpired(r.window, r.observedAt, r.resetsAt, nowMs)
    && (r.left <= 0 || r.used >= 100)
    && (r.resetsAt === null ? nowMs - r.observedAt < QUOTA_STALE_MS : r.resetsAt > nowMs));
}

/** Whether a candidate donor seat (or its lab/account) is currently walled or out of quota. */
function donorIsWalled(ctx: QuotaCheckContext, team: RuleTeam, seat: Seat): boolean {
  const session = team.file.session;
  const qSeat = quotaSeat(team.root, session, seat);
  if (accountQuotaHold(ctx.home, qSeat, ctx.nowMs) !== undefined) return true;
  const payingAccount = payingAccountOf(seat);
  if (seat.account === undefined) {
    const sharedHold = accountQuotaHold(ctx.home, quotaSeat(team.root, session, { ...seat, account: payingAccount }), ctx.nowMs);
    if (sharedHold !== undefined) return true;
  }

  const vendorLower = seat.vendor.trim().toLowerCase();
  const seatPool = payingPoolOf(seat);
  for (const r of ctx.walledReadings) {
    const matchesAccount = r.account === payingAccount
      || (seat.account !== undefined && r.account === seat.account)
      || r.account.toLowerCase() === vendorLower;
    if (!matchesAccount) continue;
    if (r.pool !== undefined && seatPool !== undefined && r.pool !== seatPool) continue;
    return true;
  }

  const dir = join(team.root, '.agents');
  const rawRefusal = heldWakeRefusal(dir, session, seat.name);
  const refusal = quotaRefusalOf(ctx.home, qSeat, rawRefusal);
  if (refusal?.quota === true) {
    const until = refusal.reset === null ? null : resetInstant(refusal.reset, refusal.since, seat.vendor);
    if (until === null || ctx.nowMs < until) return true;
  }

  return false;
}

/** The recipe a breaching seat would take, and the donor it came from. */
function propose(
  entries: readonly ModelRuleEntry[],
  teams: readonly RuleTeam[],
  targetTeam: RuleTeam,
  target: Seat,
  quotaCtx: QuotaCheckContext,
): { proposal: RuleBreach['proposal']; reason?: string } {
  const entry = modelRuleEntryFor(entries, { name: target.name, role: target.role });
  type Candidate = { donor: RuleDonor; seat: Seat; labRank: number; rank: number; sameTeam: boolean };
  const candidates: Candidate[] = [];
  const seenVendor = new Set<string>();
  const skippedWalledLabs = new Set<string>();

  for (const team of teams) {
    if (team.visibility !== targetTeam.visibility) continue;
    const sameTeam = team.root === targetTeam.root;
    for (const seat of team.file.seats) {
      if (sameTeam && seat.name === target.name) continue;
      if (!sameTeam && seat.launcher !== undefined && !isShippedLauncher(seat.launcher)) continue;
      if (!modelRuleAllows(entries, { name: target.name, role: target.role, vendor: seat.vendor })) continue;
      const vendor = seat.vendor.trim().toLowerCase();
      seenVendor.add(vendor);
      if (donorIsWalled(quotaCtx, team, seat)) {
        skippedWalledLabs.add(vendor);
        continue;
      }
      const labRank = entry !== undefined && entry.allow ? entry.labs.indexOf(vendor) : 0;
      const rank = (sameTeam ? 0 : 2) + (seat.cli === target.cli ? 0 : 1);
      candidates.push({ donor: { team: team.name, root: team.root, seat: seat.name }, seat, labRank, rank, sameTeam });
    }
  }
  if (candidates.length === 0) {
    const visPhrase = targetTeam.visibility === 'public' ? 'on a public team' : 'on a team of the same visibility';
    if (entry !== undefined && entry.allow) {
      const ruleText = formatModelRule([entry]);
      const walledLabs = entry.labs.filter((lab) => skippedWalledLabs.has(lab));
      const missingLabs = entry.labs.filter((lab) => !seenVendor.has(lab));
      const detail = walledLabs.length > 0 && missingLabs.length > 0
        ? `walled/out-of-quota: ${walledLabs.join(', ')}; no donor ${visPhrase} for: ${missingLabs.join(', ')}`
        : walledLabs.length > 0
          ? `all matching donors ${visPhrase} are walled/out-of-quota (${walledLabs.join(', ')})`
          : `no donor seat ${visPhrase} runs any allowed lab (${entry.labs.join(', ')})`;
      return {
        proposal: null,
        reason: `no available donor for model-rule "${ruleText}": ${detail}`,
      };
    }
    if (skippedWalledLabs.size > 0) {
      const ruleText = entry !== undefined ? formatModelRule([entry]) : formatModelRule(entries);
      return {
        proposal: null,
        reason: `no available donor for model-rule "${ruleText}": all matching donors ${visPhrase} are walled/out-of-quota (${[...skippedWalledLabs].sort().join(', ')})`,
      };
    }
    return {
      proposal: null,
      reason: targetTeam.visibility === 'public'
        ? 'no seat of the entity on a public team runs a model the rule allows here'
        : 'no seat of the entity on a team of the same visibility runs a model the rule allows here',
    };
  }
  const order = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);
  candidates.sort(
    (a, b) =>
      a.labRank - b.labRank
      || a.rank - b.rank
      || order(a.donor.team, b.donor.team)
      || order(a.donor.seat, b.donor.seat),
  );
  const winner = candidates[0]!;
  return {
    proposal: { donor: winner.donor, recipe: recipeOf(winner.seat, target, winner.sameTeam) },
  };
}

/** The target's model fields, taken from the donor; the account never widens. */
function recipeOf(donor: Seat, target: { account?: string }, sameTeam: boolean): ModelRecipe {
  const declared = canonicalProviderModel(donor) ?? donor;
  return {
    cli: donor.cli,
    vendor: donor.vendor,
    model: declared.model,
    version: declared.version,
    display: donor.display,
    launch: donor.launch,
    ...(donor.launcher !== undefined && (isShippedLauncher(donor.launcher) || sameTeam) ? { launcher: donor.launcher } : {}),
    ...(donor.modelFrom ? { modelFrom: donor.modelFrom } : {}),
    ...(donor.effort ? { effort: donor.effort } : {}),
    ...(target.account === donor.vendor ? { account: target.account } : {}),
  };
}

// The owner’s model and role-effort limits for a declared launch.
import { readTeamConfig } from '../file/team-config.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { launchAccountFor } from '../launchers/accounts.ts';
import { shippedLauncher } from '../launchers/shipped.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { labOfModel } from '../policy/model-rule.ts';
import { DEFAULT_ALLOWED_ROLES } from '../policy/types.ts';
import { effortRank, seatEffortCap } from '../profiles/efforts.ts';
import { profileFor } from '../profiles/index.ts';
import { canonicalProviderModel } from '../profiles/provider-model.ts';
import { retiredModelId, retiredModelReplacement } from '../profiles/model-retirements.ts';
import { explicitSeatModel, supportsEffortLaunch } from '../profiles/profile.ts';
import { readTeams } from '../registry/teams.ts';
import { launchEffortWord } from './seat-effort.ts';
import { verifiedModelClass } from './seat-model.ts';
import { checkSeatModelPolicy } from './value.ts';

function policySetHint(team: TeamFile, name: string, value: string): string {
  const level = team.entity ? 'entity' : 'team';
  const scope = team.entity ? ` --entity ${team.entity}` : '';
  return `team policy set ${level} ${name} ${value}${scope}`;
}

function seatModelTupleKey(seat: Pick<Seat, 'cli' | 'vendor' | 'model' | 'version'>): string {
  const cli = seat.cli.trim().toLowerCase();
  const vendor = seat.vendor.trim().toLowerCase();
  const declared = canonicalProviderModel(seat) ?? seat;
  const model = declared.model.trim().toLowerCase();
  const version = (declared.version ?? '').trim().toLowerCase();
  return `${cli}\0${vendor}\0${model}\0${version}`;
}

function seatModelTupleLabel(seat: Pick<Seat, 'cli' | 'vendor' | 'model' | 'version'>): string {
  const declared = canonicalProviderModel(seat) ?? seat;
  const version = (declared.version ?? '').trim();
  return `${seat.cli}/${seat.vendor}/${declared.model}${version ? `@${version}` : ''}`;
}

const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)(?:-fast)?$/i;

export type InUseSeatModel = { cli: string; vendor: string; modelId: string };

/** Collects the `(cli, vendor, model, version)` tuples and explicit launch model IDs already
 *  declared by seats across the entity's teams (always including `baselineTeam` for the current
 *  team's pre-edit state). */
export function entityInUseModelTuples(home: string, root: string, baselineTeam: TeamFile): {
  tuples: Map<string, string>;
  modelIds: Set<string>;
  seats: InUseSeatModel[];
} {
  const tuples = new Map<string, string>();
  const modelIds = new Set<string>();
  const seats: InUseSeatModel[] = [];
  const recordSeat = (seat: Seat, seatTeam: TeamFile) => {
    const key = seatModelTupleKey(seat);
    if (!tuples.has(key)) tuples.set(key, seatModelTupleLabel(seat));
    const id = declarationModelId(seat, seatTeam, home);
    if (id) {
      modelIds.add(id.trim().toLowerCase());
      seats.push({ cli: seat.cli, vendor: seat.vendor, modelId: id.trim() });
    }
  };
  for (const seat of baselineTeam.seats) recordSeat(seat, baselineTeam);
  if (baselineTeam.entity) {
    try {
      const teams = readTeams(home);
      for (const entry of Object.values(teams)) {
        if (entry.entity !== baselineTeam.entity || entry.root === root) continue;
        const loaded = readTeamConfig(entry.root, { home });
        if (!loaded.ok) continue;
        for (const seat of loaded.team.seats) recordSeat(seat, loaded.team);
      }
    } catch {
      // Single-team or unreadable registry falls back to baselineTeam's own seats.
    }
  }
  return { tuples, modelIds, seats };
}

/** True when `modelId` is the catalogue-named, non-retired replacement of an in-use retired model
 *  at the same CLI and vendor and at the same or a lower verified cost class. */
export function isRetiredModelSuccessor(input: {
  seat: Pick<Seat, 'cli' | 'vendor' | 'model' | 'version'>;
  modelId: string | undefined;
  inUseSeats: readonly InUseSeatModel[];
  lookupReplacement?: (cli: string, id: string) => string | null;
}): boolean {
  const reqId = input.modelId?.trim();
  if (!reqId) return false;
  if (retiredModelId(input.seat.cli, reqId) !== null) return false;
  const profile = profileFor(input.seat.cli);
  if (profile === null) return false;
  const option = profile.modelFlag('', '').option;
  const vendor = profile.vendors.find((entry) => entry.name === input.seat.vendor);
  const identify = (id: string) => vendor?.models.find((entry) => entry.id === id) ?? profile.modelOf(`${option} ${id}`);
  const target = identify(reqId);
  if (target === null) return false;
  if (vendor === undefined && labOfModel(target.model) !== input.seat.vendor) return false;
  if (target.model.trim().toLowerCase() !== input.seat.model.trim().toLowerCase()) return false;
  if (target.version.trim().toLowerCase() !== (input.seat.version ?? '').trim().toLowerCase()) return false;
  const toClass = verifiedModelClass(input.seat.vendor, target.model, target.version);
  if (toClass === undefined) return false;

  const targetBase = reqId.replace(EFFORT_SUFFIX, '').toLowerCase();
  const lookup = input.lookupReplacement ?? retiredModelReplacement;
  for (const existing of input.inUseSeats) {
    if (existing.cli.toLowerCase() !== input.seat.cli.toLowerCase()) continue;
    if (existing.vendor.toLowerCase() !== input.seat.vendor.toLowerCase()) continue;
    const replacement = lookup(existing.cli, existing.modelId);
    if (replacement === null || targetBase !== replacement.toLowerCase()) continue;
    const from = identify(existing.modelId);
    if (from === null) continue;
    if (vendor === undefined && labOfModel(from.model) !== existing.vendor) continue;
    const fromClass = verifiedModelClass(existing.vendor, from.model, from.version);
    if (fromClass === undefined || toClass > fromClass) continue;
    return true;
  }
  return false;
}

export function seatInUseModelDefaultProblem(input: {
  home: string;
  root: string;
  baselineTeam: TeamFile;
  seat: Seat;
  modelId: string | undefined;
  chain: Extract<ReturnType<typeof loadAndResolvePolicyChain>, { ok: true }>;
}): string | null {
  // The unset-policy guard is deliberate (eb64ebb6a, hardened by ba0ff02d7).
  // An explicit owner wildcard bypasses it; the default wildcard does not.
  if (input.chain.policies['allowed-models']?.level !== 'default') return null;
  const inUse = entityInUseModelTuples(input.home, input.root, input.baselineTeam);
  const tupleAllowed = inUse.tuples.has(seatModelTupleKey(input.seat));
  const launchIdAllowed = input.modelId === undefined || inUse.modelIds.has(input.modelId.trim().toLowerCase());
  if (tupleAllowed && launchIdAllowed) return null;
  if (isRetiredModelSuccessor({ seat: input.seat, modelId: input.modelId, inUseSeats: inUse.seats })) return null;
  const version = (input.seat.version ?? '').trim();
  const requested = !tupleAllowed
    ? `${input.seat.model}${version ? ` ${version}` : ''} (${input.seat.cli}/${input.seat.vendor})`
    : `${input.modelId} (${input.seat.cli}/${input.seat.vendor})`;
  const inUseList = [...new Set(inUse.tuples.values())].sort().join(', ') || 'none';
  const modelHint = input.modelId ?? input.seat.model;
  return `${requested} is outside entity limit allowed-models (in use: ${inUseList}); allowed-models is unset: its default "*" limits non-owner changes to entity in-use model tuples and verified launch IDs; an explicit owner "*" permits any model; owner widens: ${policySetHint(input.baselineTeam, 'allowed-models', modelHint)}`;
}

export function seatDeclarationPolicyProblem(input: {
  home: string; root: string; team: TeamFile; seat: Seat; projectId?: string | null; now: Date;
  accountModels?: readonly string[];
  /** Pre-edit team record used to compute the entity's in-use model tuples when `allowed-models` is unset. */
  baselineTeam?: TeamFile;
  /** When true and no explicit `allowed-models` policy is set, restrict non-owner leads to the
   *  `(cli, vendor, model, version)` tuples already declared across the entity's teams (never `*`). */
  enforceInUseModelDefault?: boolean;
  /** True when adding a new seat (`team add`); false/omitted for in-place `swap` or `config set`. */
  isAdd?: boolean;
}): string | null {
  const { home, root, team, seat, projectId, now } = input;
  const chain = loadAndResolvePolicyChain({ home, team, teamRoot: root, projectId }, { now, upToLevel: 'team' });
  if (!chain.ok) return `the owner's limits could not be verified (${chain.refusals[0]?.message ?? 'unreadable policy'})`;

  const baseline = input.baselineTeam ?? team;
  const baselineSeat = input.isAdd === true ? undefined : baseline.seats.find((existing) => existing.name === seat.name);
  const roleUnchangedFromBaseline = baselineSeat !== undefined && baselineSeat.role === seat.role;
  if (!roleUnchangedFromBaseline) {
    const rolePolicy = chain.policies['allowed-roles'];
    const allowedRoles = Array.isArray(rolePolicy?.value)
      ? (rolePolicy.value as readonly string[])
      : DEFAULT_ALLOWED_ROLES;
    const normalizedRole = seat.role.trim().toLowerCase();
    if (!allowedRoles.includes(normalizedRole)) {
      const widened = [...allowedRoles, normalizedRole].join(',');
      return `role "${seat.role}" is outside entity limit allowed-roles (${allowedRoles.join(', ')}); owner widens: ${policySetHint(team, 'allowed-roles', widened)}`;
    }
  }

  const modelId = declarationModelId(seat, team, home);
  if (input.enforceInUseModelDefault === true) {
    const inUseProblem = seatInUseModelDefaultProblem({
      home,
      root,
      baselineTeam: baseline,
      seat,
      modelId,
      chain,
    });
    if (inUseProblem !== null) return inUseProblem;
  }
  if (!modelId && chain.policies['allowed-models']?.value !== '*') {
    return `allowed-models in force requires a verifiable launch model ID; owner widens: ${policySetHint(team, 'allowed-models', '"*"')}`;
  }
  const model = checkSeatModelPolicy(seat.model, modelId ?? 'unverified', seat, chain);
  if (!model.ok) {
    const modelHint = modelId ? `${modelId}` : '<models>';
    return `${model.refusal.why}; owner widens: ${policySetHint(team, 'allowed-models', modelHint)}`;
  }
  for (const id of input.accountModels ?? []) {
    const alternate = checkSeatModelPolicy(id, id, seat, chain);
    if (!alternate.ok) {
      return `${alternate.refusal.why}; owner widens: ${policySetHint(team, 'allowed-models', id)}`;
    }
  }
  const effortPolicy = chain.policies['seat-effort-max'];
  const cap = seatEffortCap(effortPolicy?.value, seat.role);
  const commandEffort = seat.launcher === undefined ? launchEffortWord(seat) : null;
  const effort = commandEffort !== null && (seat.effort === undefined || effortRank(commandEffort) > effortRank(seat.effort))
    ? commandEffort : seat.effort;
  const rank = effort === null || effort === undefined ? -1 : effortRank(effort);
  const limit = `the owner's seat-effort-max of ${cap} for ${seat.role}`;
  if (rank > effortRank(cap)) {
    return `${effort} exceeds ${limit}; owner widens: ${policySetHint(team, 'seat-effort-max', `"${seat.role}=${effort}"`)}`;
  }
  if (rank < 0 && (effort != null || (effortPolicy?.level !== 'default' && supportsEffortLaunch(seat.cli)))) {
    return `${effort ?? 'the default effort'} cannot be checked against ${limit}; owner widens: ${policySetHint(team, 'seat-effort-max', `"${seat.role}=${cap}"`)}`;
  }
  return null;
}

export function declarationModelId(seat: Seat, team: TeamFile, home: string): string | undefined {
  if (seat.launcher === undefined) return explicitSeatModel(seat.cli, seat.launch)?.id;
  if (seat.launcher === 'claude-code' && seat.vendor !== 'anthropic') {
    return launchAccountFor(home, team.entity, seat.account, seat.vendor)?.defaultModel;
  }
  const { model, version, effort } = seat;
  const argv = shippedLauncher(seat.launcher, { model, version, effort })?.argv;
  return argv === undefined ? undefined : profileFor(seat.cli)?.modelIdOf(argv.join(' ')) ?? undefined;
}

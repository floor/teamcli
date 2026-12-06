// The owner’s model and role-effort limits for a declared launch.
import type { Seat, TeamFile } from '../file/types.ts';
import { launchAccountFor } from '../launchers/accounts.ts';
import { shippedLauncher } from '../launchers/shipped.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { effortRank, seatEffortCap } from '../profiles/efforts.ts';
import { profileFor } from '../profiles/index.ts';
import { explicitSeatModel, supportsEffortLaunch } from '../profiles/profile.ts';
import { launchEffortWord } from './seat-effort.ts';
import { checkSeatModelPolicy } from './value.ts';

export function seatDeclarationPolicyProblem(input: {
  home: string; root: string; team: TeamFile; seat: Seat; projectId?: string | null; now: Date;
  accountModels?: readonly string[];
}): string | null {
  const { home, root, team, seat, projectId, now } = input;
  const chain = loadAndResolvePolicyChain({ home, team, teamRoot: root, projectId }, { now, upToLevel: 'team' });
  if (!chain.ok) return `the owner's limits could not be verified (${chain.refusals[0]?.message ?? 'unreadable policy'})`;
  const modelId = declarationModelId(seat, team, home);
  if (!modelId && chain.policies['allowed-models']?.value !== '*') {
    return 'allowed-models in force requires a verifiable launch model ID';
  }
  const model = checkSeatModelPolicy(seat.model, modelId ?? 'unverified', seat, chain);
  if (!model.ok) return model.refusal.why;
  for (const id of input.accountModels ?? []) {
    const alternate = checkSeatModelPolicy(id, id, seat, chain);
    if (!alternate.ok) return alternate.refusal.why;
  }
  const effortPolicy = chain.policies['seat-effort-max'];
  const cap = seatEffortCap(effortPolicy?.value, seat.role);
  const commandEffort = seat.launcher === undefined ? launchEffortWord(seat) : null;
  const effort = commandEffort !== null && (seat.effort === undefined || effortRank(commandEffort) > effortRank(seat.effort))
    ? commandEffort : seat.effort;
  const rank = effort === null || effort === undefined ? -1 : effortRank(effort);
  const limit = `the owner's seat-effort-max of ${cap} for ${seat.role}`;
  if (rank > effortRank(cap)) return `${effort} exceeds ${limit}`;
  if (rank < 0 && (effort != null || (effortPolicy?.level !== 'default' && supportsEffortLaunch(seat.cli)))) {
    return `${effort ?? 'the default effort'} cannot be checked against ${limit}`;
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

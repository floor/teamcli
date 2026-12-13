// Entity-level lifecycle policy defaults and fail-closed reader.
// When a key is unset, its release default applies with no card and no owner act.
// Only changing a key is owner-only (needsOwner: true in src/policy/types.ts).
// An unreadable or tampered policy chain fails closed to the narrowest value for every key.
import type { TeamFile } from '../file/types.ts';
import { byName, ofTeam, projectIdOf } from '../registry/projects.ts';
import { getTeam, teamIdOf } from '../registry/teams.ts';
import { loadAndResolvePolicyChain } from './sources.ts';
import type { DownGrantRequiredValue, LeadOrchestratorEditValue, OnOffPolicyValue } from './types.ts';

export type EntityLifecyclePolicy = {
  coordinatorLeadManagement: OnOffPolicyValue;
  seatSelfRestart: OnOffPolicyValue;
  leadOrchestratorEdit: LeadOrchestratorEditValue;
  downGrantRequired: DownGrantRequiredValue;
};

export const ENTITY_LIFECYCLE_POLICY_KEYS: ReadonlySet<string> = new Set([
  'coordinator-lead-management',
  'seat-self-restart',
  'lead-orchestrator-edit',
  'down-grant-required',
]);

/** Whether `name` is one of the four owner-only entity lifecycle policy keys that never accept any
 *  non-owner lift (including development mode) on set or unset. */
export function isEntityLifecyclePolicyKey(name: string): boolean {
  return ENTITY_LIFECYCLE_POLICY_KEYS.has(name.trim());
}

export const ENTITY_LIFECYCLE_DEFAULTS: Readonly<EntityLifecyclePolicy> = {
  coordinatorLeadManagement: 'on',
  seatSelfRestart: 'on',
  leadOrchestratorEdit: 'owner-or-coordinator',
  downGrantRequired: 'when-declared',
};

const ENTITY_LIFECYCLE_FAIL_CLOSED: Readonly<EntityLifecyclePolicy> = {
  coordinatorLeadManagement: 'off',
  seatSelfRestart: 'off',
  leadOrchestratorEdit: 'owner-only',
  downGrantRequired: 'when-declared',
};

function resolveLifecycleProjectId(home: string, root: string, team: TeamFile | null | undefined): string | null {
  const tid = teamIdOf(root);
  const byTeam = ofTeam(home, tid);
  if (byTeam?.id) return byTeam.id;
  const regProjectId = getTeam(home, tid)?.projectId;
  if (regProjectId) return regProjectId;
  if (team?.inProject) return byName(home, team.inProject)?.id ?? projectIdOf(team.inProject);
  if (team?.project) return projectIdOf(team.project);
  return null;
}

/** Resolves the four entity lifecycle policy keys for a team, applying defaults when unset and
 *  failing closed when the policy chain (including applicable project policies) cannot be verified. */
export function entityLifecyclePolicyOf(
  home: string,
  root: string,
  now: Date,
  team?: TeamFile | null,
): EntityLifecyclePolicy {
  let projectId: string | null;
  try {
    projectId = resolveLifecycleProjectId(home, root, team);
  } catch {
    return { ...ENTITY_LIFECYCLE_FAIL_CLOSED };
  }
  const chain = loadAndResolvePolicyChain(
    {
      home,
      entity: team?.entity ?? null,
      projectId,
      teamRoot: root,
      team: team ?? null,
    },
    { now },
  );
  if (!chain.ok) return { ...ENTITY_LIFECYCLE_FAIL_CLOSED };
  const coord = chain.policies['coordinator-lead-management']?.value;
  const selfRestart = chain.policies['seat-self-restart']?.value;
  const orchEdit = chain.policies['lead-orchestrator-edit']?.value;
  const downGrant = chain.policies['down-grant-required']?.value;
  return {
    coordinatorLeadManagement: coord === 'on' || coord === 'off' ? coord : ENTITY_LIFECYCLE_DEFAULTS.coordinatorLeadManagement,
    seatSelfRestart: selfRestart === 'on' || selfRestart === 'off' ? selfRestart : ENTITY_LIFECYCLE_DEFAULTS.seatSelfRestart,
    leadOrchestratorEdit: orchEdit === 'owner-or-coordinator' || orchEdit === 'owner-only' ? orchEdit : ENTITY_LIFECYCLE_DEFAULTS.leadOrchestratorEdit,
    downGrantRequired: downGrant === 'when-declared' || downGrant === 'off' ? downGrant : ENTITY_LIFECYCLE_DEFAULTS.downGrantRequired,
  };
}

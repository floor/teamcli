// The `codex-thread-isolation` enforced policy reader (`off | on`, default `off`, at `entity`,
// `project`, `team`, or `seat`): resolves the effective value from the four-level signed policy
// chain (`entity -> project -> team -> seat`).
//
// Tightening rule:
//   - `on` tightens `off` (`lower === higher || lower === 'on'`), so a lower level may enable
//     per-seat Codex thread isolation that higher levels left off, while a level that enabled
//     isolation cannot be relaxed back to `off` at a lower level.
//   - An unreadable, invalid, or unverified signed policy source in the chain fails closed to
//     `value: 'on'` (`ok: false`).
import { join } from 'node:path';
import { declaredRoots } from '../entities.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { findAgent } from '../registry/agents.ts';
import { get as getProject, ofTeam as projectOfTeam, projectIdOf } from '../registry/projects.ts';
import { teamIdOf } from '../registry/teams.ts';
import { readState } from '../state.ts';
import {
  resolvePolicyChain,
  type EffectivePolicy,
  type PolicyLoadRefusal,
  type ResolvePolicyOptions,
} from './resolve.ts';
import { readPolicyChain } from './sources.ts';
import type { PolicyLevel } from './types.ts';

export const CODEX_THREAD_ISOLATION_POLICY_NAME = 'codex-thread-isolation' as const;

export type CodexThreadIsolationValue = 'on' | 'off';

export type CodexThreadIsolationContext = {
  home?: string;
  root?: string | null;
  teamFile?: string | null;
  team?: TeamFile | null;
  entity?: string | null;
  projectId?: string | null;
  seat?: string | Seat | null;
  agentId?: string | null;
  session?: string | null;
  now?: Date;
  upToLevel?: PolicyLevel;
};

export type CodexThreadIsolationResolution =
  | {
      ok: true;
      value: CodexThreadIsolationValue;
      level: PolicyLevel | 'default';
      effective: EffectivePolicy<CodexThreadIsolationValue>;
      refusals: PolicyLoadRefusal[];
    }
  | {
      ok: false;
      /** Fail-closed value when a policy source in the chain is unreadable, invalid, or unverified. */
      value: 'on';
      why: string;
      refusals: PolicyLoadRefusal[];
    };

function resolveProjectId(home: string, root: string | null, team: TeamFile): string | null {
  if (root) {
    try {
      const fromRegistry = projectOfTeam(home, teamIdOf(root));
      if (fromRegistry?.id) return fromRegistry.id;
    } catch {
      // Fall back to team file project fields when registry is unreadable.
    }
  }
  if (team.inProject) {
    try {
      return projectIdOf(team.inProject);
    } catch {
      return null;
    }
  }
  try {
    return projectIdOf(team.project);
  } catch {
    return null;
  }
}

function entityFromDeclaredRoots(home: string, root: string | null): string | null {
  if (!root) return null;
  for (const [candidateEntity, roots] of declaredRoots(home)) {
    if (roots.some((r) => root === r || root.startsWith(r.endsWith('/') ? r : `${r}/`))) {
      return candidateEntity;
    }
  }
  return null;
}

function findAgentIdForSeat(
  home: string,
  root: string | null,
  seatName: string | null,
  session: string | null,
): string | null {
  if (!seatName || !root) return null;
  let seatHandle: string | null = null;
  if (session) {
    try {
      seatHandle = readState(join(root, '.agents')).sessions[session]?.seats[seatName]?.id ?? null;
    } catch {
      seatHandle = null;
    }
  }
  try {
    return (
      findAgent(home, {
        team: teamIdOf(root),
        seat: seatName,
        seatHandle,
      })?.id ?? null
    );
  } catch {
    return null;
  }
}

/**
 * Resolves `codex-thread-isolation` (`off | on`, default `off`) across
 * `entity -> project -> team -> seat`. Any unreadable, invalid, or unverified signed policy source
 * fails closed (`ok: false, value: 'on'`).
 */
export function resolveCodexThreadIsolationPolicy(
  context: CodexThreadIsolationContext = {},
): CodexThreadIsolationResolution {
  const home = typeof context.home === 'string' && context.home.trim() !== '' ? context.home.trim() : null;
  const root = typeof context.root === 'string' && context.root.trim() !== '' ? context.root.trim() : null;
  const now = context.now ?? new Date();

  if (home === null || (root === null && !context.team)) {
    return {
      ok: false,
      value: 'on',
      why: 'missing team root or home context for codex-thread-isolation policy resolution',
      refusals: [],
    };
  }

  let team: TeamFile | null = context.team ?? null;
  if (team === null && root !== null) {
    try {
      const loaded = readTeamConfig(root, {
        home,
        checkOnly: true,
        ...(context.teamFile ? { file: context.teamFile } : {}),
      });
      if (!loaded.ok) {
        return {
          ok: false,
          value: 'on',
          why: loaded.errors.map((e) => e.message).join('; ') || 'team config could not be read',
          refusals: [],
        };
      }
      team = loaded.team;
    } catch (error) {
      return {
        ok: false,
        value: 'on',
        why: error instanceof Error ? error.message : String(error),
        refusals: [],
      };
    }
  }
  if (team === null) {
    return {
      ok: false,
      value: 'on',
      why: 'missing team context for codex-thread-isolation policy resolution',
      refusals: [],
    };
  }

  const projectId =
    context.projectId !== undefined ? context.projectId : resolveProjectId(home, root, team);

  let entity = context.entity !== undefined ? context.entity : (team.entity ?? null);
  if (entity === null && projectId) {
    try {
      entity = getProject(home, projectId)?.entity ?? null;
    } catch {
      entity = null;
    }
  }
  if (entity === null) {
    entity = entityFromDeclaredRoots(home, root);
  }

  const seatName =
    typeof context.seat === 'string' ? context.seat : (context.seat?.name ?? null);
  const seatObj: Seat | null =
    typeof context.seat === 'object' && context.seat !== null
      ? context.seat
      : (seatName ? (team.seats.find((s) => s.name === seatName) ?? null) : null);
  const session = context.session ?? team.session ?? null;
  const agentId =
    context.agentId !== undefined
      ? context.agentId
      : findAgentIdForSeat(home, root, seatName, session);

  const upToLevel: PolicyLevel =
    context.upToLevel ?? (seatName !== null || agentId !== null || seatObj !== null ? 'seat' : 'team');
  const options: ResolvePolicyOptions = { now, upToLevel };

  const sources = readPolicyChain({
    home,
    entity,
    projectId,
    teamRoot: root,
    team: { ...team, policies: undefined },
    agentId,
    seat: seatObj,
  });

  const chain = resolvePolicyChain(sources, options);
  if (!chain.ok) {
    return {
      ok: false,
      value: 'on',
      why: chain.refusals.map((r) => r.message).join('; '),
      refusals: chain.refusals,
    };
  }

  const effective = chain.policies[CODEX_THREAD_ISOLATION_POLICY_NAME] as
    | EffectivePolicy<CodexThreadIsolationValue>
    | undefined;
  if (!effective) {
    return {
      ok: false,
      value: 'on',
      why: 'codex-thread-isolation policy is missing from the resolved policy catalogue',
      refusals: [],
    };
  }

  return {
    ok: true,
    value: effective.value === 'on' ? 'on' : 'off',
    level: effective.level,
    effective,
    refusals: [],
  };
}

/**
 * Convenience reader returning the effective `codex-thread-isolation` setting (`'on' | 'off'`).
 * When no team/home context is supplied (for example in unit plans with no team file), returns
 * `'off'`; when a chain exists and cannot be read or verified, fails closed to `'on'`.
 */
export function codexThreadIsolationForSeat(
  context: CodexThreadIsolationContext = {},
): CodexThreadIsolationValue {
  const home = typeof context.home === 'string' && context.home.trim() !== '' ? context.home.trim() : null;
  const root = typeof context.root === 'string' && context.root.trim() !== '' ? context.root.trim() : null;
  if (home === null || (root === null && !context.team)) return 'off';
  const resolved = resolveCodexThreadIsolationPolicy(context);
  return resolved.ok ? resolved.value : 'on';
}

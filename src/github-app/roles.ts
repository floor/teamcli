// Role-to-permission down-scoping table for GitHub App installation tokens (#775).
import type { TeamFile } from '../file/types.ts';

export type AppRole = 'lead' | 'builder' | 'reviewer' | 'operator';

export type PermissionLevel = 'read' | 'write';

export type GitHubAppPermissions = {
  metadata: 'read';
  issues: PermissionLevel;
  pull_requests: PermissionLevel;
  contents: PermissionLevel;
  actions: 'read';
  checks: 'read';
};

/** Exact least-privilege repository permissions per seat role (design v3 §2.4). */
const ROLE_PERMISSIONS: Record<AppRole, GitHubAppPermissions> = {
  lead: {
    metadata: 'read',
    issues: 'write',
    pull_requests: 'write',
    contents: 'read',
    actions: 'read',
    checks: 'read',
  },
  builder: {
    metadata: 'read',
    contents: 'write',
    pull_requests: 'write',
    issues: 'read',
    actions: 'read',
    checks: 'read',
  },
  reviewer: {
    metadata: 'read',
    pull_requests: 'write',
    issues: 'read',
    contents: 'read',
    actions: 'read',
    checks: 'read',
  },
  operator: {
    metadata: 'read',
    contents: 'write',
    pull_requests: 'write',
    issues: 'read',
    actions: 'read',
    checks: 'read',
  },
};

export function rolePermissions(role: AppRole): GitHubAppPermissions | null {
  return Object.hasOwn(ROLE_PERMISSIONS, role) ? { ...ROLE_PERMISSIONS[role] } : null;
}

/** Maps a team-file seat role string to a known AppRole, or null (fail closed). */
export function normalizeAppRole(rawRole: string | undefined): AppRole | null {
  if (rawRole === undefined) return null;
  const role = rawRole.trim().toLowerCase();
  if (role === 'lead' || role === 'orchestrator' || role === 'coordinator') return 'lead';
  if (role === 'builder' || role === 'implementer') return 'builder';
  if (role === 'reviewer' || role === 'tester') return 'reviewer';
  if (role === 'operator') return 'operator';
  return null;
}

/** Resolves a seat's AppRole from the validated team file, failing closed (null) on doubt. */
export function resolveSeatAppRole(team: TeamFile, seatName: string): AppRole | null {
  if (team.orchestrator === seatName) return 'lead';
  const seat = team.seats.find((one) => one.name === seatName);
  if (seat === undefined) return null;
  return normalizeAppRole(seat.role);
}

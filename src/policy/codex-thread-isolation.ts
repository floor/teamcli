// The `codex-thread-isolation` enforced policy reader (`off | on`, default `off`, at `entity`,
// `project`, `team`, or `seat`): resolves the effective value from the four-level signed policy
// chain (`entity -> project -> team -> seat`).
//
// Tightening & fail-closed rule:
//   - `on` tightens `off` (`lower === higher || lower === 'on'`), so a lower level may enable
//     per-seat Codex thread isolation that higher levels left off, while a level that enabled
//     isolation cannot be relaxed back to `off` at a lower level.
//   - An unreadable, invalid, or unverified signed policy source fails closed to the seat's
//     last verified value (stored under `<runtimeDir(home)>/codex/policy/<key>.json`, mode 0600
//     inside a 0700 folder outside Git), and to `'off'` when no prior verified value exists.
//     A broken policy read therefore never pushes an untouched seat onto the relay, while an
//     already-isolated seat stays isolated.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { machineConfigDir, runtimeDir } from '../daemon/paths.ts';
import { declaredRoots } from '../entities.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { openSync, unlinkSync, fchmodSync, renameSync, writeSync } from '../host/guarded-fs.ts';
import { makeOneFolder, OWN_FOLDER_MODE, systemFolderOps, tightenOwnFolder } from '../own-folder.ts';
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
  /** Optional override for the seat's last verified value (primarily for pure callers/tests). */
  lastVerified?: CodexThreadIsolationValue | null;
  /** Set false to skip updating the seat's last-verified snapshot on a successful read. */
  persistVerified?: boolean;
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
      /** Seat's last verified value when available, otherwise `'off'`. */
      value: CodexThreadIsolationValue;
      why: string;
      refusals: PolicyLoadRefusal[];
    };

type LastVerifiedRecord = {
  version: 1;
  value: CodexThreadIsolationValue;
};

function physical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function outsideGit(path: string): boolean {
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    if (lstatSync(join(ancestor, '.git'), { throwIfNoEntry: false }) !== undefined) return false;
    if (dirname(ancestor) === ancestor) return true;
  }
}

function lastVerifiedFilePath(home: string, root: string, seatName: string): string {
  const account = physical(home);
  const checkout = physical(root);
  const key = createHash('sha256').update(JSON.stringify([checkout, seatName])).digest('hex').slice(0, 20);
  return join(runtimeDir(account), 'codex', 'policy', `${key}.json`);
}

function ensurePrivateDir(path: string, requireOwnMode: boolean): boolean {
  const uid = process.getuid?.();
  let st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) {
    makeOneFolder(path, OWN_FOLDER_MODE, systemFolderOps);
    st = lstatSync(path);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (uid !== undefined && st.uid !== uid) return false;
  if ((st.mode & 0o022) !== 0) return false;
  if (requireOwnMode && (st.mode & 0o077) !== 0) {
    tightenOwnFolder(path, 0o077, systemFolderOps);
    const after = lstatSync(path);
    if ((after.mode & 0o077) !== 0) return false;
  }
  return true;
}

/** Reads the seat's last verified `codex-thread-isolation` value if present and strictly proven (`0600`, plain file, owned). */
export function readLastVerifiedCodexThreadIsolation(
  home: string,
  root: string,
  seatName: string,
): CodexThreadIsolationValue | null {
  try {
    const file = lastVerifiedFilePath(home, root, seatName);
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) return null;
    if ((st.mode & 0o077) !== 0) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<LastVerifiedRecord>;
    if (typeof parsed !== 'object' || parsed === null || parsed.version !== 1) return null;
    if (parsed.value !== 'on' && parsed.value !== 'off') return null;
    return parsed.value;
  } catch {
    return null;
  }
}

function writeLastVerifiedCodexThreadIsolation(
  home: string,
  root: string,
  seatName: string,
  value: CodexThreadIsolationValue,
): void {
  try {
    const account = physical(home);
    const file = lastVerifiedFilePath(account, root, seatName);
    // Avoid creating folders/files on untouched seats whose verified value is the default 'off'.
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (value === 'off' && existing === undefined) return;
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) return;

    const policyDir = dirname(file);
    if (!outsideGit(policyDir)) return;
    const configDir = join(account, '.config');
    const teamDir = machineConfigDir(account);
    const rtDir = runtimeDir(account);
    const codexDir = join(rtDir, 'codex');
    if (
      !ensurePrivateDir(configDir, false)
      || !ensurePrivateDir(teamDir, false)
      || !ensurePrivateDir(rtDir, true)
      || !ensurePrivateDir(codexDir, true)
      || !ensurePrivateDir(policyDir, true)
    ) {
      return;
    }

    const payload: LastVerifiedRecord = { version: 1, value };
    const temp = join(policyDir, `.${basename(file)}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`);
    let fd: number | null = null;
    try {
      fd = openSync(temp, 'wx', 0o600);
      fchmodSync(fd, 0o600);
      writeSync(fd, `${JSON.stringify(payload)}\n`);
      closeSync(fd);
      fd = null;
      renameSync(temp, file);
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* already closed */ }
      }
      try { unlinkSync(temp); } catch { /* already renamed or absent */ }
    }
  } catch {
    // Recording the last verified snapshot is best-effort and must never fail a verified read.
  }
}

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
 * fails closed to the seat's last verified value, and to `'off'` when there is none.
 */
export function resolveCodexThreadIsolationPolicy(
  context: CodexThreadIsolationContext = {},
): CodexThreadIsolationResolution {
  const home = typeof context.home === 'string' && context.home.trim() !== '' ? context.home.trim() : null;
  const root = typeof context.root === 'string' && context.root.trim() !== '' ? context.root.trim() : null;
  const seatName =
    typeof context.seat === 'string' ? context.seat : (context.seat?.name ?? null);
  const now = context.now ?? new Date();

  const fallbackValue = (): CodexThreadIsolationValue => {
    if (context.lastVerified !== undefined) return context.lastVerified ?? 'off';
    if (home !== null && root !== null && seatName !== null) {
      return readLastVerifiedCodexThreadIsolation(home, root, seatName) ?? 'off';
    }
    return 'off';
  };

  if (home === null || (root === null && !context.team)) {
    return {
      ok: false,
      value: fallbackValue(),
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
          value: fallbackValue(),
          why: loaded.errors.map((e) => e.message).join('; ') || 'team config could not be read',
          refusals: [],
        };
      }
      team = loaded.team;
    } catch (error) {
      return {
        ok: false,
        value: fallbackValue(),
        why: error instanceof Error ? error.message : String(error),
        refusals: [],
      };
    }
  }
  if (team === null) {
    return {
      ok: false,
      value: fallbackValue(),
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
      value: fallbackValue(),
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
      value: fallbackValue(),
      why: 'codex-thread-isolation policy is missing from the resolved policy catalogue',
      refusals: [],
    };
  }

  const value: CodexThreadIsolationValue = effective.value === 'on' ? 'on' : 'off';
  if (context.persistVerified !== false && root !== null && seatName !== null) {
    writeLastVerifiedCodexThreadIsolation(home, root, seatName, value);
  }

  return {
    ok: true,
    value,
    level: effective.level,
    effective,
    refusals: [],
  };
}

/**
 * Convenience reader returning the effective `codex-thread-isolation` setting (`'on' | 'off'`).
 * When a policy chain cannot be read or verified, falls back to the seat's last verified value
 * and to `'off'` when none exists.
 */
export function codexThreadIsolationForSeat(
  context: CodexThreadIsolationContext = {},
): CodexThreadIsolationValue {
  const home = typeof context.home === 'string' && context.home.trim() !== '' ? context.home.trim() : null;
  const root = typeof context.root === 'string' && context.root.trim() !== '' ? context.root.trim() : null;
  if (home === null || (root === null && !context.team)) return context.lastVerified ?? 'off';
  return resolveCodexThreadIsolationPolicy(context).value;
}

// Daemon-side 45-minute GitHub App token refresh and per-seat/session cleanup (#775).
import { readdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { runtimeDir } from '../daemon/paths.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { rmSync } from '../host/guarded-fs.ts';
import { systemSecretStore, type SecretStore } from '../secrets/store.ts';
import { originRepoOf } from '../send/session-cli.ts';
import { readGitHubAppConfig, type GitHubAppConfig } from './config.ts';
import {
  readSeatTokenMeta,
  removeSeatHostsDir,
  seatGhConfigDir,
  writeSeatHostsFile,
  type SeatTokenMeta,
} from './hosts.ts';
import { mintInstallationToken } from './mint.ts';
import { resolveSeatAppRole, type AppRole } from './roles.ts';

/** Refresh 15 minutes before the 1-hour installation token expires (at 45 minutes). */
export const GITHUB_APP_REFRESH_LEAD_MS = 15 * 60_000;

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const OWNER_REPO = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;

/** True when a seat has no valid metadata, is within 15 min of expiry, or changed role/repo. */
export function needsTokenRefresh(
  meta: SeatTokenMeta | null,
  role: AppRole,
  repo: string,
  nowMs: number,
): boolean {
  if (meta === null) return true;
  if (meta.role !== role || meta.repo !== repo) return true;
  const expMs = Date.parse(meta.expiresAt);
  if (!Number.isFinite(expMs)) return true;
  return expMs - nowMs <= GITHUB_APP_REFRESH_LEAD_MS;
}

function localAccountName(): string | undefined {
  if (process.env.USER) return process.env.USER;
  try { return userInfo().username; } catch { return undefined; }
}

export type MintOrRefreshInput = {
  home: string;
  session: string;
  seat: string;
  role: AppRole;
  owner: string;
  repo: string;
  config: GitHubAppConfig;
  store: SecretStore | null;
  nowMs?: number;
  force?: boolean;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
};

export type MintOrRefreshResult =
  | { ok: true; dir: string; refreshed: boolean; expiresAt: string }
  | { ok: false; why: string };

/** Ensures a seat's private `GH_CONFIG_DIR/hosts.yml` holds a fresh 1-hour role-scoped token.
 *  Logs only non-secret metadata; never logs the key, JWT, or installation token. */
export async function mintOrRefreshSeatToken(input: MintOrRefreshInput): Promise<MintOrRefreshResult> {
  const nowMs = input.nowMs ?? Date.now();
  const fullRepo = `${input.owner.toLowerCase()}/${input.repo.toLowerCase()}`;
  const dir = seatGhConfigDir(input.home, input.session, input.seat);
  const meta = readSeatTokenMeta(dir);
  if (!input.force && !needsTokenRefresh(meta, input.role, fullRepo, nowMs)) {
    return { ok: true, dir, refreshed: false, expiresAt: meta!.expiresAt };
  }
  const minted = await mintInstallationToken({
    config: input.config,
    store: input.store,
    owner: input.owner,
    repo: input.repo,
    role: input.role,
    localAccount: localAccountName(),
    nowSec: Math.floor(nowMs / 1000),
    fetchImpl: input.fetchImpl,
  });
  if (!minted.ok) {
    input.log?.(`github-app [${input.seat}] role=${input.role} repo=${fullRepo} result=refused reason=${minted.why}`);
    return { ok: false, why: minted.why };
  }
  try {
    writeSeatHostsFile(dir, {
      token: minted.token,
      expiresAt: minted.expiresAt,
      role: input.role,
      repo: minted.repo,
    }, nowMs);
  } catch (error) {
    const why = error instanceof Error ? error.message : 'failed to write seat GitHub token';
    input.log?.(`github-app [${input.seat}] role=${input.role} repo=${minted.repo} result=refused reason=${why}`);
    return { ok: false, why };
  }
  input.log?.(`github-app [${input.seat}] role=${input.role} repo=${minted.repo} expires_at=${minted.expiresAt} result=ok`);
  return { ok: true, dir, refreshed: true, expiresAt: minted.expiresAt };
}

/** Removes all per-seat GitHub App token directories for a session (e.g. on `team down`). */
export function cleanupSessionAppTokens(home: string, session: string): void {
  if (!SAFE_SEGMENT.test(session)) return;
  try {
    rmSync(join(runtimeDir(home), 'gh-tokens', session), { recursive: true, force: true });
  } catch { /* best-effort cleanup */ }
}

function cleanupStaleSeats(home: string, session: string, activeSeats: ReadonlySet<string>): void {
  if (!SAFE_SEGMENT.test(session)) return;
  const sessionDir = join(runtimeDir(home), 'gh-tokens', session);
  let entries: string[];
  try {
    entries = readdirSync(sessionDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!activeSeats.has(name) && SAFE_SEGMENT.test(name)) {
      removeSeatHostsDir(join(sessionDir, name));
    }
  }
}

export type RefreshTeamInput = {
  home: string;
  root: string;
  nowMs?: number;
  store?: SecretStore | null;
  apiBaseOverride?: string;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
};

/** Refreshes tokens for all active non-human seats of one hosted team if `github_app` is configured,
 *  and removes token dirs of stopped or removed seats. */
export async function refreshTeamAppTokens(input: RefreshTeamInput): Promise<void> {
  const loaded = readTeamConfig(input.root, { home: input.home });
  if (!loaded.ok) return;
  const { team } = loaded;
  const entity = team.entity;
  if (typeof entity !== 'string' || entity === '') return;

  const cfgRead = readGitHubAppConfig(input.home, entity);
  if (cfgRead.kind === 'absent') return;
  if (cfgRead.kind === 'invalid') {
    input.log?.(`github-app [${team.project}] result=refused reason=${cfgRead.why}`);
    return;
  }
  const config: GitHubAppConfig = input.apiBaseOverride
    ? { ...cfgRead.config, apiBase: input.apiBaseOverride }
    : cfgRead.config;

  const origin = originRepoOf(input.root)?.toLowerCase() ?? null;
  if (origin === null || !OWNER_REPO.test(origin)) {
    input.log?.(`github-app [${team.project}] result=refused reason=origin repository could not be resolved`);
    return;
  }
  const [owner, repo] = origin.split('/') as [string, string];
  const store = input.store !== undefined ? input.store : systemSecretStore({ home: input.home, entity });
  const nowMs = input.nowMs ?? Date.now();
  const activeSeats = new Set<string>();

  for (const seat of team.seats) {
    if (seat.human || seat.stopped) continue;
    activeSeats.add(seat.name);
    const role = resolveSeatAppRole(team, seat.name);
    if (role === null) {
      input.log?.(`github-app [${seat.name}] repo=${origin} result=refused reason=unrecognized seat role`);
      continue;
    }
    try {
      await mintOrRefreshSeatToken({
        home: input.home,
        session: team.session,
        seat: seat.name,
        role,
        owner,
        repo,
        config,
        store,
        nowMs,
        fetchImpl: input.fetchImpl,
        log: input.log,
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : 'seat token refresh failed';
      input.log?.(`github-app [${seat.name}] role=${role} repo=${origin} result=refused reason=${why}`);
    }
  }
  cleanupStaleSeats(input.home, team.session, activeSeats);
}

/** Daemon periodic chore: refreshes GitHub App seat tokens for every hosted team. */
export async function githubAppRefreshBeat(input: {
  home: string;
  now: Date;
  hosted: readonly string[];
  log: (line: string) => void;
}): Promise<void> {
  const nowMs = input.now.getTime();
  for (const root of input.hosted) {
    await refreshTeamAppTokens({ home: input.home, root, nowMs, log: input.log });
  }
}

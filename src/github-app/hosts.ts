// Per-seat GH_CONFIG_DIR (`hosts.yml`, mode 0600, atomic replace) and metadata (#775).
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeDir } from '../daemon/paths.ts';
import { mkdirSync, renameSync, rmSync, writeFileSync } from '../host/guarded-fs.ts';
import type { AppRole } from './roles.ts';

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const APP_TOKEN_PREFIX = 'ghs_';

export type SeatHostsWriteInput = {
  token: string;
  expiresAt: string;
  role: AppRole;
  repo: string;
  account?: string;
};

export type SeatTokenMeta = {
  expiresAt: string;
  mintedAt: string;
  role: AppRole;
  repo: string;
};

export type SeatHostsRead =
  | { ok: true; token: string; expiresAt: string }
  | { ok: false; why: string };

/** Owner-only per-seat `GH_CONFIG_DIR` under the machine runtime directory, outside any checkout. */
export function seatGhConfigDir(home: string, session: string, seat: string): string {
  if (!SAFE_SEGMENT.test(session) || !SAFE_SEGMENT.test(seat)) {
    throw new Error('invalid session or seat name for GitHub token directory');
  }
  return join(runtimeDir(home), 'gh-tokens', session, seat);
}

function writeAtomicPrivate(dir: string, filename: string, content: string): void {
  const tmp = join(dir, `.${filename}.${process.pid}.${Date.now()}.tmp`);
  const target = join(dir, filename);
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, target);
}

/** Atomically writes `hosts.yml` (mode 0600) and non-secret `token-meta.json` (mode 0600) inside
 *  a `0700` per-seat directory. Never writes the token into `token-meta.json`. */
export function writeSeatHostsFile(dir: string, input: SeatHostsWriteInput, nowMs: number = Date.now()): void {
  if (!input.token.startsWith(APP_TOKEN_PREFIX) || /[\s"'\\]/.test(input.token)) {
    throw new Error('refused to write malformed GitHub App installation token');
  }
  const user = (input.account && /^[A-Za-z0-9._\[\]-]+$/.test(input.account)) ? input.account : 'x-access-token';
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hostsYaml = [
    'github.com:',
    `  oauth_token: ${input.token}`,
    '  git_protocol: https',
    `  user: ${user}`,
    '',
  ].join('\n');
  const meta: SeatTokenMeta = {
    expiresAt: input.expiresAt,
    mintedAt: new Date(nowMs).toISOString(),
    role: input.role,
    repo: input.repo,
  };
  writeAtomicPrivate(dir, 'hosts.yml', hostsYaml);
  writeAtomicPrivate(dir, 'token-meta.json', `${JSON.stringify(meta)}\n`);
}

/** Reads non-secret token metadata (`expiresAt`, `role`, `repo`) for daemon refresh decisions. */
export function readSeatTokenMeta(dir: string): SeatTokenMeta | null {
  try {
    const dirInfo = lstatSync(dir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return null;
    const metaPath = join(dir, 'token-meta.json');
    const info = lstatSync(metaPath);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) return null;
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<SeatTokenMeta>;
    if (typeof parsed.expiresAt !== 'string' || typeof parsed.mintedAt !== 'string'
      || typeof parsed.role !== 'string' || typeof parsed.repo !== 'string') return null;
    return parsed as SeatTokenMeta;
  } catch {
    return null;
  }
}

/** Reads and validates a seat's current 1-hour installation token from its private `hosts.yml`.
 *  Fails closed on symlinks, loose permissions, missing metadata, or expiry. */
export function readSeatHostsToken(dir: string, nowMs: number = Date.now()): SeatHostsRead {
  try {
    const dirInfo = lstatSync(dir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() || (dirInfo.mode & 0o077) !== 0) {
      return { ok: false, why: 'the seat GitHub token directory is missing or unsafe' };
    }
    const meta = readSeatTokenMeta(dir);
    if (meta === null) {
      return { ok: false, why: 'the seat GitHub token metadata is missing or unreadable' };
    }
    const expMs = Date.parse(meta.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return { ok: false, why: 'the seat GitHub App token has expired' };
    }
    const hostsPath = join(dir, 'hosts.yml');
    const info = lstatSync(hostsPath);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) {
      return { ok: false, why: 'the seat GitHub hosts file is missing or unsafe' };
    }
    const text = readFileSync(hostsPath, 'utf8');
    const match = /^[ \t]*oauth_token:[ \t]*(\S+)[ \t]*$/m.exec(text);
    const token = match?.[1] ?? '';
    if (!token.startsWith(APP_TOKEN_PREFIX) || /[^A-Za-z0-9_]/.test(token)) {
      return { ok: false, why: 'the seat GitHub hosts file holds no valid installation token' };
    }
    return { ok: true, token, expiresAt: meta.expiresAt };
  } catch {
    return { ok: false, why: 'the seat GitHub token could not be read' };
  }
}

/** Removes a seat's per-seat `GH_CONFIG_DIR` on stop, down, or remove. */
export function removeSeatHostsDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch { /* best-effort cleanup */ }
}

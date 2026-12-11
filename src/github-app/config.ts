// GitHub App entity configuration and strict github.com origin parsing (#775).
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml, toValue } from '../yaml.ts';

export const GITHUB_APP_PRIVATE_KEY_SECRET = 'GITHUB_APP_PRIVATE_KEY';
export const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';

const APP_ID_PATTERN = /^[1-9][0-9]*$/;
const ENTRY_WORD = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GITHUB_ORIGIN_REPO = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;

export type GitHubAppConfig = {
  appId: string;
  keychain: string;
  secret: string;
  apiBase?: string;
};

export type GitHubAppConfigRead =
  | { kind: 'absent' }
  | { kind: 'ok'; config: GitHubAppConfig }
  | { kind: 'invalid'; why: string };

/** Reads optional `github_app:` configuration from `~/.config/team/entities/<entity>/identity.yaml`.
 *  Returns `{ kind: 'absent' }` when unconfigured (keeping today's path) and `{ kind: 'invalid' }`
 *  when present but malformed or unsafe (fail closed). */
export function readGitHubAppConfig(home: string, entity: string): GitHubAppConfigRead {
  const path = join(home, '.config', 'team', 'entities', entity, 'identity.yaml');
  let text: string;
  try {
    const info = lstatSync(path);
    if (!info.isFile() || (info.mode & 0o022) !== 0) {
      return { kind: 'invalid', why: `${path} is a link or writable by others` };
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'invalid', why: `${path} cannot be read` };
  }
  let root: unknown;
  try {
    root = toValue(parseYaml(text));
  } catch {
    return { kind: 'invalid', why: `${path} cannot be parsed` };
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    return { kind: 'invalid', why: `${path} is not a YAML map` };
  }
  const raw = (root as { github_app?: unknown }).github_app;
  if (raw === undefined || raw === null) return { kind: 'absent' };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'invalid', why: `${path}: github_app must be a map` };
  }
  const map = raw as Record<string, unknown>;
  const appIdRaw = typeof map.app_id === 'number' && Number.isSafeInteger(map.app_id)
    ? String(map.app_id)
    : typeof map.app_id === 'string'
      ? map.app_id.trim()
      : '';
  if (!APP_ID_PATTERN.test(appIdRaw)) {
    return { kind: 'invalid', why: `${path}: github_app.app_id must be a positive integer` };
  }
  const keychainRaw = map.keychain === undefined ? `${entity}-github-app-key` : map.keychain;
  if (typeof keychainRaw !== 'string' || !ENTRY_WORD.test(keychainRaw)) {
    return { kind: 'invalid', why: `${path}: github_app.keychain must be a plain entry name` };
  }
  const secretRaw = map.secret === undefined ? GITHUB_APP_PRIVATE_KEY_SECRET : map.secret;
  if (typeof secretRaw !== 'string' || !ENTRY_WORD.test(secretRaw)) {
    return { kind: 'invalid', why: `${path}: github_app.secret must be a plain entry name` };
  }
  const config: GitHubAppConfig = { appId: appIdRaw, keychain: keychainRaw, secret: secretRaw };
  if (map.api_url !== undefined) {
    if (typeof map.api_url !== 'string' || !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?(?:\/.*)?$/.test(map.api_url)) {
      return { kind: 'invalid', why: `${path}: github_app.api_url must be an https URL` };
    }
    config.apiBase = map.api_url.replace(/\/+$/, '');
  }
  return { kind: 'ok', config };
}

/** Strictly parses a `github.com` remote URL into lowercase `{ owner, repo, fullName }`, or null. */
export function parseGithubOrigin(text: string): { owner: string; repo: string; fullName: string } | null {
  const value = text.trim().replace(/\/+$/, '');
  const found = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+)\/([^/\s]+)$/i.exec(value);
  if (!found) return null;
  const owner = found[1]!.toLowerCase();
  const repo = found[2]!.replace(/\.git$/i, '').toLowerCase();
  const fullName = `${owner}/${repo}`;
  return GITHUB_ORIGIN_REPO.test(fullName) ? { owner, repo, fullName } : null;
}

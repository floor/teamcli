// GitHub App installation-token minter (#775): daemon-only, down-scoped to one repo and role.
import { hostedCommit } from '../host/request-scope.ts';
import type { SecretStore } from '../secrets/store.ts';
import { DEFAULT_GITHUB_API_BASE, type GitHubAppConfig } from './config.ts';
import { signAppJwt } from './jwt.ts';
import { rolePermissions, type AppRole, type GitHubAppPermissions } from './roles.ts';

const REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const APP_TOKEN_PREFIX = 'ghs_';
const MINT_TIMEOUT_MS = 10_000;

export type MintTokenInput = {
  config: GitHubAppConfig;
  store: SecretStore | null;
  owner: string;
  repo: string;
  role: AppRole;
  localAccount?: string;
  nowSec?: number;
  fetchImpl?: typeof fetch;
};

export type MintTokenResult =
  | {
      ok: true;
      token: string;
      expiresAt: string;
      installationId: number;
      permissions: GitHubAppPermissions;
      repo: string;
    }
  | { ok: false; why: string };

/** Classifies non-OK GitHub REST API responses per GitHub's documented status/header rules:
 *  - 401: authentication rejected
 *  - 404: installation/repository not found
 *  - 429 or 403 with `x-ratelimit-remaining: 0`, `retry-after`, or rate-limit body message: rate-limited
 *  - 403 without rate-limit indicators: permission denied
 *  - 422: unprocessable/rejected permissions or repository request (not unreachable) */
async function classifyGitHubError(res: Response, notFoundText: string): Promise<string> {
  if (res.status === 401) {
    return 'GitHub App token mint failed: authentication rejected (HTTP 401)';
  }
  if (res.status === 404) {
    return notFoundText;
  }
  if (res.status === 429) {
    const retryAfter = res.headers.get('retry-after');
    const reset = res.headers.get('x-ratelimit-reset');
    const detail = retryAfter ? ` (retry after ${retryAfter}s)` : reset ? ` (resets at ${reset})` : '';
    return `GitHub App token mint rate-limited${detail}`;
  }
  if (res.status === 403) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    const retryAfter = res.headers.get('retry-after');
    const reset = res.headers.get('x-ratelimit-reset');
    let bodyMessage = '';
    try {
      const parsed = await res.json() as { message?: unknown };
      if (typeof parsed.message === 'string') bodyMessage = parsed.message;
    } catch { /* non-JSON body */ }
    const isRateLimit = remaining === '0' || retryAfter !== null || /rate limit/i.test(bodyMessage);
    if (isRateLimit) {
      const detail = retryAfter ? ` (retry after ${retryAfter}s)` : reset ? ` (resets at ${reset})` : '';
      return `GitHub App token mint rate-limited${detail}`;
    }
    return 'GitHub App token mint failed: permission denied (HTTP 403)';
  }
  if (res.status === 422) {
    return 'GitHub App token mint rejected: requested permissions or repository not permitted (HTTP 422)';
  }
  return `GitHub App token mint failed: GitHub API unreachable (HTTP ${res.status})`;
}

/** Mints a 1-hour GitHub App installation token down-scoped to a single repository and role.
 *  Fails closed with a single plain line on any error; never leaks keys, JWTs, or tokens. */
export async function mintInstallationToken(input: MintTokenInput): Promise<MintTokenResult> {
  const permissions = rolePermissions(input.role);
  if (permissions === null) {
    return { ok: false, why: `GitHub App token mint refused: unrecognized seat role` };
  }
  if (!REPO_SEGMENT.test(input.owner) || !REPO_SEGMENT.test(input.repo)) {
    return { ok: false, why: 'GitHub App token mint refused: invalid repository name' };
  }
  if (input.store === null) {
    return { ok: false, why: "GitHub App private key unavailable: the system's secret store is not available on this platform" };
  }
  const keyRead = await input.store.read({
    keychain: input.config.keychain,
    ...(input.localAccount ? { keychainAccount: input.localAccount } : {}),
    secret: input.config.secret,
    multiline: true,
  });
  if (!keyRead.ok) {
    return { ok: false, why: `GitHub App private key unavailable in the system's secret store (${keyRead.reason})` };
  }

  let jwt: string;
  try {
    jwt = signAppJwt(input.config.appId, keyRead.value, input.nowSec);
  } catch (error) {
    return { ok: false, why: (error as Error).message };
  }

  const doFetch = input.fetchImpl ?? fetch;
  const apiBase = (input.config.apiBase ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, '');
  const fullRepo = `${input.owner.toLowerCase()}/${input.repo.toLowerCase()}`;
  const headers = {
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'teamcli',
  };

  let installRes: Response;
  try {
    hostedCommit('fetch');
    installRes = await doFetch(
      `${apiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/installation`,
      { method: 'GET', headers, signal: AbortSignal.timeout(MINT_TIMEOUT_MS) },
    );
  } catch {
    return { ok: false, why: 'GitHub App token mint failed: GitHub API unreachable' };
  }
  if (!installRes.ok) {
    return { ok: false, why: await classifyGitHubError(installRes, `GitHub App is not installed on ${fullRepo}`) };
  }

  let installationId: number;
  try {
    const body = await installRes.json() as { id?: unknown };
    if (typeof body.id !== 'number' || !Number.isSafeInteger(body.id) || body.id <= 0) {
      return { ok: false, why: 'GitHub App token mint failed: invalid installation response' };
    }
    installationId = body.id;
  } catch {
    return { ok: false, why: 'GitHub App token mint failed: unreadable installation response' };
  }

  let tokenRes: Response;
  try {
    hostedCommit('fetch');
    tokenRes = await doFetch(
      `${apiBase}/app/installations/${installationId}/access_tokens`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ repositories: [input.repo], permissions }),
        signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
      },
    );
  } catch {
    return { ok: false, why: 'GitHub App token mint failed: GitHub API unreachable' };
  }
  if (tokenRes.status !== 201) {
    return { ok: false, why: await classifyGitHubError(tokenRes, `GitHub App installation not found for ${fullRepo}`) };
  }

  try {
    const body = await tokenRes.json() as { token?: unknown; expires_at?: unknown };
    if (typeof body.token !== 'string' || !body.token.startsWith(APP_TOKEN_PREFIX) || /[\s"'\\]/.test(body.token)
      || typeof body.expires_at !== 'string' || !Number.isFinite(Date.parse(body.expires_at))) {
      return { ok: false, why: 'GitHub App token mint failed: malformed installation token response' };
    }
    return {
      ok: true,
      token: body.token,
      expiresAt: body.expires_at,
      installationId,
      permissions,
      repo: fullRepo,
    };
  } catch {
    return { ok: false, why: 'GitHub App token mint failed: unreadable installation token response' };
  }
}

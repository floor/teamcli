// Milestone 1: GitHub App token minter core (#775) — synthetic RSA key, fake SecretStore, fake GitHub HTTP server only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGitHubAppConfig, parseGithubOrigin } from '../src/github-app/config.ts';
import { decodeAppPrivateKey, signAppJwt } from '../src/github-app/jwt.ts';
import { rolePermissions, resolveSeatAppRole } from '../src/github-app/roles.ts';
import { mintInstallationToken } from '../src/github-app/mint.ts';
import { readSeatHostsToken, removeSeatHostsDir, seatGhConfigDir, writeSeatHostsFile } from '../src/github-app/hosts.ts';
import { maskSecretRows, maskSecretsLine } from '../src/file/secrets.ts';
import { darwinSecretStore, keyOf } from '../src/secrets/store-darwin.ts';
import type { SecretStore } from '../src/secrets/store.ts';
import type { TeamFile } from '../src/file/types.ts';

const { privateKey: TEST_PEM, publicKey: TEST_PUB } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function fakeStore(value: string | null, reason = 'entry absent'): SecretStore {
  return {
    read: async () => (value !== null ? { ok: true, value } : { ok: false, reason }),
    lookupCommand: () => ({ ok: false, reason: 'never exposed to seat shell' }),
  };
}

describe('GitHub App JWT signing', () => {
  test('signs RS256 JWT with iss, iat = now - 60, exp = now + 600 and verifies against public key', () => {
    const nowSec = 1_765_380_000;
    const jwt = signAppJwt('424242', TEST_PEM, nowSec);
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload).toEqual({ iat: nowSec - 60, exp: nowSec + 600, iss: '424242' });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    expect(verifier.verify(TEST_PUB, Buffer.from(parts[2]!, 'base64url'))).toBe(true);
  });

  test('refuses non-numeric appId or non-PEM key without leaking key material', () => {
    expect(() => signAppJwt('not-a-number', TEST_PEM)).toThrow();
    try {
      signAppJwt('424242', 'SECRET_LEAK_SENTINEL_12345');
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as Error).message).not.toContain('SECRET_LEAK_SENTINEL_12345');
    }
  });

  test('decodeAppPrivateKey strictly requires a complete PEM block with matching END and rejects malformed inputs', () => {
    const headerOnly = '-----BEGIN PRIVATE KEY-----';
    const noEnd = `-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(128)}`;
    const shortBody = '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----';
    const nonBase64Body = `-----BEGIN PRIVATE KEY-----\n${'!@#$'.repeat(32)}\n-----END PRIVATE KEY-----`;
    const extraBefore = `noise line\n${TEST_PEM}`;
    const extraAfter = `${TEST_PEM}\ntrailing noise`;
    const mismatchedEnd = `-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(128)}\n-----END PRIVATE KEY-----`;
    const b64HeaderOnly = Buffer.from(`${headerOnly}\n${'padding-not-a-block'.repeat(4)}`, 'utf8').toString('base64');

    for (const bad of [headerOnly, noEnd, shortBody, nonBase64Body, extraBefore, extraAfter, mismatchedEnd, b64HeaderOnly]) {
      expect(decodeAppPrivateKey(bad), `expected null for ${JSON.stringify(bad.slice(0, 48))}`).toBeNull();
    }
    expect(decodeAppPrivateKey(TEST_PEM)).not.toBeNull();
  });
});

describe('GitHub App role permission down-scoping', () => {
  test('maps lead, builder, reviewer/tester, operator strictly without unused actions/checks and reads team.operator', () => {
    expect(rolePermissions('lead')).toEqual({
      metadata: 'read', issues: 'write', pull_requests: 'write', contents: 'read',
    });
    expect(rolePermissions('builder')).toEqual({
      metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read',
    });
    expect(rolePermissions('reviewer')).toEqual({
      metadata: 'read', pull_requests: 'write', issues: 'read', contents: 'read',
    });
    expect(rolePermissions('operator')).toEqual({
      metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read',
    });
    expect(rolePermissions('admin' as never)).toBeNull();

    const team = {
      orchestrator: 'coord',
      operator: 'merger-1',
      seats: [
        { name: 'coord', role: 'coordinator' },
        { name: 'b1', role: 'implementer' },
        { name: 'r1', role: 'reviewer' },
        { name: 't1', role: 'tester' },
        { name: 'op1', role: 'operator' },
        { name: 'merger-1', role: 'reviewer' },
        { name: 'x1', role: 'mystery' },
      ],
    } as unknown as TeamFile;
    expect(resolveSeatAppRole(team, 'coord')).toBe('lead');
    expect(resolveSeatAppRole(team, 'b1')).toBe('builder');
    expect(resolveSeatAppRole(team, 'r1')).toBe('reviewer');
    expect(resolveSeatAppRole(team, 't1')).toBe('reviewer');
    expect(resolveSeatAppRole(team, 'op1')).toBe('operator');
    expect(resolveSeatAppRole(team, 'merger-1')).toBe('operator');
    expect(resolveSeatAppRole(team, 'x1')).toBeNull();
    expect(resolveSeatAppRole(team, 'absent')).toBeNull();
  });
});

describe('GitHub App entity config & origin parsing', () => {
  test('returns absent when github_app is omitted, ok when valid, invalid on bad app_id', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-cfg-')));
    try {
      const entDir = join(home, '.config', 'team', 'entities', 'floor');
      mkdirSync(entDir, { recursive: true });
      const idPath = join(entDir, 'identity.yaml');
      writeFileSync(idPath, 'github:\n  account: floor\n', { mode: 0o600 });
      expect(readGitHubAppConfig(home, 'floor')).toEqual({ kind: 'absent' });

      writeFileSync(idPath, 'github:\n  account: floor\ngithub_app:\n  app_id: 98765\n  keychain: floor-app-key\n', { mode: 0o600 });
      expect(readGitHubAppConfig(home, 'floor')).toEqual({
        kind: 'ok',
        config: { appId: '98765', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY' },
      });

      writeFileSync(idPath, 'github_app:\n  app_id: abc\n', { mode: 0o600 });
      expect(readGitHubAppConfig(home, 'floor').kind).toBe('invalid');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('parses github.com origins strictly and rejects non-github hosts', () => {
    expect(parseGithubOrigin('https://github.com/floor/material.git')).toEqual({ owner: 'floor', repo: 'material', fullName: 'floor/material' });
    expect(parseGithubOrigin('git@github.com:Floor/TeamCLI.git')).toEqual({ owner: 'floor', repo: 'teamcli', fullName: 'floor/teamcli' });
    expect(parseGithubOrigin('https://gitlab.com/floor/material.git')).toBeNull();
  });
});

describe('GitHub App installation token minting (fake GitHub server)', () => {
  let server: ReturnType<typeof Bun.serve>;
  let apiBase: string;
  let lastPostBody: unknown = null;
  let mode: 'ok' | '401' | '403-perm' | '403-primary' | '403-secondary' | '404' | '422' | '429' | '500' = 'ok';

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/repos/floor/material/installation' && req.method === 'GET') {
          if (mode === '401') return new Response('Unauthorized', { status: 401 });
          if (mode === '403-perm') return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
          if (mode === '403-primary') {
            return Response.json(
              { message: 'API rate limit exceeded' },
              { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1765383600' } },
            );
          }
          if (mode === '403-secondary') {
            return Response.json(
              { message: 'You have exceeded a secondary rate limit.' },
              { status: 403, headers: { 'retry-after': '60' } },
            );
          }
          if (mode === '404') return new Response('Not Found', { status: 404 });
          if (mode === '429') return new Response('Rate limited', { status: 429, headers: { 'x-ratelimit-reset': '1765383600' } });
          if (mode === '500') return new Response('Server error', { status: 500 });
          return Response.json({ id: 777111 });
        }
        if (url.pathname === '/app/installations/777111/access_tokens' && req.method === 'POST') {
          if (mode === '422') {
            return Response.json({ message: 'The permissions requested are not granted to this installation.' }, { status: 422 });
          }
          lastPostBody = await req.json();
          return Response.json(
            { token: 'ghs_testSyntheticToken123456', expires_at: '2026-12-10T18:00:00Z' },
            { status: 201 },
          );
        }
        return new Response('unexpected', { status: 404 });
      },
    });
    apiBase = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => { server.stop(true); });

  test('mints down-scoped 1h token pinned to single own repo and exact role permissions', async () => {
    mode = 'ok';
    lastPostBody = null;
    const res = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.token).toBe('ghs_testSyntheticToken123456');
    expect(res.expiresAt).toBe('2026-12-10T18:00:00Z');
    expect(lastPostBody).toEqual({
      repositories: ['material'],
      permissions: {
        metadata: 'read', issues: 'write', pull_requests: 'write', contents: 'read',
      },
    });
  });

  test('fails closed on missing key, 404 not installed, 429 rate-limit, and 500 error', async () => {
    const missingKey = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(null),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.why).toContain('secret store');

    mode = '404';
    const notInstalled = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(notInstalled.ok).toBe(false);
    if (!notInstalled.ok) expect(notInstalled.why).toContain('not installed on floor/material');

    mode = '429';
    const limited = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(limited.ok).toBe(false);
    if (!limited.ok) expect(limited.why).toContain('rate-limited');

    mode = '401';
    const authFail = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(authFail.ok).toBe(false);
    if (!authFail.ok) {
      expect(authFail.why).toContain('authentication');
      expect(authFail.why).not.toContain('unreachable');
    }

    mode = '500';
    const serverErr = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(serverErr.ok).toBe(false);
    if (!serverErr.ok) expect(serverErr.why).toContain('unreachable');

    mode = '403-perm';
    const permErr = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(permErr.ok).toBe(false);
    if (!permErr.ok) {
      expect(permErr.why).toContain('permission');
      expect(permErr.why).not.toContain('rate-limited');
    }

    mode = '403-primary';
    const primaryLim = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(primaryLim.ok).toBe(false);
    if (!primaryLim.ok) expect(primaryLim.why).toContain('rate-limited');

    mode = '403-secondary';
    const secondaryLim = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(secondaryLim.ok).toBe(false);
    if (!secondaryLim.ok) expect(secondaryLim.why).toContain('rate-limited');

    mode = '422';
    const unprocessable = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(TEST_PEM),
      owner: 'floor',
      repo: 'material',
      role: 'lead',
    });
    expect(unprocessable.ok).toBe(false);
    if (!unprocessable.ok) {
      expect(unprocessable.why).toContain('422');
      expect(unprocessable.why).not.toContain('unreachable');
    }
  });

  test('accepts a single-line base64-encoded PEM that passes darwin keyOf and mints a valid token', async () => {
    mode = 'ok';
    const b64Pem = Buffer.from(TEST_PEM, 'utf8').toString('base64');
    // Multi-line PEM is rejected by darwin keyOf; single-line base64 passes keyOf (0x21-0x7e, <=4096B).
    expect(keyOf(TEST_PEM).ok).toBe(false);
    const checked = keyOf(`${b64Pem}\n`);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const minted = await mintInstallationToken({
      config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
      store: fakeStore(checked.key),
      owner: 'floor',
      repo: 'material',
      role: 'builder',
    });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;
    expect(minted.token).toBe('ghs_testSyntheticToken123456');
    expect(minted.permissions.contents).toBe('write');
  });

  test('accepts raw multi-line PEM and space-collapsed PEM via darwinSecretStore without terminal encoding', async () => {
    mode = 'ok';
    const spaceCollapsedPem = TEST_PEM.trim().replace(/\r?\n+/g, ' ');
    for (const rawOutput of [`${TEST_PEM}\n`, `${spaceCollapsedPem}\n`]) {
      const store = darwinSecretStore({
        runner: async () => ({ ok: true, stdout: rawOutput }),
        probe: () => 0,
      });
      const minted = await mintInstallationToken({
        config: { appId: '424242', keychain: 'floor-app-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase },
        store,
        owner: 'floor',
        repo: 'material',
        role: 'builder',
      });
      expect(minted.ok).toBe(true);
      if (minted.ok) {
        expect(minted.token).toBe('ghs_testSyntheticToken123456');
      }
    }
  });
});

describe('Per-seat hosts.yml atomic write, mode 0600, expiry check, and cleanup', () => {
  test('writes 0700 dir + 0600 hosts.yml, reads valid token, refuses expired or symlink, and cleans up', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-hosts-')));
    try {
      const dir = seatGhConfigDir(home, 'material', 'lead-1');
      const now = Date.parse('2026-12-10T17:00:00Z');
      writeSeatHostsFile(dir, {
        token: 'ghs_seatTokenABC123',
        expiresAt: '2026-12-10T18:00:00Z',
        role: 'lead',
        repo: 'floor/material',
        account: 'floor-team-seats[bot]',
      }, now);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, 'hosts.yml')).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(dir, 'token-meta.json'), 'utf8')).not.toContain('ghs_seatTokenABC123');

      const valid = readSeatHostsToken(dir, now + 60_000);
      expect(valid).toEqual({ ok: true, token: 'ghs_seatTokenABC123', expiresAt: '2026-12-10T18:00:00Z' });

      const expired = readSeatHostsToken(dir, Date.parse('2026-12-10T18:01:00Z'));
      expect(expired.ok).toBe(false);

      const linkDir = join(home, 'link-hosts');
      symlinkSync(dir, linkDir);
      expect(readSeatHostsToken(linkDir, now + 60_000).ok).toBe(false);

      removeSeatHostsDir(dir);
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Secret masker covers dotted stateless ghs_ tokens and JWTs', () => {
  test('masks dotted ghs_ tokens and signed RS256 JWTs completely on a single line and across wrapped rows', () => {
    const dottedGhs = 'ghs_statelessPart1.segmentTwoABC123.tailSegmentXYZ987';
    const maskedGhs = maskSecretsLine(`Authorization: token ${dottedGhs}.`);
    expect(maskedGhs).not.toContain('ghs_');
    expect(maskedGhs).not.toContain('segmentTwoABC123');
    expect(maskedGhs).not.toContain('tailSegmentXYZ987');
    expect(maskedGhs).toContain('[masked].');

    const jwt = signAppJwt('424242', TEST_PEM, 1_765_380_000);
    const [hdr, pay, sig] = jwt.split('.') as [string, string, string];
    const maskedJwt = maskSecretsLine(`Authorization: Bearer ${jwt}`);
    expect(maskedJwt).not.toContain(hdr);
    expect(maskedJwt).not.toContain(pay);
    expect(maskedJwt).not.toContain(sig);
    expect(maskedJwt).toContain('[masked]');

    const wrapped = maskSecretRows([`Bearer ${jwt.slice(0, 30)}`, jwt.slice(30)]);
    expect(wrapped.join('')).not.toContain(hdr);
    expect(wrapped.join('')).not.toContain(pay);
    expect(wrapped.join('')).not.toContain(sig);
  });
});

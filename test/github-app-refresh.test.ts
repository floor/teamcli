// Milestone 2: GitHub App 45-min refresh and seat/session token cleanup (#775).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GITHUB_APP_REFRESH_LEAD_MS,
  cleanupSessionAppTokens,
  mintOrRefreshSeatToken,
  needsTokenRefresh,
  refreshTeamAppTokens,
} from '../src/github-app/refresh.ts';
import { readSeatHostsToken, seatGhConfigDir, writeSeatHostsFile } from '../src/github-app/hosts.ts';
import { runDown } from '../src/commands/down.ts';
import type { SecretStore } from '../src/secrets/store.ts';
import { gitEnv, testIo } from './helpers.ts';

const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function fakeStore(value: string | null): SecretStore {
  return {
    read: async () => (value !== null ? { ok: true, value } : { ok: false, reason: 'absent' }),
    lookupCommand: () => ({ ok: false, reason: 'never exposed' }),
  };
}

describe('GitHub App refresh scheduling and cleanup', () => {
  let server: ReturnType<typeof Bun.serve>;
  let apiBase: string;
  let mintSeq = 0;
  let mintNowMs = Date.parse('2026-12-10T17:00:00Z');
  const mintedRequests: { repositories: string[]; permissions: Record<string, string> }[] = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/repos/floor/material/installation' && req.method === 'GET') {
          return Response.json({ id: 555000 });
        }
        if (url.pathname === '/app/installations/555000/access_tokens' && req.method === 'POST') {
          mintSeq += 1;
          const body = await req.json() as { repositories: string[]; permissions: Record<string, string> };
          mintedRequests.push(body);
          const expiresAt = new Date(mintNowMs + 60 * 60_000).toISOString();
          return Response.json({ token: `ghs_refreshToken_${mintSeq}`, expires_at: expiresAt }, { status: 201 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    apiBase = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => { server.stop(true); });

  test('needsTokenRefresh triggers at 45 min (15 min before 1h expiry) or on role/repo change', () => {
    const t0 = Date.parse('2026-12-10T17:00:00Z');
    const meta = {
      expiresAt: new Date(t0 + 60 * 60_000).toISOString(),
      mintedAt: new Date(t0).toISOString(),
      role: 'lead' as const,
      repo: 'floor/material',
    };
    expect(GITHUB_APP_REFRESH_LEAD_MS).toBe(15 * 60_000);
    expect(needsTokenRefresh(null, 'lead', 'floor/material', t0)).toBe(true);
    expect(needsTokenRefresh(meta, 'lead', 'floor/material', t0 + 44 * 60_000)).toBe(false);
    expect(needsTokenRefresh(meta, 'lead', 'floor/material', t0 + 45 * 60_000)).toBe(true);
    expect(needsTokenRefresh(meta, 'builder', 'floor/material', t0 + 10 * 60_000)).toBe(true);
    expect(needsTokenRefresh(meta, 'lead', 'floor/other', t0 + 10 * 60_000)).toBe(true);
  });

  test('mintOrRefreshSeatToken skips when fresh, refreshes atomically at 45 min, and logs no secrets', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-ref-')));
    try {
      mintSeq = 0;
      mintNowMs = Date.parse('2026-12-10T17:00:00Z');
      const logs: string[] = [];
      const config = { appId: '424242', keychain: 'floor-key', secret: 'GITHUB_APP_PRIVATE_KEY', apiBase };
      const first = await mintOrRefreshSeatToken({
        home, session: 'material', seat: 'lead-1', role: 'lead', owner: 'floor', repo: 'material',
        config, store: fakeStore(TEST_PEM), nowMs: mintNowMs, log: (l) => logs.push(l),
      });
      expect(first.ok).toBe(true);
      expect(mintSeq).toBe(1);
      const dir = seatGhConfigDir(home, 'material', 'lead-1');
      expect(readSeatHostsToken(dir, mintNowMs + 1000)).toEqual({
        ok: true, token: 'ghs_refreshToken_1', expiresAt: new Date(mintNowMs + 60 * 60_000).toISOString(),
      });

      // At 30 min: still fresh, no mint.
      const mid = await mintOrRefreshSeatToken({
        home, session: 'material', seat: 'lead-1', role: 'lead', owner: 'floor', repo: 'material',
        config, store: fakeStore(TEST_PEM), nowMs: mintNowMs + 30 * 60_000, log: (l) => logs.push(l),
      });
      expect(mid.ok).toBe(true);
      expect(mintSeq).toBe(1);

      // At 45 min: refreshes atomically.
      mintNowMs += 45 * 60_000;
      const refreshed = await mintOrRefreshSeatToken({
        home, session: 'material', seat: 'lead-1', role: 'lead', owner: 'floor', repo: 'material',
        config, store: fakeStore(TEST_PEM), nowMs: mintNowMs, log: (l) => logs.push(l),
      });
      expect(refreshed.ok).toBe(true);
      expect(mintSeq).toBe(2);
      expect(readSeatHostsToken(dir, mintNowMs + 1000)).toEqual({
        ok: true, token: 'ghs_refreshToken_2', expiresAt: new Date(mintNowMs + 60 * 60_000).toISOString(),
      });
      expect(logs.join('\n')).not.toContain('ghs_');
      expect(logs.join('\n')).not.toContain('BEGIN');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('refreshTeamAppTokens refreshes active seats, removes stopped/stale seat dirs, and cleanupSessionAppTokens clears all', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-team-')));
    try {
      const home = join(base, 'home');
      const root = join(base, 'repo');
      mkdirSync(join(home, '.config', 'team', 'entities', 'floor'), { recursive: true });
      mkdirSync(join(root, '.agents'), { recursive: true });
      writeFileSync(
        join(home, '.config', 'team', 'entities', 'floor', 'identity.yaml'),
        `github_app:\n  app_id: 424242\n  keychain: floor-key\n`,
        { mode: 0o600 },
      );
      const teamYaml = [
        'format: 1',
        'project: material',
        'entity: floor',
        'session: material',
        'operator: lead-1',
        'workspace:',
        '  mode: shared',
        'seats:',
        '  - name: lead-1',
        '    role: coordinator',
        '    cli: claude-code',
        '    vendor: test',
        '    model: Test',
        '    version: "1"',
        '    launch: claude',
        '    leads: true',
        '  - name: builder-1',
        '    role: implementer',
        '    cli: claude-code',
        '    vendor: test',
        '    model: Test',
        '    version: "1"',
        '    launch: claude',
        '  - name: parked-1',
        '    role: reviewer',
        '    cli: claude-code',
        '    vendor: test',
        '    model: Test',
        '    version: "1"',
        '    launch: claude',
        '    stopped: true',
        '',
      ].join('\n');
      writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml);
      execFileSync('git', ['init', '-q', root], { env: gitEnv() });
      execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/floor/material.git'], { env: gitEnv() });

      // Pre-create stale token dirs for parked-1 and a removed seat ghost-1.
      const parkedDir = seatGhConfigDir(home, 'material', 'parked-1');
      const ghostDir = seatGhConfigDir(home, 'material', 'ghost-1');
      mkdirSync(parkedDir, { recursive: true, mode: 0o700 });
      mkdirSync(ghostDir, { recursive: true, mode: 0o700 });

      mintSeq = 0;
      mintedRequests.length = 0;
      mintNowMs = Date.parse('2026-12-10T17:00:00Z');
      const logs: string[] = [];
      await refreshTeamAppTokens({
        home, root, nowMs: mintNowMs, store: fakeStore(TEST_PEM), apiBaseOverride: apiBase, log: (l) => logs.push(l),
      });

      expect(mintSeq).toBe(2);
      expect(readSeatHostsToken(seatGhConfigDir(home, 'material', 'lead-1'), mintNowMs + 1000).ok).toBe(true);
      expect(readSeatHostsToken(seatGhConfigDir(home, 'material', 'builder-1'), mintNowMs + 1000).ok).toBe(true);
      expect(existsSync(parkedDir)).toBe(false);
      expect(existsSync(ghostDir)).toBe(false);
      expect(logs.join('\n')).not.toContain('ghs_');

      cleanupSessionAppTokens(home, 'material');
      expect(existsSync(seatGhConfigDir(home, 'material', 'lead-1'))).toBe(false);
      expect(existsSync(seatGhConfigDir(home, 'material', 'builder-1'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('team down removes per-seat GitHub App token dirs for the stopped session', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-down-')));
    try {
      const home = join(base, 'home');
      const root = join(base, 'repo');
      mkdirSync(join(root, '.agents'), { recursive: true });
      mkdirSync(home, { recursive: true });
      const teamYaml = [
        'format: 1',
        'project: material',
        'session: material',
        'operator: lead-1',
        'workspace:',
        '  mode: shared',
        'seats:',
        '  - name: lead-1',
        '    role: coordinator',
        '    cli: claude-code',
        '    vendor: test',
        '    model: Test',
        '    version: "1"',
        '    launch: claude',
        '    leads: true',
        '',
      ].join('\n');
      writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml);
      execFileSync('git', ['init', '-q', root], { env: gitEnv() });

      const seatDir = seatGhConfigDir(home, 'material', 'lead-1');
      writeSeatHostsFile(seatDir, {
        token: 'ghs_lingeringToken123',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        role: 'lead',
        repo: 'floor/material',
      });
      expect(existsSync(seatDir)).toBe(true);

      const io = testIo(root, { kind: 'owner' });
      io.env = { HOME: home };
      const code = await runDown([], io, {
        home,
        now: () => new Date('2026-12-10T17:40:00Z'),
        sessionRunning: () => false,
        agents: () => [],
        alive: () => false,
        screen: () => ({ kind: 'idle' }),
        screenText: () => '',
        status: () => 'idle',
        foreground: () => ['zsh'],
      });
      expect(code).toBe(0);
      expect(existsSync(seatDir)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('malformed token for one seat skips that seat, logs one line, and continues refreshing remaining seats', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-malformed-')));
    try {
      const home = join(base, 'home');
      const root = join(base, 'repo');
      mkdirSync(join(home, '.config', 'team', 'entities', 'floor'), { recursive: true });
      mkdirSync(join(root, '.agents'), { recursive: true });
      writeFileSync(
        join(home, '.config', 'team', 'entities', 'floor', 'identity.yaml'),
        'github_app:\n  app_id: 424242\n  keychain: floor-key\n',
        { mode: 0o600 },
      );
      const teamYaml = [
        'format: 1',
        'project: material',
        'entity: floor',
        'session: material',
        'operator: lead-1',
        'workspace:',
        '  mode: shared',
        'seats:',
        '  - name: lead-1',
        '    role: coordinator',
        '    cli: claude-code',
        '    vendor: test',
        '    model: Test',
        '    version: "1"',
        '    launch: claude',
        '    leads: true',
        '  - name: builder-1',
        '    role: implementer',
        '    cli: claude-code',
        '    vendor: test',
        '    model: Test',
        '    version: "1"',
        '    launch: claude',
        '',
      ].join('\n');
      writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml);
      execFileSync('git', ['init', '-q', root], { env: gitEnv() });
      execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/floor/material.git'], { env: gitEnv() });

      let callNum = 0;
      const nowMs = Date.parse('2026-12-10T17:00:00Z');
      const fakeFetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/installation')) return Response.json({ id: 555000 });
        callNum += 1;
        const tok = callNum === 1 ? 'ghs_malformed token with spaces' : 'ghs_validSecondSeatToken';
        return Response.json({ token: tok, expires_at: new Date(nowMs + 3600_000).toISOString() }, { status: 201 });
      }) as typeof fetch;

      const logs: string[] = [];
      await refreshTeamAppTokens({
        home, root, nowMs, store: fakeStore(TEST_PEM), fetchImpl: fakeFetch, log: (l) => logs.push(l),
      });
      expect(readSeatHostsToken(seatGhConfigDir(home, 'material', 'lead-1'), nowMs + 1000).ok).toBe(false);
      expect(readSeatHostsToken(seatGhConfigDir(home, 'material', 'builder-1'), nowMs + 1000)).toEqual({
        ok: true, token: 'ghs_validSecondSeatToken', expiresAt: new Date(nowMs + 3600_000).toISOString(),
      });
      expect(logs.some((l) => l.includes('[lead-1]') && l.includes('result=refused'))).toBe(true);
      expect(logs.join('\n')).not.toContain('ghs_');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('refreshTeamAppTokens refuses non-github.com origin remotes (uses parseGithubOrigin)', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-non-gh-')));
    try {
      const home = join(base, 'home');
      const root = join(base, 'repo');
      mkdirSync(join(home, '.config', 'team', 'entities', 'floor'), { recursive: true });
      mkdirSync(join(root, '.agents'), { recursive: true });
      writeFileSync(
        join(home, '.config', 'team', 'entities', 'floor', 'identity.yaml'),
        `github_app:\n  app_id: 424242\n  keychain: floor-key\n`,
        { mode: 0o600 },
      );
      const teamYaml = [
        'format: 1',
        'project: material',
        'entity: floor',
        'session: material',
        'operator: lead-1',
        'workspace:',
        '  mode: shared',
        'seats:',
        '  - name: lead-1',
        '    role: coordinator',
        '    cli: claude-code',
        '    vendor: test',
        '    model: Test',
        '    version: "1"',
        '    launch: claude',
        '    leads: true',
        '',
      ].join('\n');
      writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml);
      execFileSync('git', ['init', '-q', root], { env: gitEnv() });
      execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://gitlab.com/floor/material.git'], { env: gitEnv() });

      let fetched = 0;
      const logs: string[] = [];
      const nowMs = Date.parse('2026-12-10T17:00:00Z');
      await refreshTeamAppTokens({
        home, root, nowMs, store: fakeStore(TEST_PEM),
        fetchImpl: (async () => { fetched += 1; return new Response('nope', { status: 500 }); }) as unknown as typeof fetch,
        log: (l) => logs.push(l),
      });
      expect(fetched).toBe(0);
      expect(logs.some((l) => l.includes('result=refused') && l.includes('origin'))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

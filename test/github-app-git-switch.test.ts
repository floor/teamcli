// Milestone 4: `team git` / `team gh` coexistence with per-seat GitHub App tokens (#775).
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGitHub } from '../src/commands/git.ts';
import { seatGhConfigDir, writeSeatHostsFile } from '../src/github-app/hosts.ts';
import type { Io } from '../src/io.ts';
import type { SecretStore } from '../src/secrets/store.ts';

function makeIo(cwd: string, env: Record<string, string>): { io: Io; err: () => string } {
  let stderr = '';
  const io: Io = {
    cwd,
    env,
    stdinIsTTY: false,
    stdout: () => {},
    stderr: (chunk) => { stderr += chunk; },
  };
  return { io, err: () => stderr };
}

describe('team git / team gh coexistence with GitHub App (#775)', () => {
  test('uses per-seat 1h App token and NEVER reads entity PAT when github_app is configured', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-git-')));
    try {
      const entDir = join(home, '.config', 'team', 'entities', 'floor');
      mkdirSync(entDir, { recursive: true });
      writeFileSync(
        join(entDir, 'identity.yaml'),
        [
          'github:',
          '  account: floor',
          '  author_name: floor',
          '  author_email: floor@example.com',
          '  keychain: floor-entity-pat',
          'github_app:',
          '  app_id: 424242',
          '  keychain: floor-app-key',
          '',
        ].join('\n'),
        { mode: 0o600 },
      );
      const seatDir = seatGhConfigDir(home, 'material', 'lead-1');
      writeSeatHostsFile(seatDir, {
        token: 'ghs_seatRoleToken999',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        role: 'lead',
        repo: 'floor/material',
      });

      let storeReadCalled = false;
      const poisonStore: SecretStore = {
        read: async () => {
          storeReadCalled = true;
          return { ok: true, value: 'github_pat_BROADER_ENTITY_TOKEN_MUST_NOT_BE_USED' };
        },
        lookupCommand: () => ({ ok: false, reason: 'unused' }),
      };

      let capturedToken: string | undefined;
      const { io, err } = makeIo(home, { HOME: home, GH_CONFIG_DIR: seatDir });
      const code = await runGitHub('gh', ['pr', 'list'], io, {
        store: poisonStore,
        run: async (_bin, _args, _io, env) => { capturedToken = env.GH_TOKEN; return 0; },
      });
      expect(code).toBe(0);
      expect(err()).toBe('');
      expect(storeReadCalled).toBe(false);
      expect(capturedToken).toBe('ghs_seatRoleToken999');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('fails closed without falling back to entity PAT when seat token is missing, expired, or outside runtime dir', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-git-fail-')));
    try {
      const entDir = join(home, '.config', 'team', 'entities', 'floor');
      mkdirSync(entDir, { recursive: true });
      writeFileSync(
        join(entDir, 'identity.yaml'),
        [
          'github:',
          '  account: floor',
          '  author_name: floor',
          '  author_email: floor@example.com',
          '  keychain: floor-entity-pat',
          'github_app:',
          '  app_id: 424242',
          '',
        ].join('\n'),
        { mode: 0o600 },
      );

      let storeReadCalled = false;
      const poisonStore: SecretStore = {
        read: async () => {
          storeReadCalled = true;
          return { ok: true, value: 'github_pat_MUST_NOT_FALLBACK' };
        },
        lookupCommand: () => ({ ok: false, reason: 'unused' }),
      };

      // Missing GH_CONFIG_DIR -> refuses, never reads entity PAT.
      const missing = makeIo(home, { HOME: home });
      expect(await runGitHub('gh', ['pr', 'list'], missing.io, { store: poisonStore })).toBe(1);
      expect(storeReadCalled).toBe(false);

      // Expired seat token -> refuses, never reads entity PAT.
      const seatDir = seatGhConfigDir(home, 'material', 'lead-1');
      writeSeatHostsFile(seatDir, {
        token: 'ghs_expiredToken123',
        expiresAt: '2020-01-01T00:00:00Z',
        role: 'lead',
        repo: 'floor/material',
      });
      const expired = makeIo(home, { HOME: home, GH_CONFIG_DIR: seatDir });
      expect(await runGitHub('gh', ['pr', 'list'], expired.io, { store: poisonStore })).toBe(1);
      expect(expired.err()).toContain('expired');
      expect(storeReadCalled).toBe(false);

      // Outside runtime gh-tokens dir -> refuses.
      const outside = makeIo(home, { HOME: home, GH_CONFIG_DIR: home });
      expect(await runGitHub('gh', ['pr', 'list'], outside.io, { store: poisonStore })).toBe(1);
      expect(storeReadCalled).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('keeps default-off entity PAT path untouched when github_app is not configured', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-git-off-')));
    try {
      const entDir = join(home, '.config', 'team', 'entities', 'floor');
      mkdirSync(entDir, { recursive: true });
      writeFileSync(
        join(entDir, 'identity.yaml'),
        [
          'github:',
          '  account: floor',
          '  author_name: floor',
          '  author_email: floor@example.com',
          '  keychain: floor-entity-pat',
          '',
        ].join('\n'),
        { mode: 0o600 },
      );
      const fakeStore: SecretStore = {
        read: async () => ({ ok: true, value: 'github_pat_legacyEntityToken123' }),
        lookupCommand: () => ({ ok: false, reason: 'unused' }),
      };
      let capturedToken: string | undefined;
      const { io } = makeIo(home, { HOME: home });
      const code = await runGitHub('gh', ['pr', 'list'], io, {
        store: fakeStore,
        run: async (_bin, _args, _io, env) => { capturedToken = env.GH_TOKEN; return 0; },
      });
      expect(code).toBe(0);
      expect(capturedToken).toBe('github_pat_legacyEntityToken123');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

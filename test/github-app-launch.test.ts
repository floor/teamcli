// Milestone 3: GitHub App launch injection (`GH_CONFIG_DIR` + `GIT_CONFIG_COUNT=3` keeping `core.sshCommand=false`) (#775).
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubAppLaunchEnv } from '../src/github-app/launch.ts';
import { seatGhConfigDir } from '../src/github-app/hosts.ts';
import type { TeamFile } from '../src/file/types.ts';

function fakeTeam(overrides: Partial<TeamFile> = {}): TeamFile {
  return {
    project: 'material',
    entity: 'floor',
    session: 'material',
    orchestrator: 'lead-1',
    seats: [
      { name: 'lead-1', role: 'coordinator', cli: 'claude-code' },
      { name: 'builder-1', role: 'implementer', cli: 'claude-code' },
      { name: 'mystery-1', role: 'unknown-role', cli: 'claude-code' },
    ],
    ...overrides,
  } as unknown as TeamFile;
}

describe('GitHub App launch env injection (#775)', () => {
  test('returns absent when entity has no github_app configured', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-launch-')));
    try {
      const entDir = join(home, '.config', 'team', 'entities', 'floor');
      mkdirSync(entDir, { recursive: true });
      writeFileSync(join(entDir, 'identity.yaml'), 'github:\n  account: floor\n', { mode: 0o600 });
      expect(githubAppLaunchEnv(home, 'material', 'lead-1', fakeTeam())).toEqual({ kind: 'absent' });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('injects per-seat GH_CONFIG_DIR, blanks GH_TOKEN/GITHUB_TOKEN, and sets GIT_CONFIG_COUNT=3 keeping core.sshCommand=false', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-launch-')));
    try {
      const entDir = join(home, '.config', 'team', 'entities', 'floor');
      mkdirSync(entDir, { recursive: true });
      writeFileSync(
        join(entDir, 'identity.yaml'),
        'github_app:\n  app_id: 424242\n  keychain: floor-app-key\n',
        { mode: 0o600 },
      );
      const res = githubAppLaunchEnv(home, 'material', 'builder-1', fakeTeam());
      expect(res.kind).toBe('ok');
      if (res.kind !== 'ok') return;
      const joined = res.envWords.join(' ');
      expect(res.envWords).toContain('GH_TOKEN=');
      expect(res.envWords).toContain('GITHUB_TOKEN=');
      expect(joined).toContain(`GH_CONFIG_DIR=${seatGhConfigDir(home, 'material', 'builder-1')}`);
      expect(res.envWords).toContain('GIT_CONFIG_COUNT=3');
      expect(res.envWords).toContain('GIT_CONFIG_KEY_0=credential.helper');
      expect(res.envWords).toContain('GIT_CONFIG_VALUE_0=');
      expect(res.envWords).toContain('GIT_CONFIG_KEY_1=core.sshCommand');
      expect(res.envWords).toContain('GIT_CONFIG_VALUE_1=false');
      expect(res.envWords).toContain('GIT_CONFIG_KEY_2=credential.https://github.com.helper');
      expect(joined).toContain("GIT_CONFIG_VALUE_2='!gh auth git-credential'");
      expect(res.envWords).toContain('SSH_AUTH_SOCK=');
      expect(joined).not.toContain('ghs_');
      expect(joined).not.toContain('BEGIN');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('fails closed on unrecognized seat role or malformed github_app config', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-launch-')));
    try {
      const entDir = join(home, '.config', 'team', 'entities', 'floor');
      mkdirSync(entDir, { recursive: true });
      writeFileSync(join(entDir, 'identity.yaml'), 'github_app:\n  app_id: 424242\n', { mode: 0o600 });
      const badRole = githubAppLaunchEnv(home, 'material', 'mystery-1', fakeTeam());
      expect(badRole.kind).toBe('refuse');

      writeFileSync(join(entDir, 'identity.yaml'), 'github_app:\n  app_id: bad\n', { mode: 0o600 });
      const badCfg = githubAppLaunchEnv(home, 'material', 'lead-1', fakeTeam());
      expect(badCfg.kind).toBe('refuse');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('blanks all four GitHub token env vars (including enterprise) so git_identity PAT never overrides GH_CONFIG_DIR', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-app-launch-env-')));
    try {
      const entityDir = join(home, '.config', 'team', 'entities', 'floor');
      mkdirSync(entityDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(entityDir, 'identity.yaml'), 'github_app:\n  app_id: 424242\n  keychain: floor-app-key\n', { mode: 0o600 });
      const res = githubAppLaunchEnv(home, 'material', 'lead-1', fakeTeam());
      expect(res.kind).toBe('ok');
      if (res.kind !== 'ok') return;
      expect(res.envWords).toContain('GH_TOKEN=');
      expect(res.envWords).toContain('GITHUB_TOKEN=');
      expect(res.envWords).toContain('GH_ENTERPRISE_TOKEN=');
      expect(res.envWords).toContain('GITHUB_ENTERPRISE_TOKEN=');
      expect(res.envWords.some((w) => w.startsWith('GH_CONFIG_DIR='))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

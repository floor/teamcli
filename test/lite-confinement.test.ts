// Unit tests for per-CLI worktree confinement writer (Codex, Claude/DeepSeek/Kimi, Grok)
// gated behind TEAMCLI_CONFINEMENT / team.yaml confinement: true (active only under lite).
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import {
  applyConfinementToLaunch,
  claudeConfinementSettingsPath,
  grokConfinementSandboxPath,
  isConfinementEnabled,
} from '../src/launch/confinement.ts';
import { formatPlan, upPlan } from '../src/launch/plan.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(extraLines: string[] = []): { base: string; root: string; home: string; worktree: string; common: string } {
  const base = mkdtempSync(join(tmpdir(), 'lite-confinement-'));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const worktree = join(base, 'seats', 'wt-1');
  const common = join(root, '.git');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(common, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    [
      'format: 1',
      'project: demo',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      ...extraLines,
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - name: lead',
      '    role: coordinator',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: Claude',
      '    version: "1"',
      '    launch: claude --dangerously-skip-permissions',
      '  - name: s-codex',
      '    role: builder',
      '    cli: codex',
      '    vendor: synthetic',
      '    model: Codex',
      '    version: "1"',
      '    launch: codex -s danger-full-access --yolo',
      '  - name: s-grok',
      '    role: builder',
      '    cli: grok',
      '    vendor: synthetic',
      '    model: Grok',
      '    version: "1"',
      '    launch: grok --always-approve',
      '',
    ].join('\n'),
  );
  return { base, root, home, worktree, common };
}

describe('per-CLI worktree confinement writer', () => {
  test('switch precedence under lite and strict lite-off invariance', () => {
    const { root, home } = makeFixture(['lite: true', 'confinement: true']);
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.team.confinement).toBe(true);

    // Lite ON + team.yaml confinement: true -> ON
    expect(isConfinementEnabled({ home, root, team: loaded.team, env: {} })).toBe(true);
    // Env override TEAMCLI_CONFINEMENT=0 -> OFF
    expect(isConfinementEnabled({ home, root, team: loaded.team, env: { TEAMCLI_CONFINEMENT: '0' } })).toBe(false);
    // Lite OFF -> ALWAYS OFF even if TEAMCLI_CONFINEMENT=1 and team.yaml confinement: true
    expect(isConfinementEnabled({ home, root, team: loaded.team, env: { TEAMCLI_LITE: '0', TEAMCLI_CONFINEMENT: '1' } })).toBe(false);
    // Lite ON via env + TEAMCLI_CONFINEMENT=1 -> ON even when team.yaml omits confinement
    expect(isConfinementEnabled({ home, team: { lite: false }, env: { TEAMCLI_LITE: '1', TEAMCLI_CONFINEMENT: '1' } })).toBe(true);
    // Default OFF under lite
    expect(isConfinementEnabled({ home, team: { lite: true }, env: {} })).toBe(false);
  });

  test('Codex strips danger-full-access/--yolo and emits workspace-write, -a never, and writable_roots', () => {
    const { root, worktree, common } = makeFixture();
    const res = applyConfinementToLaunch({
      cli: 'codex',
      command: 'codex -s danger-full-access --yolo -a on-request',
      cwd: worktree,
      root,
      session: 'demo',
      seat: 's-codex',
      gitCommonDir: common,
    });
    expect(res.applied).toBe(true);
    expect(res.writableRoots).toEqual([worktree, common]);
    expect(res.command).not.toContain('danger-full-access');
    expect(res.command).not.toContain('--yolo');
    expect(res.command).not.toContain('on-request');
    expect(res.command).toContain('-s workspace-write -a never');
    expect(res.command).toContain(`--add-dir ${common}`);
    expect(res.command).toContain(`sandbox_workspace_write.writable_roots=${JSON.stringify([worktree, common])}`);
    expect(res.command).toContain('sandbox_workspace_write.network_access=true');
    expect(res.command).toContain('sandbox_workspace_write.exclude_tmpdir_env_var=true');
    expect(res.command).toContain('sandbox_workspace_write.exclude_slash_tmp=true');
  });

  test('Claude (and DeepSeek/Kimi wrappers) strips bypass and writes mode-0600 dontAsk settings with allow/deny', () => {
    const { root, worktree, common } = makeFixture();
    for (const cli of ['claude-code', 'deepseek', 'kimi']) {
      const res = applyConfinementToLaunch({
        cli,
        command: `${cli} --dangerously-skip-permissions --permission-mode bypassPermissions`,
        cwd: worktree,
        root,
        session: 'demo',
        seat: `s-${cli}`,
        writeFiles: true,
        gitCommonDir: common,
      });
      expect(res.applied).toBe(true);
      expect(res.command).not.toContain('--dangerously-skip-permissions');
      expect(res.command).not.toContain('bypassPermissions');
      expect(res.command).toContain('--permission-mode dontAsk');
      expect(res.command).toContain(`--add-dir ${common}`);
      const expectedPath = claudeConfinementSettingsPath(root, 'demo', `s-${cli}`);
      expect(res.settingsPath).toBe(expectedPath);
      expect(res.command).toContain(`--settings ${expectedPath}`);
      expect(existsSync(expectedPath)).toBe(true);
      expect(statSync(expectedPath).mode & 0o777).toBe(0o600);
      const parsed = JSON.parse(readFileSync(expectedPath, 'utf8')) as {
        permissions: { defaultMode: string; allow: string[]; deny: string[] };
      };
      expect(parsed.permissions.defaultMode).toBe('dontAsk');
      expect(parsed.permissions.allow).toContain(`Write(${worktree}/**)`);
      expect(parsed.permissions.allow).toContain(`Write(${common}/**)`);
      expect(parsed.permissions.allow).toContain('Bash(git *)');
      expect(parsed.permissions.allow).toContain('Bash(team *)');
      expect(parsed.permissions.deny).toContain('Read(~/.ssh/**)');
      expect(parsed.permissions.deny).toContain('Write(~/.claude/**)');
    }
  });

  test('Grok strips --always-approve, emits --permission-mode dontAsk and writes mode-0600 sandbox profile', () => {
    const { root, worktree, common } = makeFixture();
    const res = applyConfinementToLaunch({
      cli: 'grok',
      command: 'grok --always-approve',
      cwd: worktree,
      root,
      session: 'demo',
      seat: 's-grok',
      writeFiles: true,
      gitCommonDir: common,
    });
    expect(res.applied).toBe(true);
    expect(res.command).not.toContain('--always-approve');
    expect(res.command).toContain('--permission-mode dontAsk');
    expect(res.command).toContain(`--add-dir ${common}`);
    const expectedProfile = grokConfinementSandboxPath(root, 'demo', 's-grok');
    expect(res.sandboxProfile).toBe(expectedProfile);
    expect(res.command).toContain(`--sandbox ${expectedProfile}`);
    expect(existsSync(expectedProfile)).toBe(true);
    expect(statSync(expectedProfile).mode & 0o777).toBe(0o600);
    const toml = readFileSync(expectedProfile, 'utf8');
    expect(toml).toContain(`read_write = [${JSON.stringify(worktree)}, ${JSON.stringify(common)}]`);
    expect(toml).toContain('network = true');
  });

  test('agy, cursor, and vibe strip bypass flags and emit their best non-bypass confinement modes (PAIR)', () => {
    const { root, worktree, common } = makeFixture();

    const agyRes = applyConfinementToLaunch({
      cli: 'agy',
      command: 'agy --yolo --mode auto',
      cwd: worktree,
      root,
      session: 'demo',
      seat: 's-agy',
      gitCommonDir: common,
    });
    expect(agyRes.applied).toBe(true);
    expect(agyRes.command).not.toContain('--yolo');
    expect(agyRes.command).not.toContain('--mode auto');
    expect(agyRes.command).toContain('--sandbox');
    expect(agyRes.command).toContain('--mode accept-edits');
    expect(agyRes.command).toContain(`--add-dir ${common}`);

    const cursorRes = applyConfinementToLaunch({
      cli: 'cursor',
      command: 'cursor-agent --force --yolo --sandbox disabled',
      cwd: worktree,
      root,
      session: 'demo',
      seat: 's-cursor',
      gitCommonDir: common,
    });
    expect(cursorRes.applied).toBe(true);
    expect(cursorRes.command).not.toContain('--force');
    expect(cursorRes.command).not.toContain('--yolo');
    expect(cursorRes.command).not.toContain('disabled');
    expect(cursorRes.command).toContain('--sandbox enabled');
    expect(cursorRes.command).toContain(`--add-dir ${common}`);

    const vibeRes = applyConfinementToLaunch({
      cli: 'vibe',
      command: 'vibe --approval-policy auto-approve --yolo',
      cwd: worktree,
      root,
      session: 'demo',
      seat: 's-vibe',
      gitCommonDir: common,
    });
    expect(vibeRes.applied).toBe(true);
    expect(vibeRes.command).not.toContain('auto-approve');
    expect(vibeRes.command).not.toContain('--yolo');
    expect(vibeRes.command).toContain('VIBE_OUTSIDE_WORKDIR=deny');
    expect(vibeRes.command).toContain('--approval-policy smart-approve');
    expect(vibeRes.command).toContain(`--add-dir ${common}`);
  });

  test('upPlan preview reflects confinement when lite+confinement ON and stays unchanged when lite OFF', () => {
    const { root, home, worktree } = makeFixture(['lite: true', 'confinement: true']);
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const onSteps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: {},
      seats: [
        {
          name: 's-grok',
          label: 'Grok',
          cli: 'grok',
          launch: 'grok --always-approve',
          cwd: worktree,
          repairLine: 'team restart',
          stopped: false,
          rules: '',
        },
      ],
    });
    const onPreview = formatPlan(onSteps);
    expect(onPreview).toContain('--permission-mode dontAsk');
    expect(onPreview).not.toContain('--always-approve');

    // Lite OFF -> confinement stays OFF, original launch unchanged
    const offSteps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: { TEAMCLI_LITE: '0', TEAMCLI_CONFINEMENT: '1' },
      seats: [
        {
          name: 's-grok',
          label: 'Grok',
          cli: 'grok',
          launch: 'grok --always-approve',
          cwd: worktree,
          repairLine: 'team restart',
          stopped: false,
          rules: '',
        },
      ],
    });
    const offLaunch = offSteps.find((s) => s.do?.do === 'launch');
    if (offLaunch?.do?.do === 'launch') {
      expect(offLaunch.do.command).not.toContain('--permission-mode dontAsk');
    }
  });
});

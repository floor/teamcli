// Tests for carrier teamtest blockers (part 2):
// 1. Wrapper-launched seat (as-account.sh + claude-kimi.sh) preserves its wrapper under carrier
//    env and never runs the profile name `claude-code`.
// 2. Under lite, verifyLobby accepts <seat>/.claude/settings.json -> <project>/.claude/settings.local.json
//    while still refusing any other symlink or non-lite mode.
// 3. Under lite, restart preview starts fresh when the recorded launcher pins a non-matching
//    conversation, reporting "fresh: conversation not resumable".
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { formatPlan, upPlan } from '../src/launch/plan.ts';
import { discover } from '../src/launchers/resolve.ts';
import { verifyLobby } from '../src/lobby/gate.ts';
import { seatTokenPath } from '../src/send/talky-carrier.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(): { base: string; root: string; home: string; lobby: string } {
  const base = mkdtempSync(join(tmpdir(), 'carrier-teamtest-2-'));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  chmodSync(join(home, '.config'), 0o700);
  chmodSync(join(home, '.config', 'team'), 0o700);
  chmodSync(lobby, 0o700);
  writeFileSync(join(root, '.claude', 'settings.local.json'), '{"hooks":{}}\n');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    [
      'format: 1',
      'project: demo',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      'lite: true',
      'carrier: talkyai',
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
      '    launch: claude',
      '  - name: s-kimi',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: Kimi',
      '    version: "3"',
      '    launcher: kimi-preset',
      '    launch: /usr/local/bin/as-account.sh /usr/local/bin/claude-kimi.sh',
      '',
    ].join('\n'),
  );
  return { base, root, home, lobby };
}

describe('carrier teamtest part 2 fixes', () => {
  test('1. carrier env wraps a wrapper-launched seat real launch line and never emits claude-code', () => {
    const { root, home } = makeFixture();
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const discovery = discover([
      {
        level: 'team',
        files: {
          'kimi-preset.yaml': {
            format: 1,
            name: 'kimi-preset',
            kind: 'preset',
            harness: 'claude-code',
            summary: 'Kimi preset',
            writable_folders: [{ path: '{root}' }],
          },
        },
      },
    ]);

    const steps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      launcherDiscovery: discovery,
      env: { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1' },
      seats: [
        {
          name: 's-kimi',
          label: 'Kimi',
          cli: 'claude-code',
          launcher: 'kimi-preset',
          launch: '/usr/local/bin/as-account.sh /usr/local/bin/claude-kimi.sh',
          cwd: root,
          repairLine: 'team restart s-kimi',
          stopped: false,
          rules: '',
        },
      ],
    });

    const launch = steps.find((s) => s.do?.do === 'launch');
    expect(launch?.do?.do, formatPlan(steps)).toBe('launch');
    if (launch?.do?.do === 'launch') {
      expect(launch.do.command).toContain('TALKYAI_CARRIER=1');
      expect(launch.do.command).toContain('TALKY_SEAT=s-kimi@demo');
      expect(launch.do.command).toContain(`TALKY_TOKEN_FILE=${seatTokenPath(root, 'demo', 's-kimi')}`);
      expect(launch.do.command).toContain('/usr/local/bin/as-account.sh /usr/local/bin/claude-kimi.sh');
      expect(launch.do.command).not.toMatch(/(?:^|\s)claude-code(?:\s|$)/);
    }
  });

  test('2. verifyLobby under lite accepts <seat>/.claude/settings.json -> <project>/.claude/settings.local.json and refuses other symlinks or non-lite', () => {
    const { base, root, home, lobby } = makeFixture();
    const seatClaudeDir = join(lobby, 's-kimi', '.claude');
    mkdirSync(seatClaudeDir, { recursive: true, mode: 0o700 });
    const linkPath = join(seatClaudeDir, 'settings.json');
    const targetPath = join(root, '.claude', 'settings.local.json');
    symlinkSync(targetPath, linkPath);

    // Under lite: admitted
    const liteCheck = verifyLobby(home, { lobby, lite: true });
    expect(liteCheck.ok).toBe(true);

    // Without lite: refused
    const strictCheck = verifyLobby(home, { lobby, lite: false });
    expect(strictCheck.ok).toBe(false);
    if (!strictCheck.ok) expect(strictCheck.text).toContain('is a symbolic link');

    // Any other symlink in the lobby under lite: still refused
    const otherTarget = join(base, 'other.txt');
    writeFileSync(otherTarget, 'nope\n');
    symlinkSync(otherTarget, join(lobby, 's-kimi', 'stray-link'));
    const strayCheck = verifyLobby(home, { lobby, lite: true });
    expect(strayCheck.ok).toBe(false);
    if (!strayCheck.ok) expect(strayCheck.text).toContain('stray-link is a symbolic link');
  });

  test('3. upPlan with freshUnresumable (lite restart) strips pinned non-matching conversation and reports fresh: conversation not resumable', () => {
    const { root, home } = makeFixture();
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const steps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      freshUnresumable: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: { TEAMCLI_LITE: '1' },
      seats: [
        {
          name: 'lead',
          label: 'Lead',
          cli: 'claude-code',
          launch: 'claude --resume dead-session-1111',
          resume: 'live-session-2222',
          cwd: root,
          repairLine: 'team restart lead',
          stopped: false,
          rules: '',
        },
      ],
    });

    const launch = steps.find((s) => s.do?.do === 'launch');
    expect(launch?.do?.do, formatPlan(steps)).toBe('launch');
    if (launch?.do?.do === 'launch') {
      expect(launch.do.command).not.toContain('dead-session-1111');
    }
    expect(formatPlan(steps)).toContain('fresh: conversation not resumable');
  });
});

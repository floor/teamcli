// Tests that under TALKYAI_CARRIER=1, Claude launches omit
// `--dangerously-load-development-channels` (TalkyAI's native hook owns the wake leg)
// while keeping `team-inbox` in `.mcp.json` (`op.channel`) and the project settings
// symlink (`op.claudeSettingsLink`), and executePlan skips the development-channels dialog.
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { executePlan } from '../src/launch/execute.ts';
import { formatPlan, upPlan } from '../src/launch/plan.ts';
import { gitEnv } from './helpers.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(): { root: string; home: string; lobby: string; seatDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'carrier-no-dev-channel-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  const seatDir = join(lobby, 's-claude');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  mkdirSync(seatDir, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  chmodSync(join(home, '.config'), 0o700);
  chmodSync(join(home, '.config', 'team'), 0o700);
  chmodSync(lobby, 0o700);

  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });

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
      'trust:',
      '  - ~/.config/team/lobby',
      `  - ${root}`,
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - name: lead',
      '    role: coordinator',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      '  - name: s-claude',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      '',
    ].join('\n'),
  );
  return { root, home, lobby, seatDir };
}

describe('carrier launches omit --dangerously-load-development-channels', () => {
  test('TALKYAI_CARRIER=1 drops dev-channel flag while keeping channel .mcp.json prep and settings symlink; carrier off keeps flag', () => {
    const { root, home, seatDir } = makeFixture();
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    // Carrier ON (even if recipe already carried the flag)
    const carrierSteps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1' },
      seats: [
        {
          name: 's-claude',
          label: 'Claude',
          cli: 'claude-code',
          launch: 'claude --dangerously-load-development-channels server:team-inbox',
          cwd: seatDir,
          lobby: true,
          repairLine: 'team restart s-claude',
          stopped: false,
          rules: '',
        },
      ],
    });
    const carrierLaunch = carrierSteps.find((s) => s.do?.do === 'launch');
    expect(carrierLaunch?.do?.do, formatPlan(carrierSteps)).toBe('launch');
    if (carrierLaunch?.do?.do === 'launch') {
      expect(carrierLaunch.do.command).toContain('TALKYAI_CARRIER=1');
      expect(carrierLaunch.do.command).toContain('TALKY_SEAT=s-claude@demo');
      expect(carrierLaunch.do.command).not.toContain('--dangerously-load-development-channels');
      expect(carrierLaunch.do.channel).toBeDefined();
      expect(carrierLaunch.do.claudeSettingsLink?.targetPath).toBe(join(root, '.claude', 'settings.local.json'));
    }

    // Carrier OFF: still emits --dangerously-load-development-channels server:team-inbox
    const legacySteps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '0' },
      seats: [
        {
          name: 's-claude',
          label: 'Claude',
          cli: 'claude-code',
          launch: 'claude',
          cwd: seatDir,
          lobby: true,
          repairLine: 'team restart s-claude',
          stopped: false,
          rules: '',
        },
      ],
    });
    const legacyLaunch = legacySteps.find((s) => s.do?.do === 'launch');
    expect(legacyLaunch?.do?.do, formatPlan(legacySteps)).toBe('launch');
    if (legacyLaunch?.do?.do === 'launch') {
      expect(legacyLaunch.do.command).toContain('--dangerously-load-development-channels');
    }
  });

  test('executePlan skips development-channels dialog confirmation when the flag is not on the launch line', async () => {
    const { root, home, seatDir } = makeFixture();
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const steps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1' },
      seats: [
        {
          name: 's-claude',
          label: 'Claude',
          cli: 'claude-code',
          launch: 'claude',
          cwd: seatDir,
          lobby: true,
          pane: 'pane-1',
          workspace: 'w1',
          repairLine: 'team restart s-claude',
          stopped: false,
          rules: '',
        },
      ],
    });

    let dialogConfirmSent = 0;
    let polls = 0;
    const devChannelScreen = [
      'Loading development channels',
      'server:team-inbox',
      '❯ 1. I am using this for local development',
      '  2. Exit',
    ].join('\n');

    const host = {
      home,
      allow: () => null,
      sessionState: () => 'running',
      createSession: () => true,
      createWorkspace: () => 'w1',
      closeWorkspace: () => true,
      listWorkspaces: () => [{ id: 'w1', label: 'Claude', panes: [{ id: 'pane-1', shell: 1000, cwd: seatDir }] }],
      nameWorkspace: () => true,
      agentPanes: () => ['pane-1'],
      agentList: () => [{ name: 's-claude', agent: 'claude-code', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: seatDir }],
      agents: () => [{ name: 's-claude', agent: 'claude-code', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: seatDir }],
      paneText: () => devChannelScreen,
      paneRun: () => true,
      registerInbox: () => ({ ok: true }),
      processInfo: () => ({ shell: 1000, foreground: [1000] }),
      processStartOf: () => 100,
      typeText: () => true,
      pressEnter: () => {
        dialogConfirmSent += 1;
        return true;
      },
      channelDialogKey: () => {
        dialogConfirmSent += 1;
        return true;
      },
      sendKey: () => true,
      agentStatus: () => 'idle',
      foreground: () => ['claude'],
      record: () => {},
      running: () => {},
      classify: () => {
        polls += 1;
        return polls === 1 ? 'unknown' : 'idle';
      },
      paneClose: () => true,
      renameAgent: () => true,
      watchAlive: () => true,
      sessionRunning: () => true,
      recordSeat: () => true,
      workspaces: () => [{ id: 'w1', label: 'Claude', panes: [{ id: 'pane-1', shell: 1000, cwd: seatDir }] }],
      log: () => {},
      say: () => {},
      out: () => {},
      err: () => {},
      sleep: async () => {},
      now: () => new Date('2026-12-12T15:20:00Z'),
    } as unknown as Parameters<typeof executePlan>[2];

    await executePlan(steps, 'demo', host);
    expect(dialogConfirmSent).toBe(0);
  });
});

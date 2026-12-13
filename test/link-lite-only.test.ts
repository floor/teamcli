import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { mintBriefEpoch, mintBriefIncarnation } from '../src/launch/brief-id.ts';
import { executePlan } from '../src/launch/execute.ts';
import { upPlan } from '../src/launch/plan.ts';
import { prepareChannelConfig } from '../src/mcp/launch-config.ts';
import { setRoster, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { CLAUDE_IDLE, gitEnv } from './helpers.ts';

const dirs: string[] = [];
const prevLite = process.env.TEAMCLI_LITE;

afterEach(() => {
  if (prevLite === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = prevLite;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeExternalWorktreeFixture(lite: boolean) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'link-lite-only-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  const seatDir = join(base, 'ext-wt');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  mkdirSync(seatDir, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  chmodSync(join(home, '.config'), 0o700);
  chmodSync(join(home, '.config', 'team'), 0o700);
  chmodSync(lobby, 0o700);
  chmodSync(seatDir, 0o700);

  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });

  const targetPath = join(root, '.claude', 'settings.local.json');
  writeFileSync(targetPath, '{"hooks":{}}\n');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    [
      'format: 1',
      'project: demo',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      `lite: ${lite ? 'true' : 'false'}`,
      'trust:',
      '  - ~/.config/team/lobby',
      `  - ${root}`,
      `  - ${seatDir}`,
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
      '  - name: ext-claude',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      `    cwd: ../ext-wt`,
      '',
    ].join('\n'),
  );

  const id = teamIdOf(root);
  upsertTeam(home, id, {
    project: 'demo',
    session: 'demo',
    root,
    lobby,
    at: new Date('2026-12-12T16:50:00Z').toISOString(),
  });
  setRoster(home, id, [{ agent: 'agt_111111111111', seat: 'ext-claude', role: 'builder' }]);

  return { root, home, lobby, seatDir, targetPath };
}

function claimEpoch(root: string, seat: string, idSuffix: string): string {
  const epoch = mintBriefEpoch();
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions.demo ??= emptySession());
    sess.briefs = {
      ...(sess.briefs ?? {}),
      [seat]: {
        id: `01950000-0000-7000-8000-00000000000${idSuffix}`,
        incarnation: mintBriefIncarnation(),
        epoch,
        sha256: 'a'.repeat(64),
        at: '2026-12-12T16:50:00Z',
      },
    };
  });
  return epoch;
}

describe('Claude settings symlink is gated strictly on lite for all seats', () => {
  test('lite OFF: external-worktree Claude channel seat gets no symlink and its second launch passes stillCurrent', async () => {
    delete process.env.TEAMCLI_LITE;
    const { root, home, seatDir, targetPath } = makeExternalWorktreeFixture(false);
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok, loaded.ok ? '' : JSON.stringify(loaded.errors)).toBe(true);
    if (!loaded.ok) return;

    const env = { HOME: home, TEAMCLI_LITE: '0' };
    const steps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env,
      seats: [
        {
          name: 'ext-claude',
          label: 'ExtClaude',
          cli: 'claude-code',
          launch: 'claude',
          cwd: seatDir,
          lobby: false,
          pane: 'pane-1',
          workspace: 'w1',
          repairLine: 'team restart ext-claude',
          stopped: false,
          rules: '',
        },
      ],
    });

    const launchStep = steps.find((s) => s.kind === 'run' && s.do?.do === 'launch');
    expect(launchStep).toBeDefined();
    if (launchStep?.kind === 'run' && launchStep.do?.do === 'launch') {
      expect(launchStep.do.claudeSettingsLink).toBeUndefined();
    }

    // Even if executePlan sees a launch op with claudeSettingsLink when lite is OFF, it must not create it
    const host = {
      home,
      allow: () => null,
      sessionState: () => 'running',
      createSession: () => true,
      createWorkspace: () => 'w1',
      closeWorkspace: () => true,
      listWorkspaces: () => [{ id: 'w1', label: 'ExtClaude', panes: [{ id: 'pane-1', shell: 1000, cwd: seatDir }] }],
      nameWorkspace: () => true,
      agentPanes: () => ['pane-1'],
      agents: () => [{ name: 'ext-claude', agent: 'claude-code', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: seatDir }],
      paneText: () => CLAUDE_IDLE,
      paneRun: () => true,
      registerInbox: () => ({ ok: true }),
      processInfo: () => ({ shell: 1000, foreground: [1000] }),
      processStartOf: () => 100,
      typeText: () => true,
      pressEnter: () => true,
      sendKey: () => true,
      agentStatus: () => 'idle',
      foreground: () => ['zsh'],
      record: () => {},
      running: () => {},
      classify: () => 'idle',
      paneClose: () => true,
      renameAgent: () => true,
      watchAlive: () => true,
      sessionRunning: () => true,
      recordSeat: () => true,
      workspaces: () => [{ id: 'w1', label: 'ExtClaude', panes: [{ id: 'pane-1', shell: 1000, cwd: seatDir }] }],
      log: () => {},
      say: () => {},
      out: () => {},
      err: () => {},
      sleep: async () => {},
      now: () => new Date('2026-12-12T16:50:00Z'),
    } as unknown as Parameters<typeof executePlan>[2];

    const linkPath = join(seatDir, '.claude', 'settings.json');
    await executePlan(
      [
        {
          kind: 'run',
          argv: ['claude'],
          do: {
            do: 'launch',
            seat: 'ext-claude',
            label: 'ExtClaude',
            cli: 'claude-code',
            pane: 'pane-1',
            workspace: 'w1',
            command: 'claude',
            cwd: seatDir,
            claudeSettingsLink: { linkPath, targetPath, root },
          },
        },
      ],
      'demo',
      host,
    );
    expect(existsSync(linkPath)).toBe(false);

    // First launch prepareChannelConfig under lite OFF: succeeds and creates no symlink
    const epoch1 = claimEpoch(root, 'ext-claude', '1');
    const first = prepareChannelConfig(
      { root, home, seat: 'ext-claude', session: 'demo', cwd: seatDir, epoch: epoch1, env },
      { retry: false },
    );
    expect(first.ok, first.ok ? '' : first.reason).toBe(true);
    if (!first.ok) return;
    expect(existsSync(linkPath)).toBe(false);
    expect(() => first.lease.check()).not.toThrow();
    first.lease.release();

    // Second launch prepareChannelConfig under lite OFF: passes stillCurrent/lease.check() cleanly
    const epoch2 = claimEpoch(root, 'ext-claude', '2');
    const second = prepareChannelConfig(
      { root, home, seat: 'ext-claude', session: 'demo', cwd: seatDir, epoch: epoch2, env },
      { retry: false },
    );
    expect(second.ok, second.ok ? '' : second.reason).toBe(true);
    if (!second.ok) return;
    expect(existsSync(linkPath)).toBe(false);
    expect(() => second.lease.check()).not.toThrow();
    second.lease.release();
  });

  test('lite ON: external-worktree Claude channel seat plans the link and prepareChannelConfig accepts it', () => {
    process.env.TEAMCLI_LITE = '1';
    const { root, home, seatDir, targetPath } = makeExternalWorktreeFixture(true);
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok, loaded.ok ? '' : JSON.stringify(loaded.errors)).toBe(true);
    if (!loaded.ok) return;

    const env = { HOME: home, TEAMCLI_LITE: '1' };
    const steps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env,
      seats: [
        {
          name: 'ext-claude',
          label: 'ExtClaude',
          cli: 'claude-code',
          launch: 'claude',
          cwd: seatDir,
          lobby: false,
          pane: 'pane-1',
          workspace: 'w1',
          repairLine: 'team restart ext-claude',
          stopped: false,
          rules: '',
        },
      ],
    });

    const launchStep = steps.find((s) => s.kind === 'run' && s.do?.do === 'launch');
    expect(launchStep).toBeDefined();
    if (launchStep?.kind === 'run' && launchStep.do?.do === 'launch') {
      expect(launchStep.do.claudeSettingsLink).toEqual({
        linkPath: join(seatDir, '.claude', 'settings.json'),
        targetPath,
        root,
      });
    }

    const epoch = claimEpoch(root, 'ext-claude', '3');
    const prepared = prepareChannelConfig(
      { root, home, seat: 'ext-claude', session: 'demo', cwd: seatDir, epoch, env, claudeSettingsTarget: targetPath },
      { retry: false },
    );
    expect(prepared.ok, prepared.ok ? '' : prepared.reason).toBe(true);
    if (!prepared.ok) return;

    const linkPath = join(seatDir, '.claude', 'settings.json');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(linkPath)).toBe(targetPath);
    expect(() => prepared.lease.check()).not.toThrow();
    prepared.lease.release();
  });
});

// Tests that the external Claude settings.json symlink is created during
// preparation — before the lobby fingerprint is taken and before inbox
// registration or the CLI launch line is sent — never after.
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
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

function makeFixture(): { root: string; home: string; lobby: string; seatDir: string; targetPath: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'carrier-link-order-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  const seatDir = join(lobby, 's-claude');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  chmodSync(join(home, '.config'), 0o700);
  chmodSync(join(home, '.config', 'team'), 0o700);
  chmodSync(lobby, 0o700);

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
      'lite: true',
      'carrier: talkyai',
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
  return { root, home, lobby, seatDir, targetPath };
}

describe('Claude settings symlink creation order', () => {
  test('prepareChannelConfig creates settings.json symlink before fingerprinting the fresh lobby folder', () => {
    const { root, home, lobby, seatDir, targetPath } = makeFixture();
    process.env.TEAMCLI_LITE = '1';

    const id = teamIdOf(root);
    upsertTeam(home, id, {
      project: 'demo',
      session: 'demo',
      root,
      lobby,
      at: new Date('2026-12-12T14:30:00Z').toISOString(),
    });
    setRoster(home, id, [{ agent: 'agt_111111111111', seat: 's-claude', role: 'builder' }]);
    const epoch = mintBriefEpoch();
    updateState(join(root, '.agents'), (state) => {
      const sess = (state.sessions.demo ??= emptySession());
      sess.briefs = {
        's-claude': {
          id: '01950000-0000-7000-8000-000000000001',
          incarnation: mintBriefIncarnation(),
          epoch,
          sha256: 'a'.repeat(64),
          at: '2026-12-12T14:30:00Z',
        },
      };
    });

    const prepared = prepareChannelConfig(
      { root, home, seat: 's-claude', session: 'demo', cwd: seatDir, epoch, claudeSettingsTarget: targetPath },
      { retry: false },
    );
    expect(prepared.ok, prepared.ok ? '' : prepared.reason).toBe(true);
    if (!prepared.ok) return;

    const linkPath = join(seatDir, '.claude', 'settings.json');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(linkPath)).toBe(targetPath);
    // Lease check must succeed (the fingerprint already included the link)
    expect(() => prepared.lease.check()).not.toThrow();
    expect(prepared.freshFolder?.intact()).toBe(true);

    // Replacing settings.json with a stray symlink to another file must fail intact()
    const stray = join(root, 'stray.json');
    writeFileSync(stray, '{}\n');
    unlinkSync(linkPath);
    symlinkSync(stray, linkPath);
    expect(prepared.freshFolder?.intact()).toBe(false);

    // A relative symlink must also fail intact()
    unlinkSync(linkPath);
    symlinkSync('settings.local.json', linkPath);
    expect(prepared.freshFolder?.intact()).toBe(false);

    // Restoring the exact absolute pinned symlink restores intact()
    unlinkSync(linkPath);
    symlinkSync(targetPath, linkPath);
    expect(prepared.freshFolder?.intact()).toBe(true);

    prepared.lease.release();
  });

  test('intact() refuses a settings.json symlink when TeamCLI did not plan the link', () => {
    const { root, home, lobby, seatDir, targetPath } = makeFixture();
    process.env.TEAMCLI_LITE = '1';

    const id = teamIdOf(root);
    upsertTeam(home, id, {
      project: 'demo',
      session: 'demo',
      root,
      lobby,
      at: new Date('2026-12-12T14:30:00Z').toISOString(),
    });
    setRoster(home, id, [{ agent: 'agt_111111111111', seat: 's-claude', role: 'builder' }]);
    const epoch = mintBriefEpoch();
    updateState(join(root, '.agents'), (state) => {
      const sess = (state.sessions.demo ??= emptySession());
      sess.briefs = {
        's-claude': {
          id: '01950000-0000-7000-8000-000000000002',
          incarnation: mintBriefIncarnation(),
          epoch,
          sha256: 'b'.repeat(64),
          at: '2026-12-12T14:30:00Z',
        },
      };
    });

    const prepared = prepareChannelConfig(
      { root, home, seat: 's-claude', session: 'demo', cwd: seatDir, epoch },
      { retry: false },
    );
    expect(prepared.ok, prepared.ok ? '' : prepared.reason).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.freshFolder?.intact()).toBe(true);

    // Inserting even a symlink to <root>/.claude/settings.local.json when unplanned must fail
    symlinkSync(targetPath, join(seatDir, '.claude', 'settings.json'));
    expect(prepared.freshFolder?.intact()).toBe(false);
    prepared.lease.release();
  });

  test('executePlan creates settings.json symlink before registerInbox and before paneRun sends the launch line', async () => {
    const { root, home, seatDir, targetPath } = makeFixture();
    mkdirSync(seatDir, { recursive: true, mode: 0o700 });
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

    const events: string[] = [];
    const linkPath = join(seatDir, '.claude', 'settings.json');
    const linkPresentNow = (): boolean => {
      try {
        return lstatSync(linkPath).isSymbolicLink() && readlinkSync(linkPath) === targetPath;
      } catch {
        return false;
      }
    };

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
      agents: () => [{ name: 's-claude', agent: 'claude-code', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: seatDir }],
      paneText: () => CLAUDE_IDLE,
      paneRun: () => {
        events.push(`paneRun:link=${linkPresentNow()}`);
        return true;
      },
      registerInbox: () => {
        events.push(`registerInbox:link=${linkPresentNow()}`);
        return { ok: true };
      },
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
      workspaces: () => [{ id: 'w1', label: 'Claude', panes: [{ id: 'pane-1', shell: 1000, cwd: seatDir }] }],
      log: () => {},
      say: () => {},
      out: () => {},
      err: () => {},
      sleep: async () => {},
      now: () => new Date('2026-12-12T14:30:00Z'),
    } as unknown as Parameters<typeof executePlan>[2];

    await executePlan(steps, 'demo', host);
    expect(events).toContain('registerInbox:link=true');
    expect(events).toContain('paneRun:link=true');
  });
});

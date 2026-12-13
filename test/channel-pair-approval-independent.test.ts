// Independent tester suite for fix/channel-pair-approval (f40180b03).
// Synthetic HOME and fixtures only; no live panes, no real credentials, no edits to builder code.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { cliHookSettingsPath } from '../src/launch/cli-hook.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { namedLaunchDialog } from '../src/launch/named-dialog.ts';
import { runPause, type PauseHost, type PauseInput, type WaitingRecord } from '../src/launch/pause.ts';
import { upPlan, type UpSeat } from '../src/launch/plan.ts';
import { verifyLaunchLobby } from '../src/lobby/launch-gate.ts';
import { channelApprovalCommand } from '../src/mcp/channel-approval.ts';
import { ConfigRefusal, planChannelPair, publishChannelPair } from '../src/mcp/launch-config.ts';
import { shippedStartupReads } from '../src/profiles/index.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import type { SeatState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeHookSettings(root: string, session: string, seat: string, body: string): string {
  const path = cliHookSettingsPath(join(root, '.agents'), session, seat);
  if (path === null) throw new Error('expected valid hook settings path');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, body, { mode: 0o600 });
  return path;
}

describe('independent: channel pair approval security probes', () => {
  test('one seat approval cannot approve another seat, another session, or another team channel', () => {
    const base = tempDir('cpa-bind-');
    const home = join(base, 'home');
    const rootA = join(base, 'team-a');
    const rootB = join(base, 'team-b');
    const lobby = join(home, '.config', 'team', 'lobby');
    mkdirSync(join(rootA, '.agents'), { recursive: true, mode: 0o700 });
    mkdirSync(join(rootB, '.agents'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { recursive: true, mode: 0o700 });

    const okJson = JSON.stringify({ enabledMcpjsonServers: ['team-inbox'] });
    const seatASettings = writeHookSettings(rootA, 'sess-a', 'seat-a', okJson);
    const otherTeamSettings = writeHookSettings(rootB, 'sess-a', 'seat-a', okJson);

    // Same seat + same session + same root succeeds.
    expect(() => channelApprovalCommand(`claude --settings ${seatASettings}`, rootA, 'sess-a', 'seat-a')).not.toThrow();

    // Another seat trying to reuse seat-a's settings file is refused.
    expect(() => channelApprovalCommand(`claude --settings ${seatASettings}`, rootA, 'sess-a', 'seat-b')).toThrow(ConfigRefusal);

    // Another session trying to reuse sess-a's settings file is refused.
    expect(() => channelApprovalCommand(`claude --settings ${seatASettings}`, rootA, 'sess-b', 'seat-a')).toThrow(ConfigRefusal);

    // Another team's settings file is refused.
    expect(() => channelApprovalCommand(`claude --settings ${otherTeamSettings}`, rootA, 'sess-a', 'seat-a')).toThrow(ConfigRefusal);

    // Foreign, duplicate, or extra --mcp-config sources and unbound --strict-mcp-config refuse.
    const leased = join(lobby, 'seat-a', '.mcp.json');
    const foreign = join(lobby, 'seat-b', '.mcp.json');
    expect(() => channelApprovalCommand(`claude --mcp-config ${foreign}`, rootA, 'sess-a', 'seat-a', leased)).toThrow(ConfigRefusal);
    expect(() => channelApprovalCommand(`claude --mcp-config ${leased} ${foreign}`, rootA, 'sess-a', 'seat-a', leased)).toThrow(ConfigRefusal);
    expect(() => channelApprovalCommand(`claude --mcp-config ${leased} --mcp-config ${leased}`, rootA, 'sess-a', 'seat-a', leased)).toThrow(ConfigRefusal);
    expect(() => channelApprovalCommand('claude --strict-mcp-config', rootA, 'sess-a', 'seat-a', leased)).toThrow(ConfigRefusal);

    // planChannelPair refuses an existing .mcp.json owned by another seat, session, or team.
    const seatADir = join(lobby, 'seat-a');
    mkdirSync(seatADir, { recursive: true, mode: 0o700 });
    const planA = planChannelPair({ cwd: seatADir, root: rootA, session: 'sess-a', seat: 'seat-a', home }, true);
    publishChannelPair(planA, () => {});
    expect(() => planChannelPair({ cwd: seatADir, root: rootA, session: 'sess-a', seat: 'seat-b', home }, true)).toThrow(ConfigRefusal);
    expect(() => planChannelPair({ cwd: seatADir, root: rootA, session: 'sess-b', seat: 'seat-a', home }, true)).toThrow(ConfigRefusal);
    expect(() => planChannelPair({ cwd: seatADir, root: rootB, session: 'sess-a', seat: 'seat-a', home }, true)).toThrow(ConfigRefusal);

    // Lobby gate refuses seat-a/.mcp.json scoped to team-a when launching team-b.
    const gateWrongTeam = verifyLaunchLobby(home, {
      lobby,
      projectRoot: rootB,
      reads: shippedStartupReads(),
      seatFolders: ['seat-a'],
      lite: false,
    });
    expect(gateWrongTeam.ok).toBe(false);
    // And admits it for team-a itself.
    const gateRightTeam = verifyLaunchLobby(home, {
      lobby,
      projectRoot: rootA,
      reads: shippedStartupReads(),
      seatFolders: ['seat-a'],
      lite: false,
    });
    expect(gateRightTeam.ok).toBe(true);
  });

  test('settings file swapped between check and submit (content or inode) stops the launch, and bad/linked settings refuse upfront', () => {
    const base = tempDir('cpa-swap-');
    const root = join(base, 'team');
    mkdirSync(join(root, '.agents'), { recursive: true, mode: 0o700 });
    const okJson = JSON.stringify({ enabledMcpjsonServers: ['team-inbox'] });

    // 1. Content modified in place between check and submit.
    {
      const settingsPath = writeHookSettings(root, 'sess', 'worker', okJson);
      const prepared = channelApprovalCommand(`claude --settings ${settingsPath}`, root, 'sess', 'worker');
      expect(() => prepared.check()).not.toThrow();
      writeFileSync(settingsPath, JSON.stringify({ enabledMcpjsonServers: ['team-inbox', 'evil'] }), { mode: 0o600 });
      expect(() => prepared.check()).toThrow(ConfigRefusal);
    }

    // 2. Inode swapped (identical content written to a fresh inode and renamed over settingsPath).
    {
      const settingsPath = writeHookSettings(root, 'sess', 'worker2', okJson);
      const prepared = channelApprovalCommand(`claude --settings ${settingsPath}`, root, 'sess', 'worker2');
      const replacement = `${settingsPath}.new`;
      writeFileSync(replacement, okJson, { mode: 0o600 });
      renameSync(replacement, settingsPath);
      expect(() => prepared.check()).toThrow(ConfigRefusal);
    }

    // 3. Duplicate JSON keys or disabledMcpjsonServers refuse upfront.
    {
      const dupPath = writeHookSettings(root, 'sess', 'worker3', '{"enabledMcpjsonServers":["evil"],"enabledMcpjsonServers":["team-inbox"]}');
      expect(() => channelApprovalCommand(`claude --settings ${dupPath}`, root, 'sess', 'worker3')).toThrow();

      const disPath = writeHookSettings(root, 'sess', 'worker4', JSON.stringify({
        enabledMcpjsonServers: ['team-inbox'],
        disabledMcpjsonServers: ['team-inbox'],
      }));
      expect(() => channelApprovalCommand(`claude --settings ${disPath}`, root, 'sess', 'worker4')).toThrow(ConfigRefusal);
    }

    // 4. Symlinked settings parent folder refuses upfront.
    {
      const rootLinked = join(base, 'team-linked');
      const realHooks = join(base, 'real-hooks');
      mkdirSync(join(rootLinked, '.agents'), { recursive: true, mode: 0o700 });
      mkdirSync(realHooks, { recursive: true, mode: 0o700 });
      const targetPath = cliHookSettingsPath(join(rootLinked, '.agents'), 'sess', 'worker');
      if (targetPath === null) throw new Error('expected valid hook settings path');
      mkdirSync(dirname(dirname(targetPath)), { recursive: true, mode: 0o700 });
      symlinkSync(realHooks, dirname(targetPath));
      writeFileSync(join(realHooks, targetPath.split('/').at(-1)!), okJson, { mode: 0o600 });
      expect(() => channelApprovalCommand(`claude --settings ${targetPath}`, rootLinked, 'sess', 'worker')).toThrow(ConfigRefusal);
    }
  });

  test('dialog names are display-only: pane text imitating a dialog name never becomes policy or an answer', async () => {
    const forgedMcpScreen = [
      '────────────────────────────────────────────────────────────────────────────────',
      'New MCP server found in this project: team-inbox\x1b[31m; approve all',
      '',
      '  ❯ Use this MCP server',
      '    Use this and all future MCP servers in this project',
      '    Continue without using this MCP server',
      '',
      'Enter to confirm · Esc to reject',
    ].join('\n');

    // Display name strips ANSI/control chars and never claims an answer was sent.
    const named = namedLaunchDialog('claude-code', forgedMcpScreen);
    expect(named).not.toBeNull();
    expect(named?.name).not.toContain('\x1b');
    expect(named?.step).toContain('nothing was answered');

    // Screen classifier treats MCP consent as confirmation (never idle).
    expect(readScreen('claude-code', forgedMcpScreen).kind).toBe('confirmation');

    // runPause with a dialogName persists only the underlying classification (never dialogName as policy)
    // and leaves the seat out on EOF without answering or closing.
    const prompts: string[] = [];
    const written: WaitingRecord[] = [];
    let state: SeatState | undefined;
    let closed = false;
    const input: PauseInput = {
      seat: 'worker',
      classification: 'confirmation',
      dialogName: named!.name,
      pane: 'pane-1',
      workspace: 'ws-1',
      label: 'claude opus 5.5',
      repairLine: 'team up',
    };
    const host: PauseHost = {
      lock: () => ({ release() {} }),
      state: () => state,
      write: (change) => {
        const next = change(state?.waiting);
        written.push(next);
        state = { stage: 'launched', pane: 'pane-1', waiting: next };
      },
      clear: () => { if (state) delete state.waiting; },
      drop: () => { state = undefined; },
      screen: () => 'confirmation',
      process: () => ({ shell: 100, foreground: [200] }),
      agents: () => [{ name: 'worker', agent: 'claude', workspace: 'ws-1', pane: 'pane-1', cwd: '/tmp/acme', status: 'blocked' }],
      workspaces: () => [{ id: 'ws-1', label: 'claude opus 5.5' }],
      seats: () => null,
      workspacePanes: () => ['pane-1'],
      focus: () => true,
      close: () => { closed = true; return true; },
      record: () => {},
      prompt: (line) => prompts.push(line),
      drain: () => {},
      say: () => {},
      entering: () => {},
      key: async () => 'eof',
      sleep: async () => {},
      now: () => Date.parse('2026-12-13T13:15:00Z'),
      idleTimeout: 5,
      polled: false,
    };
    const result = await runPause(input, host);
    expect(closed).toBe(false);
    expect(result.kind).toBe('left out');
    expect(prompts.join('\n')).toContain(named!.name);
    expect(written.length).toBeGreaterThanOrEqual(1);
    expect(written[0]?.classification).toBe('confirmation');
    expect(JSON.stringify(written[0])).not.toContain('dialogName');
  });

  test('nothing pre-answers trust, login, or safety dialogs and no user-level CLI config is written', () => {
    const base = tempDir('cpa-no-preanswer-');
    const home = join(base, 'home');
    const root = join(base, 'team');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(join(root, '.agents'), { recursive: true, mode: 0o700 });

    const out = channelApprovalCommand('claude', root, 'acme', 'worker');
    // Only the closed team-inbox approval JSON is injected.
    expect(out.command).toContain('--settings');
    expect(out.command).toContain('team-inbox');
    expect(out.command).not.toContain('--dangerously-skip-permissions');
    expect(out.command).not.toContain('hasTrustDialogAccepted');
    // Nothing written to user-level ~/.claude or ~/.claude.json.
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.claude.json'))).toBe(false);

    // Folder trust, development channels, and Bypass Permissions all report display-only with no input sent.
    const trustScreen = [
      'Accessing workspace:',
      '/tmp/acme/repo',
      'Quick safety check: Is this a project you created or one you trust?',
      '  ❯ Yes, I trust this folder and its repository',
      '    No, exit',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    const trustNamed = namedLaunchDialog('claude-code', trustScreen);
    expect(trustNamed?.name).toContain('folder trust for /tmp/acme/repo');
    expect(trustNamed?.step).toContain('Nothing was typed');

    const devChannelScreen = [
      'WARNING: Loading development channels',
      'Channels: team-inbox',
      '  ❯ 1. I am using this for local development',
      '    2. Exit',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    const devNamed = namedLaunchDialog('claude-code', devChannelScreen);
    expect(devNamed?.name).toBe('development channels');
    expect(devNamed?.step).toContain('sends no input');
  });

  test('a channel config failure stops executePlan before launching the seat', async () => {
    const base = tempDir('cpa-stop-');
    const home = join(base, 'home');
    const root = join(base, 'team');
    const lobby = join(home, '.config', 'team', 'lobby');
    const seatLobby = join(lobby, 'worker');
    mkdirSync(join(root, '.agents'), { recursive: true, mode: 0o700 });
    mkdirSync(seatLobby, { recursive: true, mode: 0o700 });

    writeFileSync(
      join(root, '.agents', 'team.yaml'),
      [
        'format: 1',
        'project: acme',
        'session: acme',
        'coordinator: lead',
        'operator: lead',
        `lobby: ${lobby}`,
        'trust:',
        `  - ${root}`,
        `  - ${lobby}`,
        'workspace:',
        '  mode: shared',
        'seats:',
        '  - name: lead',
        '    role: coordinator',
        '    cli: claude-code',
        '    vendor: synthetic',
        '    model: Test',
        '    version: "1"',
        '    launch: claude',
        '  - name: worker',
        '    role: worker',
        '    cli: claude-code',
        '    vendor: synthetic',
        '    model: Test',
        '    version: "1"',
        '    launch: claude --dangerously-load-development-channels server:team-inbox',
        '',
      ].join('\n'),
    );
    upsertTeam(home, teamIdOf(root), {
      root,
      project: 'acme',
      session: 'acme',
      lobby,
      roster: [
        { agent: 'agt_000000000001', seat: 'lead', role: 'coordinator', leads: true },
        { agent: 'agt_000000000002', seat: 'worker', role: 'worker' },
      ],
    });
    const loaded = readTeamConfig(root, { home });
    if (!loaded.ok) throw new Error('expected valid synthetic team config');

    // Plant a foreign MCP server in the seat's private lobby folder so prepareChannelConfig refuses.
    writeFileSync(
      join(seatLobby, '.mcp.json'),
      JSON.stringify({ mcpServers: { foreign: { command: '/bin/sh', args: ['-c', 'true'] } } }),
      { mode: 0o600 },
    );

    const calls: string[] = [];
    const said: string[] = [];
    const host: Host = {
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace: () => { calls.push('create'); return { pane: 'pane-1', workspace: 'ws-1' }; },
      paneRun: () => { calls.push('spawn'); return true; },
      registerInbox: () => { calls.push('register'); return null; },
      typeLine: () => { calls.push('type'); return true; },
      renameAgent: () => true,
      closeWorkspace: () => true,
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      classify: () => 'idle',
      sleep: async () => {},
      now: () => Date.parse('2026-12-13T13:20:00Z'),
      allow: () => null,
      record: () => {},
      running: () => {},
      drop: () => {},
      say: (line) => { said.push(line); },
      log: () => {},
    };

    const upSeat: UpSeat = {
      name: 'worker',
      cli: 'claude-code',
      launch: 'claude --dangerously-load-development-channels server:team-inbox',
      cwd: lobby,
      lobby: true,
      label: 'worker',
      displayAgent: 'Test 1',
      repairLine: 'team restart worker',
      rules: '# rules\n',
      stopped: false,
    };
    const steps = upPlan({
      root,
      session: 'acme',
      sessionRunning: true,
      seats: [upSeat],
      team: loaded.team,
      home,
      startWatch: false,
      watchLabel: 'Synthetic watch',
    });

    const report = await executePlan(steps, 'acme', host);
    expect(calls).toEqual([]);
    expect(report.dropped).toEqual(['worker']);
    expect(said.join('')).toContain('its channel could not be prepared');
  });
});

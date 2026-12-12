// Tests for TalkyAI carrier launch env propagation, team.yaml precedence, MCP env, and Claude
// external-worktree --settings forwarding.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { formatPlan, upPlan } from '../src/launch/plan.ts';
import { registerInbox } from '../src/mcp/register.ts';
import { planChannelPair } from '../src/mcp/launch-config.ts';
import { seatTokenPath } from '../src/send/talky-carrier.ts';
import { isTalkyCarrierEnabled } from '../src/send/talky-route.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTeamDir(carrierLine?: string): { base: string; root: string; home: string; externalCwd: string } {
  const base = mkdtempSync(join(tmpdir(), 'carrier-launch-env-'));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const externalCwd = join(base, 'seats', 's-claude');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(externalCwd, { recursive: true });
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    [
      'format: 1',
      'project: demo',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      ...(carrierLine === undefined ? [] : [carrierLine]),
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
      '  - name: s-claude',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: Claude',
      '    version: "1"',
      '    launch: claude',
      '',
    ].join('\n'),
  );
  return { base, root, home, externalCwd };
}

describe('TalkyAI carrier launch env, precedence, MCP env, and Claude external --settings', () => {
  test('isTalkyCarrierEnabled follows env > team.yaml > default precedence', () => {
    const { root, home } = makeTeamDir('carrier: talkyai');
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.team.carrier).toBe('talkyai');

    // team.yaml turns it on when env is unset
    expect(isTalkyCarrierEnabled({ home, root, team: loaded.team, env: {} })).toBe(true);
    // explicit env=0 overrides team.yaml
    expect(isTalkyCarrierEnabled({ home, root, team: loaded.team, env: { TALKYAI_CARRIER: '0' } })).toBe(false);
    // explicit env=1 turns it on even when team.yaml omits it
    expect(isTalkyCarrierEnabled({ home, root, team: { carrier: undefined }, env: { TALKYAI_CARRIER: '1' } })).toBe(true);
    // default off
    expect(isTalkyCarrierEnabled({ home, team: { carrier: undefined }, env: {} })).toBe(false);
  });

  test('upPlan prepends TALKYAI_CARRIER=1, TALKY_SEAT, and TALKY_TOKEN_FILE to both preview and launch op', () => {
    const { root, home } = makeTeamDir('carrier: talkyai');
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
      env: {},
      seats: [
        {
          name: 's-claude',
          label: 'Builder',
          cli: 'claude-code',
          launch: 'claude',
          cwd: root,
          repairLine: 'team restart',
          stopped: false,
          rules: '',
        },
      ],
    });

    const launchStep = steps.find((s) => s.do?.do === 'launch');
    expect(launchStep).toBeDefined();
    const expectedToken = seatTokenPath(root, 'demo', 's-claude');
    if (launchStep?.do?.do === 'launch') {
      expect(launchStep.do.command).toContain('TALKYAI_CARRIER=1');
      expect(launchStep.do.command).toContain('TALKY_SEAT=s-claude@demo');
      expect(launchStep.do.command).toContain(`TALKY_TOKEN_FILE=${expectedToken}`);
    }
    const preview = formatPlan(steps);
    expect(preview).toContain('TALKYAI_CARRIER=1');
    expect(preview).toContain('TALKY_SEAT=s-claude@demo');
    expect(preview).toContain(`TALKY_TOKEN_FILE=${expectedToken}`);

    // When disabled via env=0, no carrier env vars are added
    const offSteps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: { TALKYAI_CARRIER: '0' },
      seats: [
        {
          name: 's-claude',
          label: 'Builder',
          cli: 'claude-code',
          launch: 'claude',
          cwd: root,
          repairLine: 'team restart',
          stopped: false,
          rules: '',
        },
      ],
    });
    const offLaunch = offSteps.find((s) => s.do?.do === 'launch');
    if (offLaunch?.do?.do === 'launch') {
      expect(offLaunch.do.command).not.toContain('TALKYAI_CARRIER=');
      expect(offLaunch.do.command).not.toContain('TALKY_SEAT=');
      expect(offLaunch.do.command).not.toContain('TALKY_TOKEN_FILE=');
    }
  });

  test('Claude launches with cwd outside project plan symlink <seat-cwd>/.claude/settings.json -> <project>/.claude/settings.local.json without touching real files or protected checkouts', () => {
    const { root, home, externalCwd } = makeTeamDir();
    const loaded = readTeamConfig(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const settingsFile = join(root, '.claude', 'settings.local.json');
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(settingsFile, '{}\n');

    // Absent in externalCwd -> planned symlink + named in dry run preview
    const externalSteps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: { TEAMCLI_LITE: '1' },
      seats: [
        {
          name: 's-claude',
          label: 'Builder',
          cli: 'claude-code',
          launch: 'claude',
          cwd: externalCwd,
          repairLine: 'team restart',
          stopped: false,
          rules: '',
        },
      ],
    });
    const extLaunch = externalSteps.find((s) => s.do?.do === 'launch');
    const expectedLink = join(externalCwd, '.claude', 'settings.json');
    expect(extLaunch?.do?.do).toBe('launch');
    if (extLaunch?.do?.do === 'launch') {
      expect(extLaunch.do.claudeSettingsLink).toEqual({
        linkPath: expectedLink,
        targetPath: settingsFile,
        root,
      });
    }
    expect(formatPlan(externalSteps)).toContain(`symlink ${expectedLink} -> ${settingsFile}`);

    // Real file already at <seat-cwd>/.claude/settings.json -> never replaced or planned
    mkdirSync(join(externalCwd, '.claude'), { recursive: true });
    writeFileSync(expectedLink, '{"existing":true}\n');
    const realFileSteps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
      home,
      team: loaded.team,
      env: { TEAMCLI_LITE: '1' },
      seats: [
        {
          name: 's-claude',
          label: 'Builder',
          cli: 'claude-code',
          launch: 'claude',
          cwd: externalCwd,
          repairLine: 'team restart',
          stopped: false,
          rules: '',
        },
      ],
    });
    const realFileLaunch = realFileSteps.find((s) => s.do?.do === 'launch');
    if (realFileLaunch?.do?.do === 'launch') {
      expect(realFileLaunch.do.claudeSettingsLink).toBeUndefined();
    }

    // Inside project root (protected checkout) -> never creates a symlink
    const internalSteps = upPlan({
      root,
      session: 'demo',
      sessionRunning: true,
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
          launch: 'claude',
          cwd: root,
          repairLine: 'team restart',
          stopped: false,
          rules: '',
        },
      ],
    });
    const intLaunch = internalSteps.find((s) => s.do?.do === 'launch');
    if (intLaunch?.do?.do === 'launch') {
      expect(intLaunch.do.claudeSettingsLink).toBeUndefined();
    }
  });

  test('registerInbox and planChannelPair write TALKYAI_CARRIER, TALKY_SEAT, and TALKY_TOKEN_FILE into team-inbox MCP env', () => {
    const { root, home, externalCwd } = makeTeamDir('carrier: talkyai');
    // 1. Cursor JSON MCP config via registerInbox
    const reg = registerInbox({
      cli: 'cursor',
      seat: 's-claude',
      session: 'demo',
      cwd: externalCwd,
      file: join(root, '.agents', 'team.yaml'),
      home,
      env: {},
    });
    expect(reg).not.toBeNull();
    expect(reg?.ok).toBe(true);
    const cursorMcp = JSON.parse(readFileSync(join(externalCwd, '.cursor', 'mcp.json'), 'utf8')) as {
      mcpServers: { 'team-inbox': { env?: Record<string, string> } };
    };
    expect(cursorMcp.mcpServers['team-inbox'].env).toEqual({
      TALKYAI_CARRIER: '1',
      TALKY_SEAT: 's-claude@demo',
      TALKY_TOKEN_FILE: seatTokenPath(root, 'demo', 's-claude'),
    });

    // 2. Claude Code .mcp.json via planChannelPair
    const plan = planChannelPair({ root, cwd: externalCwd, seat: 's-claude', session: 'demo', home }, false);
    const claudeMcpDoc = plan.documents.find((d) => d.doc.path.endsWith('.mcp.json'));
    expect(claudeMcpDoc).toBeDefined();
    const claudeMcp = JSON.parse(claudeMcpDoc!.text!) as {
      mcpServers: { 'team-inbox': { env?: Record<string, string> } };
    };
    expect(claudeMcp.mcpServers['team-inbox'].env?.TALKYAI_CARRIER).toBe('1');
    expect(claudeMcp.mcpServers['team-inbox'].env?.TALKY_SEAT).toBe('s-claude@demo');
    expect(claudeMcp.mcpServers['team-inbox'].env?.TALKY_TOKEN_FILE).toBe(seatTokenPath(root, 'demo', 's-claude'));
  });
});

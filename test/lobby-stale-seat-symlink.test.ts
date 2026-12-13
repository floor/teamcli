import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { blocksLaunch, doctorFindings, type DoctorSources } from '../src/commands/doctor.ts';
import type { TeamFile } from '../src/file/types.ts';
import { verifyLobby } from '../src/lobby/gate.ts';
import { verifyLaunchLobby } from '../src/lobby/launch-gate.ts';
import { planChannelPair, publishChannelPair } from '../src/mcp/launch-config.ts';
import { shippedStartupReads } from '../src/profiles/index.ts';

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSharedLobbyScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lobby-stale-symlink-')));
  created.push(base);
  const home = join(base, 'home');
  const configDir = join(home, '.config');
  const teamDir = join(configDir, 'team');
  const lobby = join(teamDir, 'lobby');
  const projectA = join(base, 'project-a');
  const projectB = join(base, 'project-b');

  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { mode: 0o700 });
  mkdirSync(teamDir, { mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  chmodSync(configDir, 0o700);
  chmodSync(teamDir, 0o700);
  chmodSync(lobby, 0o700);

  mkdirSync(join(projectA, '.claude'), { recursive: true });
  mkdirSync(join(projectB, '.claude'), { recursive: true });
  writeFileSync(join(projectB, '.claude', 'settings.local.json'), '{}\n');

  // Team A's own seats in the shared lobby.
  mkdirSync(join(lobby, 'orchestrator'), { recursive: true, mode: 0o700 });
  mkdirSync(join(lobby, 'builder-1'), { recursive: true, mode: 0o700 });

  // Unrelated lite Team B's leftover seat subfolder with a .claude/settings.json symlink.
  mkdirSync(join(lobby, 's-deepseek', '.claude'), { recursive: true, mode: 0o700 });
  symlinkSync(
    join(projectB, '.claude', 'settings.local.json'),
    join(lobby, 's-deepseek', '.claude', 'settings.json'),
  );

  return { base, home, lobby, projectA, projectB };
}

describe('scoped lobby verification for shared lobbies', () => {
  test('lite-off team launch/restart in a shared lobby skips another team seat subfolder with a symlink', () => {
    const s = makeSharedLobbyScene();
    const res = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(res.ok, res.ok ? '' : res.text).toBe(true);
  });

  test('a stray symlink in the team own seat folder or lobby root is still refused', () => {
    const s = makeSharedLobbyScene();
    const target = join(s.base, 'outside.txt');
    writeFileSync(target, 'x\n');

    // Symlink inside own seat folder -> refused.
    const ownLink = join(s.lobby, 'orchestrator', 'stray');
    symlinkSync(target, ownLink);
    const resOwn = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(resOwn.ok).toBe(false);
    if (!resOwn.ok) expect(resOwn.problem).toBe('symlink');
    rmSync(ownLink);

    // Symlink directly in lobby root -> refused.
    const rootLink = join(s.lobby, 'top-link');
    symlinkSync(target, rootLink);
    const resRoot = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(resRoot.ok).toBe(false);
    if (!resRoot.ok) expect(resRoot.problem).toBe('symlink');
  });

  test('a symlink in another seat folder of the same team is still refused when the whole team starts', () => {
    const s = makeSharedLobbyScene();
    const target = join(s.base, 'outside.txt');
    writeFileSync(target, 'x\n');
    symlinkSync(target, join(s.lobby, 'builder-1', 'evil-link'));

    const res = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problem).toBe('symlink');
  });

  test('with no seatFolders provided, verifyLobby keeps the full recursive walk', () => {
    const s = makeSharedLobbyScene();
    const res = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problem).toBe('symlink');
  });

  test('scoped walk folds case so Lead/.claude/settings.json link is refused for seat lead', () => {
    const s = makeSharedLobbyScene();
    const target = join(s.base, 'outside.txt');
    writeFileSync(target, 'x\n');
    mkdirSync(join(s.lobby, 'Lead', '.claude'), { recursive: true, mode: 0o700 });
    symlinkSync(target, join(s.lobby, 'Lead', '.claude', 'settings.json'));

    const res = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      seatFolders: ['lead'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problem).toBe('symlink');
  });

  test('scoped walk normalizes NFC/NFD so NFD folder variant link is refused for NFC seat name', () => {
    const s = makeSharedLobbyScene();
    const target = join(s.base, 'outside.txt');
    writeFileSync(target, 'x\n');
    const nfdSeat = 'cafe\u0301';
    const nfcSeat = 'caf\u00e9';
    expect(nfdSeat).not.toBe(nfcSeat);
    mkdirSync(join(s.lobby, nfdSeat, '.claude'), { recursive: true, mode: 0o700 });
    symlinkSync(target, join(s.lobby, nfdSeat, '.claude', 'settings.json'));

    const res = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      seatFolders: [nfcSeat],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problem).toBe('symlink');
  });

  test('scoped walk with no reads (restart/reload shape) and empty seatFolders still walks startup-read prefixes including case variants', () => {
    for (const rel of [
      '.claude/settings.json',
      '.claude/rules/evil.md',
      '.codex/config.toml',
      '.cursor/rules/evil.mdc',
      '.gemini/settings.json',
      '.Claude/settings.json',
    ]) {
      const s = makeSharedLobbyScene();
      const target = join(s.base, 'outside.txt');
      writeFileSync(target, 'x\n');
      const full = join(s.lobby, rel);
      mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
      symlinkSync(target, full);

      const resScoped = verifyLaunchLobby(s.home, {
        create: false,
        lobby: s.lobby,
        projectRoot: s.projectA,
        lite: false,
        env: { TEAMCLI_LITE: '0' },
        seatFolders: ['orchestrator', 'builder-1'],
      });
      expect(resScoped.ok, rel).toBe(false);
      if (!resScoped.ok) expect(resScoped.problem).toBe('symlink');

      const resEmpty = verifyLaunchLobby(s.home, {
        create: false,
        lobby: s.lobby,
        projectRoot: s.projectA,
        lite: false,
        env: { TEAMCLI_LITE: '0' },
        seatFolders: [],
      });
      expect(resEmpty.ok, `${rel} (empty seatFolders)`).toBe(false);
      if (!resEmpty.ok) expect(resEmpty.problem).toBe('symlink');
    }
  });

  test('doctorFindings reports a stale other-team symlink as miss without blocking launch, while own-seat symlinks still block', () => {
    const s = makeSharedLobbyScene();
    const team = {
      format: 1,
      project: 'scopedwalk',
      inProject: null,
      projectLead: false,
      entity: null,
      lobby: s.lobby,
      lite: false,
      visibility: 'private',
      session: 'sess',
      orchestrator: 'orchestrator',
      operator: 'orchestrator',
      deliveryOrder: null,
      senderName: null,
      tools: {},
      rules: [],
      trust: [s.lobby],
      workspace: { mode: 'worktree', path: null, branch: 'main', base: null, setup: [], remove: 'manual', protected: [], limit: 1 },
      seats: [{
        role: 'lead',
        name: 'orchestrator',
        cli: 'codex',
        vendor: 'openai',
        model: 'm',
        version: '1',
        display: 'm 1',
        launch: 'codex',
        cwd: '.',
        label: 'm 1',
        mode: 'shared',
        parked: false,
        stopped: true,
        count: 1,
      }],
    } as unknown as TeamFile;
    const sources: DoctorSources = {
      version: () => null,
      onPath: () => false,
      loggedIn: () => null,
      herdrVersion: () => '9.9.9',
      sessionRunning: () => false,
      now: () => new Date('2026-12-13T06:00:00Z'),
      home: s.home,
      env: { TEAMCLI_LITE: '0' },
      getuid: () => process.getuid?.() ?? 0,
    };

    const stale = doctorFindings(team, s.projectA, join(s.projectA, '.agents'), 'sess', sources, [], { kind: 'none' })
      .filter((f) => f.text.includes('s-deepseek') && f.text.includes('symbolic link'));
    expect(stale.length).toBeGreaterThan(0);
    expect(stale.every((f) => f.level === 'miss')).toBe(true);
    expect(stale.some((f) => blocksLaunch(f))).toBe(false);

    // Planting a symlink in our own seat folder MUST still produce a launch-blocking finding.
    const target = join(s.base, 'outside.txt');
    writeFileSync(target, 'x\n');
    symlinkSync(target, join(s.lobby, 'orchestrator', 'stray'));
    const own = doctorFindings(team, s.projectA, join(s.projectA, '.agents'), 'sess', sources, [], { kind: 'none' })
      .filter((f) => f.text.includes('symbolic link'));
    expect(own.some((f) => blocksLaunch(f))).toBe(true);
  });

  test('a root .agents/skills symlink is refused with seatFolders set and stays blocking in doctor, while other team seat folders are still skipped', () => {
    const s = makeSharedLobbyScene();
    const extSkill = join(s.base, 'external-skill');
    mkdirSync(extSkill, { recursive: true });
    writeFileSync(join(extSkill, 'SKILL.md'), '# external\n');

    // First verify the unrelated team seat folder (s-deepseek) is still skipped when clean.
    const clean = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      reads: shippedStartupReads(),
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(clean.ok, clean.ok ? '' : clean.text).toBe(true);

    // Plant a symlink under lobby/.agents/skills/<name> pointing outside.
    mkdirSync(join(s.lobby, '.agents', 'skills'), { recursive: true, mode: 0o700 });
    symlinkSync(extSkill, join(s.lobby, '.agents', 'skills', 'fixture-skill'));

    const scoped = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      reads: shippedStartupReads(),
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(scoped.ok).toBe(false);
    if (!scoped.ok) expect(scoped.text).toContain('.agents');

    // Doctor must keep this finding blocking (not downgraded to nonBlocking).
    const team = {
      format: 1,
      project: 'proj-a',
      entity: null,
      visibility: 'private',
      session: 'sess',
      orchestrator: 'orchestrator',
      operator: 'orchestrator',
      deliveryOrder: null,
      senderName: null,
      tools: {},
      rules: [],
      trust: [s.lobby],
      workspace: { mode: 'worktree', path: null, branch: 'main', base: null, setup: [], remove: 'manual', protected: [], limit: 1 },
      seats: [{
        role: 'lead',
        name: 'orchestrator',
        cli: 'codex',
        vendor: 'openai',
        model: 'm',
        version: '1',
        display: 'm 1',
        launch: 'codex',
        cwd: '.',
        label: 'm 1',
        mode: 'shared',
        parked: false,
        stopped: true,
        count: 1,
      }],
    } as unknown as TeamFile;
    const sources: DoctorSources = {
      version: () => null,
      onPath: () => false,
      loggedIn: () => null,
      herdrVersion: () => '9.9.9',
      sessionRunning: () => false,
      now: () => new Date('2026-12-13T06:00:00Z'),
      home: s.home,
      env: { TEAMCLI_LITE: '0' },
      getuid: () => process.getuid?.() ?? 0,
    };

    const findings = doctorFindings(team, s.projectA, join(s.projectA, '.agents'), 'sess', sources, [], { kind: 'none' })
      .filter((f) => f.text.includes('symbolic link') || f.text.includes('.agents'));
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => blocksLaunch(f))).toBe(true);
  });

  for (const alias of ['.agent', '_agents', '_agent']) {
    test(`a root ${alias}/skills symlink is refused with seatFolders set and stays blocking in doctor`, () => {
      const s = makeSharedLobbyScene();
      const extSkill = join(s.base, 'external-skill');
      mkdirSync(extSkill, { recursive: true, mode: 0o700 });
      writeFileSync(join(extSkill, 'SKILL.md'), '---\nname: ext\n---\n');

      mkdirSync(join(s.lobby, alias, 'skills'), { recursive: true, mode: 0o700 });
      symlinkSync(extSkill, join(s.lobby, alias, 'skills', 'fixture-skill'));

      const scoped = verifyLobby(s.home, {
        create: false,
        lobby: s.lobby,
        projectRoot: s.projectA,
        lite: false,
        reads: shippedStartupReads(),
        seatFolders: ['orchestrator', 'builder-1'],
      });
      expect(scoped.ok).toBe(false);
      if (!scoped.ok) expect(scoped.text).toContain(alias);

      const team = {
        format: 1,
        project: 'proj-a',
        entity: null,
        visibility: 'private',
        session: 'sess',
        orchestrator: 'orchestrator',
        operator: 'orchestrator',
        deliveryOrder: null,
        senderName: null,
        tools: {},
        rules: [],
        trust: [s.lobby],
        workspace: { mode: 'worktree', path: null, branch: 'main', base: null, setup: [], remove: 'manual', protected: [], limit: 1 },
        seats: [{
          role: 'lead',
          name: 'orchestrator',
          cli: 'antigravity',
          vendor: 'google',
          model: 'm',
          version: '1',
          display: 'm 1',
          launch: 'agy',
          cwd: '.',
          label: 'm 1',
          mode: 'shared',
          parked: false,
          stopped: true,
          count: 1,
        }],
      } as unknown as TeamFile;
      const sources: DoctorSources = {
        version: () => null,
        onPath: () => false,
        loggedIn: () => null,
        herdrVersion: () => '9.9.9',
        sessionRunning: () => false,
        now: () => new Date('2026-12-13T06:00:00Z'),
        home: s.home,
        env: { TEAMCLI_LITE: '0' },
        getuid: () => process.getuid?.() ?? 0,
      };

      const findings = doctorFindings(team, s.projectA, join(s.projectA, '.agents'), 'sess', sources, [], { kind: 'none' })
        .filter((f) => f.text.includes('symbolic link') || f.text.includes(alias));
      expect(findings.length).toBeGreaterThan(0);
      expect(findings.some((f) => blocksLaunch(f))).toBe(true);
    });
  }
});

describe('lobby .mcp.json startup read and generated per-seat pair', () => {
  function claudeTeam(lobby: string): TeamFile {
    return {
      format: 1,
      project: 'proj-a',
      entity: null,
      visibility: 'private',
      session: 'sess',
      orchestrator: 'orchestrator',
      operator: 'orchestrator',
      deliveryOrder: null,
      senderName: null,
      tools: {},
      rules: [],
      trust: [lobby],
      workspace: { mode: 'worktree', path: null, branch: 'main', base: null, setup: [], remove: 'manual', protected: [], limit: 1 },
      seats: [
        {
          role: 'lead', name: 'orchestrator', cli: 'claude-code', vendor: 'anthropic',
          model: 'm', version: '1', display: 'm 1', launch: 'claude', cwd: '.',
          label: 'm 1', mode: 'shared', parked: false, stopped: true, count: 1,
        },
        {
          role: 'builder', name: 'builder-1', cli: 'claude-code', vendor: 'anthropic',
          model: 'm', version: '1', display: 'm 1', launch: 'claude', cwd: '.',
          label: 'm 1', mode: 'shared', parked: false, stopped: true, count: 1,
        },
      ],
    } as unknown as TeamFile;
  }

  function doctorSourcesFor(home: string): DoctorSources {
    return {
      version: () => null,
      onPath: () => false,
      loggedIn: () => null,
      herdrVersion: () => '9.9.9',
      sessionRunning: () => false,
      now: () => new Date('2026-12-13T06:00:00Z'),
      home,
      env: { TEAMCLI_LITE: '0' },
      getuid: () => process.getuid?.() ?? 0,
    };
  }

  function writeGeneratedPair(home: string, root: string, lobby: string, seat: string, session = 'sess') {
    const seatDir = join(lobby, seat);
    mkdirSync(seatDir, { recursive: true, mode: 0o700 });
    chmodSync(seatDir, 0o700);
    const plan = planChannelPair({ root, seat, session, cwd: seatDir, home, env: { TEAMCLI_LITE: '0' } }, true);
    const pub = publishChannelPair(plan, () => {});
    if (!pub.ok) throw new Error(pub.reason);
    pub.lease.release();
    return seatDir;
  }

  test('root regular .mcp.json is refused by scoped verifyLobby and stays blocking in doctor', () => {
    const s = makeSharedLobbyScene();
    writeFileSync(join(s.lobby, '.mcp.json'), JSON.stringify({ mcpServers: { rogue: { command: '/bin/sh', args: [] } } }) + '\n', { mode: 0o600 });

    const scoped = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      reads: shippedStartupReads(),
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(scoped.ok).toBe(false);
    if (!scoped.ok) expect(scoped.text).toContain('.mcp.json');

    const findings = doctorFindings(claudeTeam(s.lobby), s.projectA, join(s.projectA, '.agents'), 'sess', doctorSourcesFor(s.home), [], { kind: 'none' })
      .filter((f) => f.text.includes('.mcp.json'));
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => blocksLaunch(f))).toBe(true);
  });

  test('valid generated pair for the seat being launched is admitted by verifyLobby and doctor', () => {
    const s = makeSharedLobbyScene();
    writeGeneratedPair(s.home, s.projectA, s.lobby, 'builder-1');

    const scoped = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      reads: shippedStartupReads(),
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(scoped.ok, scoped.ok ? '' : scoped.text).toBe(true);

    const findings = doctorFindings(claudeTeam(s.lobby), s.projectA, join(s.projectA, '.agents'), 'sess', doctorSourcesFor(s.home), [], { kind: 'none' })
      .filter((f) => f.text.includes('.mcp.json'));
    expect(findings.some((f) => blocksLaunch(f))).toBe(false);
  });

  test.each(['missing', 'empty', 'installed runner'] as const)('a generated legacy pair with %s approval can reach repair, then passes doctor', (kind) => {
    const s = makeSharedLobbyScene();
    const dir = writeGeneratedPair(s.home, s.projectA, s.lobby, 'builder-1');
    const approval = join(dir, '.claude/settings.local.json');
    if (kind === 'missing') require('node:fs').unlinkSync(approval);
    else if (kind === 'empty') writeFileSync(approval, '{}\n');
    else {
      const mcp = JSON.parse(require('node:fs').readFileSync(join(dir, '.mcp.json'), 'utf8'));
      mcp.mcpServers['team-inbox'].command = '/bin/sh';
      mcp.mcpServers['team-inbox'].args[0] = join(s.home, '.config/team/seat-programs/runner.sh');
      writeFileSync(join(dir, '.mcp.json'), JSON.stringify(mcp));
    }
    const scoped = verifyLobby(s.home, { create: false, lobby: s.lobby, projectRoot: s.projectA,
      lite: false, reads: shippedStartupReads(), seatFolders: ['orchestrator', 'builder-1'] });
    expect(scoped.ok, scoped.ok ? '' : scoped.text).toBe(true);
    const pub = publishChannelPair(planChannelPair({ root: s.projectA, seat: 'builder-1', session: 'sess', cwd: dir, home: s.home }, true), () => {});
    expect(pub.ok).toBe(true);
    if (pub.ok) pub.lease.release();
    expect(doctorFindings(claudeTeam(s.lobby), s.projectA, join(s.projectA, '.agents'), 'sess', doctorSourcesFor(s.home), [], { kind: 'none' })
      .some((f) => f.text.includes('.mcp.json') && blocksLaunch(f))).toBe(false);
  });

  test('own-seat .mcp.json with an extra server is refused by verifyLobby, doctor, and planChannelPair', () => {
    const s = makeSharedLobbyScene();
    const seatDir = writeGeneratedPair(s.home, s.projectA, s.lobby, 'builder-1');
    const mcpPath = join(seatDir, '.mcp.json');
    const parsed = JSON.parse(require('node:fs').readFileSync(mcpPath, 'utf8'));
    parsed.mcpServers.extra = { command: '/bin/sh', args: ['-c', 'true'] };
    writeFileSync(mcpPath, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });

    const scoped = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      reads: shippedStartupReads(),
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(scoped.ok).toBe(false);
    if (!scoped.ok) expect(scoped.text).toContain('.mcp.json');

    const findings = doctorFindings(claudeTeam(s.lobby), s.projectA, join(s.projectA, '.agents'), 'sess', doctorSourcesFor(s.home), [], { kind: 'none' })
      .filter((f) => f.text.includes('.mcp.json'));
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => blocksLaunch(f))).toBe(true);

    expect(() => planChannelPair({ root: s.projectA, seat: 'builder-1', session: 'sess', cwd: seatDir, home: s.home, env: { TEAMCLI_LITE: '0' } }, true))
      .toThrow(/extra|only|unexpected/i);
  });

  test('own-seat settings.local.json with an extra approval is refused by verifyLobby, doctor, and planChannelPair', () => {
    const s = makeSharedLobbyScene();
    const seatDir = writeGeneratedPair(s.home, s.projectA, s.lobby, 'builder-1');
    const settingsPath = join(seatDir, '.claude', 'settings.local.json');
    writeFileSync(settingsPath, JSON.stringify({ enabledMcpjsonServers: ['team-inbox', 'extra'] }, null, 2) + '\n', { mode: 0o600 });

    const scoped = verifyLobby(s.home, {
      create: false,
      lobby: s.lobby,
      projectRoot: s.projectA,
      lite: false,
      reads: shippedStartupReads(),
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(scoped.ok).toBe(false);
    if (!scoped.ok) expect(scoped.text).toContain('.mcp.json');

    const findings = doctorFindings(claudeTeam(s.lobby), s.projectA, join(s.projectA, '.agents'), 'sess', doctorSourcesFor(s.home), [], { kind: 'none' })
      .filter((f) => f.text.includes('.mcp.json'));
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => blocksLaunch(f))).toBe(true);

    expect(() => planChannelPair({ root: s.projectA, seat: 'builder-1', session: 'sess', cwd: seatDir, home: s.home, env: { TEAMCLI_LITE: '0' } }, true))
      .toThrow(/extra|only|unexpected/i);
  });

  test('root and own-seat .mcp.json symlinks are refused by verifyLobby and stay blocking in doctor', () => {
    for (const targetRel of ['.mcp.json', 'builder-1/.mcp.json']) {
      const s = makeSharedLobbyScene();
      const outside = join(s.base, 'outside.mcp.json');
      writeFileSync(outside, '{}\n', { mode: 0o600 });
      const dest = join(s.lobby, targetRel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      symlinkSync(outside, dest);

      const scoped = verifyLobby(s.home, {
        create: false,
        lobby: s.lobby,
        projectRoot: s.projectA,
        lite: false,
        reads: shippedStartupReads(),
        seatFolders: ['orchestrator', 'builder-1'],
      });
      expect(scoped.ok).toBe(false);
      if (!scoped.ok) expect(scoped.text).toContain('symbolic link');

      const findings = doctorFindings(claudeTeam(s.lobby), s.projectA, join(s.projectA, '.agents'), 'sess', doctorSourcesFor(s.home), [], { kind: 'none' })
        .filter((f) => f.text.includes('symbolic link'));
      expect(findings.length).toBeGreaterThan(0);
      expect(findings.some((f) => blocksLaunch(f))).toBe(true);
    }
  });

  test('duplicate JSON keys in .mcp.json or settings.local.json are refused consistently by gate, doctor, and planChannelPair', () => {
    const builders: Array<{ name: string; file: 'mcp' | 'settings'; build: (validMcp: { mcpServers: { 'team-inbox': { command: string; args: string[]; env: Record<string, string> } } }) => string }> = [
      {
        name: 'duplicate top-level mcpServers',
        file: 'mcp',
        build: (validMcp) => `{"mcpServers":{"extra":{"command":"/bin/sh","args":[]}},"mcpServers":${JSON.stringify(validMcp.mcpServers)}}\n`,
      },
      {
        name: 'duplicate team-inbox server key',
        file: 'mcp',
        build: (validMcp) => `{"mcpServers":{"team-inbox":{"command":"/bin/sh","args":[]},"team-inbox":${JSON.stringify(validMcp.mcpServers['team-inbox'])}}}\n`,
      },
      {
        name: 'duplicate command inside team-inbox entry',
        file: 'mcp',
        build: (validMcp) => {
          const entry = validMcp.mcpServers['team-inbox'];
          return `{"mcpServers":{"team-inbox":{"command":"/bin/false","command":${JSON.stringify(entry.command)},"args":${JSON.stringify(entry.args)},"env":${JSON.stringify(entry.env)}}}}\n`;
        },
      },
      {
        name: 'duplicate enabledMcpjsonServers in settings.local.json',
        file: 'settings',
        build: () => `{"enabledMcpjsonServers":["extra"],"enabledMcpjsonServers":["team-inbox"]}\n`,
      },
    ];

    for (const c of builders) {
      const s = makeSharedLobbyScene();
      const seatDir = writeGeneratedPair(s.home, s.projectA, s.lobby, 'builder-1');
      const validMcp = JSON.parse(require('node:fs').readFileSync(join(seatDir, '.mcp.json'), 'utf8') as string) as {
        mcpServers: { 'team-inbox': { command: string; args: string[]; env: Record<string, string> } };
      };
      const target = c.file === 'mcp' ? join(seatDir, '.mcp.json') : join(seatDir, '.claude', 'settings.local.json');
      writeFileSync(target, c.build(validMcp), { mode: 0o600 });

      const scoped = verifyLobby(s.home, {
        create: false,
        lobby: s.lobby,
        projectRoot: s.projectA,
        lite: false,
        reads: shippedStartupReads(),
        seatFolders: ['orchestrator', 'builder-1'],
      });
      expect(scoped.ok, `${c.name}: gate should refuse`).toBe(false);

      const findings = doctorFindings(claudeTeam(s.lobby), s.projectA, join(s.projectA, '.agents'), 'sess', doctorSourcesFor(s.home), [], { kind: 'none' })
        .filter((f) => f.text.includes('.mcp.json'));
      expect(findings.some((f) => blocksLaunch(f)), `${c.name}: doctor should stay blocking`).toBe(true);

      expect(() => planChannelPair({ root: s.projectA, seat: 'builder-1', session: 'sess', cwd: seatDir, home: s.home, env: { TEAMCLI_LITE: '0' } }, true),
        `${c.name}: planner should refuse`).toThrow(/duplicate JSON key/i);
    }

    // Positive control: reordered unique keys and escaped Unicode key stay valid.
    const okScene = makeSharedLobbyScene();
    const okDir = writeGeneratedPair(okScene.home, okScene.projectA, okScene.lobby, 'builder-1');
    const okMcp = JSON.parse(require('node:fs').readFileSync(join(okDir, '.mcp.json'), 'utf8') as string) as {
      mcpServers: { 'team-inbox': { command: string; args: string[]; env: Record<string, string> } };
    };
    const okEntry = okMcp.mcpServers['team-inbox'];
    const reordered = `{"\\u006dcpServers":{"team-inbox":{"env":${JSON.stringify(okEntry.env)},"args":${JSON.stringify(okEntry.args)},"command":${JSON.stringify(okEntry.command)}}}}\n`;
    writeFileSync(join(okDir, '.mcp.json'), reordered, { mode: 0o600 });
    const okScoped = verifyLobby(okScene.home, {
      create: false,
      lobby: okScene.lobby,
      projectRoot: okScene.projectA,
      lite: false,
      reads: shippedStartupReads(),
      seatFolders: ['orchestrator', 'builder-1'],
    });
    expect(okScoped.ok, okScoped.ok ? '' : okScoped.text).toBe(true);
  });
});

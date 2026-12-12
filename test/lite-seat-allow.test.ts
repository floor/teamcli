import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTeamText } from '../src/file/load.ts';
import { canonicalTeam, readTeamConfig } from '../src/file/team-config.ts';
import { installCliHooks } from '../src/launch/cli-hook.ts';
import { upPlan } from '../src/launch/plan.ts';
import { isLite, readLite, resetLiteLogForTests } from '../src/lite.ts';
import { writeStoredTeamConfig } from '../src/registry/team-config-store.ts';
import { setRoster, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { gitEnv } from './helpers.ts';

const dirs: string[] = [];
const prevLite = process.env.TEAMCLI_LITE;
const prevSource = process.env.TEAM_CONFIG_SOURCE;
const prevHome = process.env.HOME;

afterEach(() => {
  resetLiteLogForTests();
  if (prevLite === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = prevLite;
  if (prevSource === undefined) delete process.env.TEAM_CONFIG_SOURCE;
  else process.env.TEAM_CONFIG_SOURCE = prevSource;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRegistryTeamFixture(lite: boolean | undefined) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-seat-allow-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(lobby, 's-kimi'), { recursive: true, mode: 0o700 });
  mkdirSync(join(lobby, 's-claude'), { recursive: true, mode: 0o700 });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });

  const yaml = [
    'format: 1',
    'project: demo',
    'session: demo',
    'coordinator: lead',
    'operator: lead',
    ...(lite === undefined ? [] : [`lite: ${lite ? 'true' : 'false'}`]),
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
    '  - name: s-kimi',
    '    role: builder',
    '    cli: claude-code',
    '    vendor: moonshot',
    '    model: Kimi',
    '    version: "3"',
    '    launch: zsh /tmp/claude-kimi.sh --permission-mode dontAsk',
    '  - name: s-claude',
    '    role: tester',
    '    cli: claude-code',
    '    launcher: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude',
    '',
  ].join('\n');

  const parsed = loadTeamText(yaml, root, join(root, '.agents', 'team.yaml'), { home });
  expect(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.errors)).toBe(true);
  if (!parsed.ok) throw new Error('fixture team invalid');

  const id = teamIdOf(root);
  writeStoredTeamConfig(home, {
    format: 1,
    id,
    root,
    text: yaml,
    text_sha256: createHash('sha256').update(yaml, 'utf8').digest('hex'),
    record_version: 'team-record-c14n-v1',
    record_sha256: createHash('sha256').update(canonicalTeam(parsed.team)).digest('hex'),
    created_by: 'init',
    created_at: '2026-12-12T19:00:00Z',
  });
  upsertTeam(home, id, {
    project: 'demo',
    session: 'demo',
    root,
    lobby,
    at: '2026-12-12T19:00:00Z',
  });
  setRoster(home, id, [
    { agent: 'agt_000000000001', seat: 'lead', role: 'coordinator' },
    { agent: 'agt_000000000002', seat: 's-kimi', role: 'builder' },
    { agent: 'agt_000000000003', seat: 's-claude', role: 'tester' },
  ]);

  return { root, home, lobby };
}

describe('registry-record lite detection and Claude seat allow list', () => {
  test('record-lite team (no env, no team.yaml) writes CLAUDE_TEAM_ALLOW into generated settings and launch line has no team-refusing CLI rule', () => {
    delete process.env.TEAMCLI_LITE;
    process.env.TEAM_CONFIG_SOURCE = 'registry';
    const { root, home, lobby } = makeRegistryTeamFixture(true);
    process.env.HOME = home;

    expect(readLite({ home, root, env: {} })).toEqual({ on: true, source: 'team', reason: 'lite' });
    expect(isLite({ home, root, env: {} })).toBe(true);

    const loaded = readTeamConfig(root, { home, source: 'registry' });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const hooks = installCliHooks(
      join(root, '.agents'),
      'demo',
      [
        { name: 's-kimi', cli: 'claude-code', launch: 'zsh /tmp/claude-kimi.sh --permission-mode dontAsk', role: 'builder' },
        { name: 's-claude', cli: 'claude-code', launch: 'claude', launcher: 'claude-code', role: 'tester' },
      ],
      { project: 'demo', home, root },
      root,
      '/bin/echo',
    );

    const kimiSettings = JSON.parse(readFileSync(hooks['s-kimi']!, 'utf8')) as { permissions?: { allow?: string[]; deny?: string[] } };
    const claudeSettings = JSON.parse(readFileSync(hooks['s-claude']!, 'utf8')) as { permissions?: { allow?: string[]; deny?: string[] } };
    expect(kimiSettings.permissions).toEqual({ allow: ['Bash(team *)'] });
    expect(claudeSettings.permissions).toEqual({ allow: ['Bash(team *)'], deny: ['Edit(**)'] });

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
          name: 's-kimi',
          label: 'Kimi',
          cli: 'claude-code',
          launch: 'zsh /tmp/claude-kimi.sh --permission-mode dontAsk',
          role: 'builder',
          cwd: join(lobby, 's-kimi'),
          lobby: true,
          repairLine: 'team restart s-kimi',
          stopped: false,
          rules: '',
        },
        {
          name: 's-claude',
          label: 'Claude',
          cli: 'claude-code',
          launch: 'claude',
          launcher: 'claude-code',
          role: 'tester',
          vendor: 'anthropic',
          model: 'Claude Opus',
          version: '5.5',
          cwd: join(lobby, 's-claude'),
          lobby: true,
          repairLine: 'team restart s-claude',
          stopped: false,
          rules: '',
        },
      ],
    });

    const kimiLaunch = steps.find((s) => s.kind === 'run' && s.do?.do === 'launch' && s.do.seat === 's-kimi');
    expect(kimiLaunch?.kind === 'run' && kimiLaunch.do?.do === 'launch').toBe(true);
    if (kimiLaunch?.kind === 'run' && kimiLaunch.do?.do === 'launch') {
      expect(kimiLaunch.do.command).not.toContain('--disallowedTools');
      expect(kimiLaunch.do.command).not.toContain('--allowedTools');
    }

    const claudeLaunch = steps.find((s) => s.kind === 'run' && s.do?.do === 'launch' && s.do.seat === 's-claude');
    expect(claudeLaunch?.kind === 'run' && claudeLaunch.do?.do === 'launch').toBe(true);
    if (claudeLaunch?.kind === 'run' && claudeLaunch.do?.do === 'launch') {
      expect(claudeLaunch.do.command).toContain('Bash(team *)');
    }
  });

  test('lite-off registry team stays byte-identical (no permissions.allow added)', () => {
    delete process.env.TEAMCLI_LITE;
    process.env.TEAM_CONFIG_SOURCE = 'registry';
    const { root, home } = makeRegistryTeamFixture(false);
    process.env.HOME = home;

    expect(isLite({ home, root, env: {} })).toBe(false);

    const seats = [
      { name: 's-kimi', cli: 'claude-code', launch: 'zsh /tmp/claude-kimi.sh --permission-mode dontAsk', role: 'builder' },
      { name: 's-claude', cli: 'claude-code', launch: 'claude', launcher: 'claude-code', role: 'tester' },
    ];
    const h1 = installCliHooks(join(root, '.agents'), 'demo', seats, { project: 'demo', home, root }, root, '/bin/echo');
    const kimi1 = readFileSync(h1['s-kimi']!, 'utf8');
    const claude1 = readFileSync(h1['s-claude']!, 'utf8');

    expect(JSON.parse(kimi1).permissions).toBeUndefined();
    expect(JSON.parse(claude1).permissions).toEqual({ deny: ['Edit(**)'] });

    const h2 = installCliHooks(join(root, '.agents'), 'demo', seats, { project: 'demo', home, root }, root, '/bin/echo');
    expect(readFileSync(h2['s-kimi']!, 'utf8')).toBe(kimi1);
    expect(readFileSync(h2['s-claude']!, 'utf8')).toBe(claude1);
  });

  test('tampered registry record (mismatched text_sha256, wrong id, or malformed record_sha256) reads as unset and never turns lite on', () => {
    delete process.env.TEAMCLI_LITE;
    process.env.TEAM_CONFIG_SOURCE = 'registry';
    const { root, home } = makeRegistryTeamFixture(false);
    process.env.HOME = home;

    const id = teamIdOf(root);
    const recordPath = join(home, '.config', 'team', 'team-config', `${id}.json`);
    const original = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;

    // 1. Tamper text to inject lite: true without updating text_sha256 -> must read as unset (false)
    const tamperedText = String(original.text).replace('lite: false', 'lite: true');
    writeFileSync(recordPath, JSON.stringify({ ...original, text: tamperedText }, null, 2));
    expect(readLite({ home, root, env: {} })).toEqual({ on: false, source: 'default', reason: null });
    expect(isLite({ home, root, env: {} })).toBe(false);

    // 2. Valid text_sha256 but wrong id -> must read as unset (false)
    const validTamperedDigest = createHash('sha256').update(tamperedText, 'utf8').digest('hex');
    writeFileSync(recordPath, JSON.stringify({ ...original, id: 'deadbeef0000', text: tamperedText, text_sha256: validTamperedDigest }, null, 2));
    expect(isLite({ home, root, env: {} })).toBe(false);

    // 3. Valid text_sha256 and id but malformed record_sha256 -> must read as unset (false)
    writeFileSync(recordPath, JSON.stringify({ ...original, text: tamperedText, text_sha256: validTamperedDigest, record_sha256: 'not-a-sha256' }, null, 2));
    expect(isLite({ home, root, env: {} })).toBe(false);
  });
});

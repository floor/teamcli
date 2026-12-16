// Independent tests for fix/channel-pair-add-root: synthetic fixtures only.
// Probes: registered-team channel add, duplicate/previous-name root records,
// pre-preflight team recording and refused-add hygiene, missing/unsafe lobby & cwd gates,
// and cross-team seat isolation.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { Launch } from '../src/commands/up.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { prepareChannelConfig } from '../src/mcp/launch-config.ts';
import { getTeam, readTeams, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { CLAUDE_IDLE, gitEnv, recordRenames, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T12:00:00Z');
const FLAG = '--dangerously-load-development-channels server:team-inbox';
const EPOCH = 'run_112233445566';
const SESSION = 'indep-chan-session';
const owner = { kind: 'owner' } as const;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'ignore',
    env: gitEnv(),
  });
}

function makeTeamRepo(base: string, home: string, name: string, lobbyPath: string, opts: {
  session?: string;
  seats?: string[];
  trustLobby?: boolean;
  includeLobby?: boolean;
} = {}) {
  const session = opts.session ?? SESSION;
  const seats = opts.seats ?? ['lead', 'worker'];
  const trustLobby = opts.trustLobby ?? true;
  const project = join(base, name);
  mkdirSync(join(project, '.agents'), { recursive: true });
  const remote = join(base, `${name}-remote.git`);
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  git(project, 'init', '-q', '-b', 'main');
  writeFileSync(join(project, 'README.md'), `${name}\n`);
  git(project, 'add', 'README.md');
  git(project, 'commit', '-q', '-m', 'init');
  git(project, 'remote', 'add', 'origin', remote);
  git(project, 'push', '-q', '-u', 'origin', 'main');

  const trustLines = [`  - ${project}`, ...(trustLobby ? [`  - ${lobbyPath}`] : [])].join('\n');
  const seatYaml = seats.map((seat) => `  - name: ${seat}
    role: ${seat === 'lead' ? 'coordinator' : 'implementer'}
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5 ${FLAG}`).join('\n');

  const text = `format: 1
project: ${name}
session: ${session}
coordinator: lead
operator: lead
${opts.includeLobby === false ? '' : `lobby: ${lobbyPath}\n`}trust:
${trustLines}
workspace:
  mode: shared
  base: main
seats:
${seatYaml}
`;
  writeFileSync(join(project, '.agents', 'team.yaml'), text);
  const loaded = loadTeamFile(project, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  writeApproval(
    storePath(loaded.team.project, loaded.root, home),
    { approval: approvalOf(loaded.team, loaded.root, NOW), file: text },
    loaded.team.seats,
    home,
    NOW,
  );
  return { project, session, text, loaded };
}

function writeClaim(project: string, session: string, seats: string[], epoch = EPOCH): void {
  writeFileSync(join(project, '.agents', 'team.state.json'), JSON.stringify({
    format: 1,
    sessions: {
      [session]: {
        seats: Object.fromEntries(seats.map((s) => [s, { stage: 'launched', pane: `pane-${s}` }])),
        worktrees: {},
        briefs: Object.fromEntries(seats.map((s) => [s, {
          id: '01234567-0000-4000-8000-000000000001',
          incarnation: 'inc_0123456789ab',
          epoch,
          at: '2026-12-13T12:00:00Z',
          sha256: 'b'.repeat(64),
          stage: 'ready',
        }])),
      },
    },
  }));
}

function makeFakeLaunch(opts: { failCreate?: boolean; onCreate?: (label: string) => void } = {}) {
  const panes = new Map<string, { text: string; agent: boolean }>();
  let n = 0;
  let clock = NOW.getTime();
  const state = {
    session: 'running' as 'absent' | 'running',
    creates: [] as string[],
    commands: [] as string[],
  };
  const launch: Launch = {
    sessionState: () => state.session,
    startServer() { state.session = 'running'; return true; },
    sessionUp: () => state.session === 'running',
    createWorkspace(_session, _cwd, label) {
      opts.onCreate?.(label);
      if (opts.failCreate) return null;
      n += 1;
      panes.set(`w${n}:p1`, { text: CLAUDE_IDLE, agent: false });
      state.creates.push(label);
      return { pane: `w${n}:p1`, workspace: `w${n}` };
    },
    paneRun(_session, pane, command) {
      state.commands.push(command);
      const p = panes.get(pane);
      if (p) p.agent = true;
      return true;
    },
    renameAgent: () => true,
    closeWorkspace: () => true,
    agentPanes: () => [...panes].filter(([, p]) => p.agent).map(([id]) => id),
    agents: () => [],
    workspacePanes: (_session, ws) => {
      const found = [...panes.keys()].filter((p) => p.startsWith(`${ws}:`));
      return found.length > 0 ? found : [`${ws}:p1`];
    },
    paneText: (_session, pane) => panes.get(pane)?.text ?? '',
    foreground: () => ['claude'],
    sleep: async (ms) => { clock += ms; },
    now: () => new Date(clock),
  };
  recordRenames(launch);
  return { launch, state };
}

function makeAddSources(home: string, launch: Launch, sessionState: () => 'absent' | 'running'): AddSources {
  const doctor: DoctorSources = {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => sessionState() === 'running',
    now: () => NOW,
    home,
  };
  return {
    home,
    sessionState,
    agents: () => [],
    workspaces: () => [],
    doctor,
    now: () => NOW,
    launch,
  };
}

function baseWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'chan-add-root-indep-')));
  dirs.push(base);
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  return { base, home, lobby };
}

describe('independent: team add of a new channel seat', () => {
  test('team add of a new channel seat to an already-registered team succeeds without prior roster line', async () => {
    const { base, home, lobby } = baseWorld();
    const { project, session } = makeTeamRepo(base, home, 'alpha', lobby, { seats: ['lead', 'worker'] });
    // Pre-register the team with only the lead in its roster (no newseat entry yet).
    upsertTeam(home, teamIdOf(project), {
      root: project,
      project: 'alpha',
      session,
      lobby,
      roster: [{ agent: 'agt_000000000001', seat: 'lead', role: 'coordinator' }],
    });

    const { launch, state } = makeFakeLaunch();
    const io = testIo(project, owner);
    const code = await runAdd(['newseat', '--like', 'worker'], io, makeAddSources(home, launch, () => state.session));
    expect(code, io.out + io.err).toBe(0);
    expect(state.creates).toContain('newseat');
    expect(existsSync(join(lobby, 'newseat', '.mcp.json'))).toBe(true);
  });

  test('team add records an unregistered team before channel preflight runs', async () => {
    const { base, home, lobby } = baseWorld();
    const { project } = makeTeamRepo(base, home, 'fresh-team', lobby, { seats: ['lead', 'worker'] });
    expect(getTeam(home, teamIdOf(project))).toBeNull();

    let recordedBeforeCreate = false;
    const { launch, state } = makeFakeLaunch({
      onCreate: () => {
        const rec = getTeam(home, teamIdOf(project));
        recordedBeforeCreate = rec !== null && realpathSync(rec.root) === project;
      },
    });
    const io = testIo(project, owner);
    const code = await runAdd(['newseat', '--like', 'worker'], io, makeAddSources(home, launch, () => state.session));
    expect(code, io.out + io.err).toBe(0);
    expect(recordedBeforeCreate).toBe(true);
    expect(existsSync(join(lobby, 'newseat', '.mcp.json'))).toBe(true);
  });

  test('refused team add (duplicate seat name, unapproved file, unsafe lobby) leaves no stray team record', async () => {
    // 1. Duplicate seat name refused before ensureTeam
    {
      const { base, home, lobby } = baseWorld();
      const { project } = makeTeamRepo(base, home, 'dup-team', lobby, { seats: ['lead', 'worker'] });
      const { launch, state } = makeFakeLaunch();
      const io = testIo(project, owner);
      const code = await runAdd(['worker', '--like', 'worker'], io, makeAddSources(home, launch, () => state.session));
      expect(code).not.toBe(0);
      expect(getTeam(home, teamIdOf(project))).toBeNull();
      expect(Object.keys(readTeams(home))).toHaveLength(0);
    }

    // 2. Unapproved team.yaml edit refused before ensureTeam
    {
      const { base, home, lobby } = baseWorld();
      const { project, text } = makeTeamRepo(base, home, 'unapproved-team', lobby, { seats: ['lead', 'worker'] });
      writeFileSync(join(project, '.agents', 'team.yaml'), `${text}\n# tampered\n`);
      const { launch, state } = makeFakeLaunch();
      const io = testIo(project, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: SESSION });
      const code = await runAdd(['newseat', '--like', 'worker'], io, makeAddSources(home, launch, () => state.session));
      expect(code).not.toBe(0);
      expect(getTeam(home, teamIdOf(project))).toBeNull();
      expect(Object.keys(readTeams(home))).toHaveLength(0);
    }

    // 3. Unsafe (world-writable) lobby refused before ensureTeam
    {
      const { base, home, lobby } = baseWorld();
      chmodSync(lobby, 0o777);
      const { project } = makeTeamRepo(base, home, 'unsafe-lobby-team', lobby, { seats: ['lead', 'worker'] });
      const { launch, state } = makeFakeLaunch();
      const io = testIo(project, owner);
      const code = await runAdd(['newseat', '--like', 'worker'], io, makeAddSources(home, launch, () => state.session));
      expect(code).not.toBe(0);
      expect(getTeam(home, teamIdOf(project))).toBeNull();
      expect(Object.keys(readTeams(home))).toHaveLength(0);
    }
  });
});

describe('independent: duplicate and previous-name root records', () => {
  test('stale previous-name record for the same root resolves to the canonical record only', () => {
    const { base, home, lobby } = baseWorld();
    const staleLobby = join(home, '.config', 'team', 'stale-lobby');
    mkdirSync(staleLobby, { mode: 0o700 });
    const { project, session } = makeTeamRepo(base, home, 'canon', lobby, { seats: ['lead', 'worker'] });
    writeClaim(project, session, ['lead', 'worker']);

    // Canonical record
    upsertTeam(home, teamIdOf(project), {
      root: project,
      project: 'canon',
      session,
      lobby,
      roster: [{ agent: 'agt_000000000001', seat: 'lead', role: 'coordinator' }],
    });
    // Stale previous-name record pointing at the same root with a different lobby
    upsertTeam(home, 'legacy-canon-name', {
      root: project,
      project: 'legacy-canon-name',
      session,
      lobby: staleLobby,
      roster: [{ agent: 'agt_000000000009', seat: 'worker', role: 'implementer' }],
    });

    const res = prepareChannelConfig({ root: project, home, seat: 'worker', session, cwd: join(lobby, 'worker'), epoch: EPOCH });
    expect(res.ok, res.ok ? '' : res.reason).toBe(true);
    if (res.ok) res.lease.release();
    expect(existsSync(join(lobby, 'worker', '.mcp.json'))).toBe(true);
    expect(existsSync(join(staleLobby, 'worker', '.mcp.json'))).toBe(false);
  });

  test('root registered only under a previous/non-canonical name (missing canonical id) is refused', () => {
    const { base, home, lobby } = baseWorld();
    const { project, session } = makeTeamRepo(base, home, 'renamed', lobby, { seats: ['lead', 'worker'] });
    writeClaim(project, session, ['lead', 'worker']);

    upsertTeam(home, 'old-name-only', {
      root: project,
      project: 'old-name-only',
      session,
      lobby,
      roster: [{ agent: 'agt_000000000002', seat: 'worker', role: 'implementer' }],
    });

    const res = prepareChannelConfig({ root: project, home, seat: 'worker', session, cwd: join(lobby, 'worker'), epoch: EPOCH });
    expect(res.ok).toBe(false);
    expect(existsSync(join(lobby, 'worker', '.mcp.json'))).toBe(false);
  });

  test('canonical id pointing to a different root is refused even when another record names this root', () => {
    const { base, home, lobby } = baseWorld();
    const { project, session } = makeTeamRepo(base, home, 'hijack', lobby, { seats: ['lead', 'worker'] });
    const decoy = join(base, 'decoy');
    mkdirSync(decoy, { mode: 0o700 });
    writeClaim(project, session, ['lead', 'worker']);

    upsertTeam(home, teamIdOf(project), {
      root: decoy,
      project: 'hijack',
      session,
      lobby,
      roster: [{ agent: 'agt_000000000001', seat: 'worker', role: 'implementer' }],
    });
    upsertTeam(home, 'duplicate-entry', {
      root: project,
      project: 'hijack',
      session,
      lobby,
      roster: [{ agent: 'agt_000000000002', seat: 'worker', role: 'implementer' }],
    });

    const res = prepareChannelConfig({ root: project, home, seat: 'worker', session, cwd: join(lobby, 'worker'), epoch: EPOCH });
    expect(res.ok).toBe(false);
    expect(existsSync(join(lobby, 'worker', '.mcp.json'))).toBe(false);
  });

  test('symlink alias to a registered root resolves via realpath to the canonical team', () => {
    const { base, home, lobby } = baseWorld();
    const { project, session } = makeTeamRepo(base, home, 'real-root', lobby, { seats: ['lead', 'worker'] });
    writeClaim(project, session, ['lead', 'worker']);
    upsertTeam(home, teamIdOf(project), {
      root: project,
      project: 'real-root',
      session,
      lobby,
      roster: [{ agent: 'agt_000000000001', seat: 'lead', role: 'coordinator' }],
    });
    const alias = join(base, 'alias-root');
    symlinkSync(project, alias);

    const res = prepareChannelConfig({ root: alias, home, seat: 'worker', session, cwd: join(lobby, 'worker'), epoch: EPOCH });
    expect(res.ok, res.ok ? '' : res.reason).toBe(true);
    if (res.ok) res.lease.release();
    expect(existsSync(join(lobby, 'worker', '.mcp.json'))).toBe(true);
  });
});

describe('independent: missing/unsafe lobby and cwd gates', () => {
  test('a missing trusted lobby is created privately with its own channel pair', () => {
    const { base, home } = baseWorld();
    const missingLobby = join(home, '.config', 'team', 'absent-lobby');
    const { project, session } = makeTeamRepo(base, home, 'no-lobby', missingLobby, { seats: ['lead', 'worker'] });
    writeClaim(project, session, ['lead', 'worker']);
    upsertTeam(home, teamIdOf(project), { root: project, project: 'no-lobby', session, lobby: missingLobby, roster: [] });

    const res = prepareChannelConfig({ root: project, home, seat: 'worker', session, cwd: join(missingLobby, 'worker'), epoch: EPOCH });
    expect(res.ok, res.ok ? '' : res.reason).toBe(true);
    if (!res.ok) throw new Error(res.reason);
    try {
      for (const folder of [missingLobby, join(missingLobby, 'worker')]) {
        const stat = lstatSync(folder);
        expect(stat.isDirectory()).toBe(true);
        expect(stat.isSymbolicLink()).toBe(false);
        expect(stat.mode & 0o777).toBe(0o700);
        expect(stat.uid).toBe(process.getuid!());
      }
      const channelPath = join(missingLobby, 'worker', '.mcp.json');
      const settingsPath = join(missingLobby, 'worker', '.claude', 'settings.local.json');
      for (const path of [channelPath, settingsPath]) {
        const stat = lstatSync(path);
        expect(stat.isFile()).toBe(true);
        expect(stat.isSymbolicLink()).toBe(false);
        expect(stat.mode & 0o777).toBe(0o600);
        expect(stat.uid).toBe(process.getuid!());
        expect(stat.nlink).toBe(1);
      }
      const channel = JSON.parse(readFileSync(channelPath, 'utf8'));
      const args: string[] = channel.mcpServers['team-inbox'].args;
      expect(args.slice(args.indexOf('--seat'), args.indexOf('--seat') + 2)).toEqual(['--seat', 'worker']);
      expect(JSON.parse(readFileSync(settingsPath, 'utf8')).enabledMcpjsonServers).toContain('team-inbox');
    } finally {
      res.lease.release();
    }
  });

  test('unsafe (group/world-writable or symlinked) lobby is refused by prepareChannelConfig', () => {
    // Group/world-writable
    {
      const { base, home, lobby } = baseWorld();
      chmodSync(lobby, 0o777);
      const { project, session } = makeTeamRepo(base, home, 'wide-lobby', lobby, { seats: ['lead', 'worker'] });
      writeClaim(project, session, ['lead', 'worker']);
      upsertTeam(home, teamIdOf(project), { root: project, project: 'wide-lobby', session, lobby, roster: [] });

      const res = prepareChannelConfig({ root: project, home, seat: 'worker', session, cwd: join(lobby, 'worker'), epoch: EPOCH });
      expect(res.ok).toBe(false);
      expect(existsSync(join(lobby, 'worker', '.mcp.json'))).toBe(false);
    }

    // Symlinked lobby (replaced after team setup/registration)
    {
      const { base, home, lobby } = baseWorld();
      const target = join(base, 'outside-lobby');
      mkdirSync(target, { mode: 0o700 });
      const { project, session } = makeTeamRepo(base, home, 'link-lobby', lobby, { seats: ['lead', 'worker'] });
      writeClaim(project, session, ['lead', 'worker']);
      upsertTeam(home, teamIdOf(project), { root: project, project: 'link-lobby', session, lobby, roster: [] });
      rmSync(lobby, { recursive: true, force: true });
      symlinkSync(target, lobby);

      const res = prepareChannelConfig({ root: project, home, seat: 'worker', session, cwd: join(lobby, 'worker'), epoch: EPOCH });
      expect(res.ok).toBe(false);
      expect(existsSync(join(target, 'worker', '.mcp.json'))).toBe(false);
    }
  });

  test('untrusted or unregistered lobby is refused by prepareChannelConfig', () => {
    const { base, home, lobby } = baseWorld();
    const otherLobby = join(home, '.config', 'team', 'other-lobby');
    mkdirSync(otherLobby, { mode: 0o700 });
    const { project, session } = makeTeamRepo(base, home, 'untrusted-lobby', lobby, { seats: ['lead', 'worker'] });
    writeClaim(project, session, ['lead', 'worker']);
    // Registry records a different lobby than the team file's lobby
    upsertTeam(home, teamIdOf(project), { root: project, project: 'untrusted-lobby', session, lobby: otherLobby, roster: [] });

    const res = prepareChannelConfig({ root: project, home, seat: 'worker', session, cwd: join(lobby, 'worker'), epoch: EPOCH });
    expect(res.ok).toBe(false);
    expect(existsSync(join(lobby, 'worker', '.mcp.json'))).toBe(false);
  });

  test('wrong cwd (other seat folder, project root, or outside dir) is refused', () => {
    const { base, home, lobby } = baseWorld();
    const { project, session } = makeTeamRepo(base, home, 'cwd-gate', lobby, { seats: ['lead', 'worker'] });
    writeClaim(project, session, ['lead', 'worker']);
    upsertTeam(home, teamIdOf(project), { root: project, project: 'cwd-gate', session, lobby, roster: [] });

    const outside = join(base, 'outside');
    mkdirSync(outside, { mode: 0o700 });

    for (const badCwd of [join(lobby, 'lead'), project, outside]) {
      const res = prepareChannelConfig({ root: project, home, seat: 'worker', session, cwd: badCwd, epoch: EPOCH });
      expect(res.ok).toBe(false);
      expect(existsSync(join(badCwd, '.mcp.json'))).toBe(false);
    }
    expect(existsSync(join(lobby, 'worker', '.mcp.json'))).toBe(false);
  });
});

describe('independent: cross-team seat isolation', () => {
  test('another team seat cannot be prepared through this team root', () => {
    const { base, home } = baseWorld();
    const lobbyA = join(home, '.config', 'team', 'lobby-a');
    const lobbyB = join(home, '.config', 'team', 'lobby-b');
    mkdirSync(lobbyA, { mode: 0o700 });
    mkdirSync(lobbyB, { mode: 0o700 });

    const teamA = makeTeamRepo(base, home, 'team-a', lobbyA, { seats: ['lead', 'shared-seat'] });
    const teamB = makeTeamRepo(base, home, 'team-b', lobbyB, { seats: ['lead', 'shared-seat', 'only-in-b'] });
    writeClaim(teamA.project, SESSION, ['lead', 'shared-seat', 'only-in-b']);
    writeClaim(teamB.project, SESSION, ['lead', 'shared-seat', 'only-in-b']);

    upsertTeam(home, teamIdOf(teamA.project), {
      root: teamA.project,
      project: 'team-a',
      session: SESSION,
      lobby: lobbyA,
      roster: [{ agent: 'agt_000000000001', seat: 'lead', role: 'coordinator' }],
    });
    upsertTeam(home, teamIdOf(teamB.project), {
      root: teamB.project,
      project: 'team-b',
      session: SESSION,
      lobby: lobbyB,
      roster: [
        { agent: 'agt_000000000002', seat: 'shared-seat', role: 'implementer' },
        { agent: 'agt_000000000003', seat: 'only-in-b', role: 'implementer' },
      ],
    });

    // 1. Seat declared only in Team B cannot be prepared via Team A's root (neither in lobbyA nor lobbyB)
    for (const cwd of [join(lobbyA, 'only-in-b'), join(lobbyB, 'only-in-b')]) {
      const res = prepareChannelConfig({ root: teamA.project, home, seat: 'only-in-b', session: SESSION, cwd, epoch: EPOCH });
      expect(res.ok).toBe(false);
    }
    expect(existsSync(join(lobbyA, 'only-in-b', '.mcp.json'))).toBe(false);
    expect(existsSync(join(lobbyB, 'only-in-b', '.mcp.json'))).toBe(false);

    // 2. Shared seat name prepared via Team A's root cannot target Team B's lobby
    const wrongLobby = prepareChannelConfig({
      root: teamA.project,
      home,
      seat: 'shared-seat',
      session: SESSION,
      cwd: join(lobbyB, 'shared-seat'),
      epoch: EPOCH,
    });
    expect(wrongLobby.ok).toBe(false);
    expect(existsSync(join(lobbyB, 'shared-seat', '.mcp.json'))).toBe(false);

    // 3. Shared seat name prepared via Team A's root writes only Team A's lobby, never Team B's
    const right = prepareChannelConfig({
      root: teamA.project,
      home,
      seat: 'shared-seat',
      session: SESSION,
      cwd: join(lobbyA, 'shared-seat'),
      epoch: EPOCH,
    });
    expect(right.ok, right.ok ? '' : right.reason).toBe(true);
    if (right.ok) right.lease.release();
    expect(existsSync(join(lobbyA, 'shared-seat', '.mcp.json'))).toBe(true);
    expect(existsSync(join(lobbyB, 'shared-seat', '.mcp.json'))).toBe(false);
  });
});

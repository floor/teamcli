// Synthetic teams, claims, folders and a fake pane host. No CLI-home reads or live launches.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runRemove } from '../src/commands/remove.ts';
import { beginSession } from '../src/sessions/registry.ts';
import { readState, updateState } from '../src/state.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { upPlan, type Step, type UpSeat } from '../src/launch/plan.ts';
import { installCliHooks } from '../src/launch/cli-hook.ts';
import { lobbyPretrustLine } from '../src/launch/pretrust.ts';
import { planChannelPair, prepareChannelConfig, publishChannelPair, retireClosedChannelFolder } from '../src/mcp/launch-config.ts';
import { readListener, writeListener } from '../src/mcp/inbox.ts';
import { runMcpServe } from '../src/mcp/serve.ts';
import { selfRunner } from '../src/mcp/register.ts';
import { upsertTeam, teamIdOf } from '../src/registry/teams.ts';
import { channelApprovalCommand } from '../src/mcp/channel-approval.ts';
import { cliWordList } from '../src/profiles/profile.ts';
import { namedLaunchDialog } from '../src/launch/named-dialog.ts';
import { readScreen } from '../src/watch/screen.ts';
import { seatStart } from '../src/worktree/place.ts';
import { testIo } from './helpers.ts';

const FLAG = '--dangerously-load-development-channels server:team-inbox';
const FIRST = 'run_0123456789ab';
const NEXT = 'run_ba9876543210';
const SESSION = 'synthetic-session';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// This lead explicitly opts into its synthetic lobby; lease and refusal checks keep that start.
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'channel-config-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(home, { mode: 0o700 });
  // The account state the registry writes, at an explicit mode: the seat scratch check reads it.
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true, mode: 0o755 });
  const file = join(root, '.agents/team.yaml');
  writeFileSync(file, `format: 1
project: synthetic-project
session: ${SESSION}
coordinator: alpha
operator: alpha
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
workspace:
  mode: shared
seats:
${['alpha', 'beta', 'plain'].map((name) => `  - name: ${name}
    role: ${name === 'alpha' ? 'coordinator' : 'worker'}${name === 'alpha' ? `\n    cwd: ${relative(root, lobby)}` : ''}
    cli: claude-code
    vendor: synthetic
    model: Test
    version: "1"
    launch: claude${name === 'plain' ? '' : ` ${FLAG}`}`).join('\n')}
`);
  upsertTeam(home, teamIdOf(root), { root, project: 'synthetic-project', session: SESSION, lobby,
    roster: ['alpha', 'beta', 'plain'].map((seat, i) => ({ agent: `agt_${String(i + 1).padStart(12, '0')}`, seat, role: 'worker' })) });
  const state = join(root, '.agents/team.state.json');
  const claim = (epoch: string | null, at = '2026-01-01T00:00:00Z') => {
    writeFileSync(state, JSON.stringify({ format: 1, sessions: { [SESSION]: {
      seats: { alpha: { stage: 'launched', pane: 'pane-alpha' }, beta: { stage: 'launched', pane: 'pane-beta' } },
      worktrees: {}, briefs: epoch === null ? {} : Object.fromEntries(['alpha', 'beta'].map((seat) => [seat, {
        id: '01234567-0000-4000-8000-000000000001', incarnation: 'inc_0123456789ab', epoch,
        at, sha256: 'a'.repeat(64), stage: 'ready',
      }])),
    } } }));
  };
  claim(FIRST);
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error('synthetic team fixture could not load');
  // Match up's installer: directory grants require each seat's private generated settings.
  const cliHooks = installCliHooks(join(root, '.agents'), SESSION, loaded.team.seats,
    { project: loaded.team.project, root, home }, root, '/synthetic/team/cli.js');
  expect(Object.keys(cliHooks).sort()).toEqual(['alpha', 'beta', 'plain']);
  const input = (seat = 'alpha', epoch: string | undefined = FIRST) => ({ root, home, seat, session: SESSION, cwd: join(lobby, seat), epoch });
  const config = (seat = 'alpha') => join(lobby, seat, '.mcp.json');
  const approval = (seat = 'alpha') => join(lobby, seat, '.claude/settings.local.json');
  return { base, home, root, lobby, file, claim, team: loaded.team, cliHooks, input, config, approval };
}

test('a channel launch with an explicit registered root does not need its new seat in the roster', () => {
  const w = world();
  upsertTeam(w.home, teamIdOf(w.root), {
    roster: [{ agent: 'agt_000000000001', seat: 'alpha', role: 'worker' }],
  });
  const result = prepareChannelConfig(w.input('beta'));
  expect(result.ok, result.ok ? '' : result.reason).toBe(true);
  if (result.ok) result.lease.release();
  expect(existsSync(w.config('beta'))).toBe(true);
  expect(existsSync(w.config('alpha'))).toBe(false);
});

test('another team holding the same seat and session cannot shadow the explicit launch root', () => {
  const w = world();
  const other = join(w.base, 'other-team'); mkdirSync(other);
  upsertTeam(w.home, teamIdOf(other), { root: other, project: 'other', session: SESSION,
    lobby: join(w.home, 'other-lobby'), roster: [{ agent: 'agt_000000000004', seat: 'beta', role: 'worker' }] });
  const result = prepareChannelConfig(w.input('beta'));
  expect(result.ok, result.ok ? '' : result.reason).toBe(true);
  if (result.ok) result.lease.release();
  expect(existsSync(w.config('beta'))).toBe(true);
  expect(existsSync(join(other, '.mcp.json'))).toBe(false);
});

test('a stale previous-name record for the same root cannot make a channel launch ambiguous', () => {
  const w = world();
  upsertTeam(w.home, 'old-project', { root: w.root, project: 'old-project', session: SESSION,
    lobby: w.lobby, roster: [{ agent: 'agt_000000000004', seat: 'beta', role: 'worker' }] });
  const result = prepareChannelConfig(w.input('beta'));
  expect(result.ok, result.ok ? '' : result.reason).toBe(true);
  if (result.ok) result.lease.release();
});

test('the canonical registry entry must still name the explicit root', () => {
  const w = world();
  const other = join(w.base, 'wrong-root'); mkdirSync(other);
  upsertTeam(w.home, teamIdOf(w.root), { root: other });
  expect(prepareChannelConfig(w.input('beta')).ok).toBe(false);
  expect(existsSync(w.config('beta'))).toBe(false);
});

test('a cold session move rebinds only the team-owned project channel', () => {
  const w = world();
  const old = 'floor-synthetic-project';
  const current = 'synthetic-project';
  const id = teamIdOf(w.root);
  const statePath = join(w.root, '.agents/team.state.json');
  const definition = readFileSync(w.file, 'utf8').replace(`session: ${SESSION}`, 'entity: floor');
  const oldClaim = JSON.parse(readFileSync(statePath, 'utf8')).sessions[SESSION];
  const set = (session: string, claim: object) => {
    writeFileSync(w.file, definition.replace('entity: floor', `entity: floor\nsession: ${session}`)
      .replace(/    cwd: [^\n]+\n/, '    cwd: .\n'));
    upsertTeam(w.home, id, { session, entity: 'floor', lobbies: { [session]: w.lobby } });
    writeFileSync(statePath, JSON.stringify({ format: 1, sessions: { [session]: claim } }));
  };
  set(old, oldClaim);
  const oldPair = publishChannelPair(planChannelPair({ ...w.input(), cwd: w.root, session: old }, false), () => {});
  if (!oldPair.ok) throw new Error(oldPair.reason);
  oldPair.lease.release();
  set(current, { ...oldClaim, renamed_from: old });
  const result = prepareChannelConfig({ ...w.input(), cwd: w.root, session: current });
  if (!result.ok) throw new Error(result.reason);
  result.lease.release();
  const server = JSON.parse(readFileSync(join(w.root, '.mcp.json'), 'utf8')).mcpServers['team-inbox'];
  expect(server.args.slice(-2)).toEqual(['--session', current]);
  expect(JSON.parse(server.env.TEAMCLI_CHANNEL_SCOPE)).toMatchObject({ team: id, seat: 'alpha', session: current });
});

type World = ReturnType<typeof world>;

function prepare(w: World, seat = 'alpha', epoch = FIRST) {
  const read = prepareChannelConfig(w.input(seat, epoch));
  expect(read.ok).toBe(true);
  if (!read.ok) throw new Error(read.reason);
  return read.lease;
}
function entry(w: World, seat = 'alpha') {
  return JSON.parse(readFileSync(w.config(seat), 'utf8')).mcpServers['team-inbox'];
}
/** The refuse path writes no pair. These are the planted bytes, read back whole. */
function plantedBytes(w: World, approval: string, config: string) {
  expect(readFileSync(w.approval(), 'utf8')).toBe(approval);
  expect(readFileSync(w.config(), 'utf8')).toBe(config);
}
function plan(w: World, epoch = FIRST, seats = ['alpha']): Step[] {
  const planned: UpSeat[] = seats.map((name) => ({ name, cli: 'claude-code',
    launch: `claude ${FLAG}`, cwd: w.lobby, lobby: true, label: name, displayAgent: 'Synthetic',
    repairLine: 'restart this synthetic seat', rules: 'Synthetic rules.', stopped: false }));
  return upPlan({ root: w.root, session: SESSION, sessionRunning: true, seats: planned,
    team: w.team, home: w.home, briefEpochs: Object.fromEntries(seats.map((seat) => [seat, epoch])),
    cliHooks: w.cliHooks, stateDir: join(w.root, '.agents'),
    startWatch: false, watchLabel: 'Synthetic watch' });
}
function host(w: World, onRun: () => boolean = () => true, pair = true) {
  const calls: string[] = [];
  const patches: Parameters<Host['record']>[] = [];
  const out: string[] = [];
  const logs: string[] = [];
  let ran = '';
  const requirePair = () => {
    expect(entry(w).args.at(-1)).toBe(FIRST);
    expect(JSON.parse(readFileSync(w.approval(), 'utf8')).enabledMcpjsonServers).toContain('team-inbox');
  };
  const fake: Host = {
    home: w.home,
    startServer: () => true, sessionUp: () => true,
    createWorkspace: (_session, cwd) => {
      calls.push('create');
      expect(cwd).toBe(join(w.lobby, 'alpha'));
      if (pair) requirePair();
      return { pane: 'pane-alpha', workspace: 'workspace-alpha' };
    },
    paneRun: (_session, _pane, command) => {
      calls.push('spawn');
      ran = command;
      if (pair) requirePair();
      return onRun();
    },
    registerInbox: () => { calls.push('register'); return null; },
    typeLine: () => false, renameAgent: () => true, closeWorkspace: () => true, stopSession: () => true,
    kill: () => true, agentPanes: () => [], classify: () => 'idle', sleep: async () => {}, now: () => 0,
    allow: () => null, record: (...args) => { patches.push(args); }, running: () => {}, drop: () => {},
    say: (line) => { out.push(line); }, log: (_who, what) => { logs.push(what); },
  };
  return { fake, calls, patches, out, logs, command: () => ran };
}
/** Unsafe channel configuration stops before a workspace is created. */
function expectChannelRefusal(h: ReturnType<typeof host>, report: { dropped: readonly string[] }) {
  expect(report.dropped).toEqual(['alpha']);
  expect(h.calls).toEqual([]);
  expect(h.command()).toBe('');
  expect(h.out.filter((line) => line.includes('its channel could not be prepared'))).toHaveLength(1);
  expect(h.out.join('')).not.toContain('Launching without');
}

test.each(['fresh folder', 'selected frame unclassified', 'delayed redraw', 'first key ignored', 'keys ignored', 'pre-existing folder', 'foreign path', 'replaced process', 'planted file'] as const)(
  'the launch answers only the exact trust question for its %s', async (scenario) => {
    const w = world();
    const cwd = join(w.lobby, 'alpha');
    if (scenario === 'pre-existing folder') mkdirSync(cwd, { mode: 0o700 });
    const h = host(w);
    if (scenario === 'planted file') {
      const create = h.fake.createWorkspace;
      h.fake.createWorkspace = (...args) => {
        const workspace = create(...args);
        writeFileSync(join(cwd, 'CLAUDE.md'), 'planted startup instructions');
        return workspace;
      };
    }
    const pane = 'pane-alpha';
    const trust = readFileSync(new URL('./fixtures/claude-code/2.1.302/trust.txt', import.meta.url), 'utf8');
    const said = scenario === 'foreign path' ? w.root : cwd;
    let selectionAt = Number.POSITIVE_INFINITY;
    const selected = () => now >= selectionAt;
    let answered = false;
    let now = 0;
    const keys: string[] = [];
    Object.assign(h.fake, {
      trustFreshLobby: true,
      paneText: () => !h.command() ? 'fixture % ' : answered ? 'idle' : trust.replace('<workspace>', said)
        .replace('❯ No, exit', selected() ? '  No, exit' : '❯ No, exit')
        .replace('  Yes, I trust this folder', selected() ? '❯ Yes, I trust this folder' : '  Yes, I trust this folder'),
      classify: () => answered ? 'idle' : scenario === 'selected frame unclassified' && selected() ? 'unknown' : 'trust',
      paneCwd: () => cwd,
      foreground: () => h.command() ? ['claude'] : ['zsh'],
      agentList: () => [],
      workspacePanes: () => [pane],
      processInfo: () => ({ shell: 50001, foreground: h.command() ? [selected() && scenario === 'replaced process' ? 50003 : 50002] : [50001] }),
      processStartOf: (pid: number) => pid,
      sendKey: (_session: string, actual: string, key: string) => {
        expect(actual).toBe(pane);
        keys.push(key);
        if (scenario !== 'keys ignored' && (scenario !== 'first key ignored' || keys.length > 1)) {
          selectionAt = now + (scenario === 'delayed redraw' ? 2_500 : 0);
        }
        return true;
      },
      pressEnter: (_session: string, actual: string) => {
        expect(actual).toBe(pane);
        keys.push('enter');
        answered = true;
        return true;
      },
      now: () => now,
      sleep: async (ms: number) => { now += ms; },
    });
    const steps = plan(w).filter((step) => ['create', 'launch', 'idle'].includes(step.do?.do ?? ''));
    await executePlan(steps, SESSION, h.fake);
    const expected = scenario === 'first key ignored' ? ['down', 'down', 'enter']
      : scenario === 'keys ignored' ? ['down', 'down']
      : scenario === 'fresh folder' || scenario === 'selected frame unclassified' || scenario === 'delayed redraw' ? ['down', 'enter']
      : scenario === 'replaced process' ? ['down'] : [];
    expect(keys).toEqual(expected);
  },
);

test.each([true, false])('failed fresh launch records folder retirement only when close succeeds (%s)', async (closed) => {
  const w = world();
  const h = host(w);
  const cwd = join(w.lobby, 'alpha');
  let now = 0;
  Object.assign(h.fake, {
    classify: () => 'trust',
    paneText: () => h.command() ? 'trust this folder' : 'fixture % ',
    paneCwd: () => cwd,
    foreground: () => h.command() ? ['claude'] : ['zsh'],
    agentList: () => [],
    workspacePanes: () => ['pane-alpha'],
    processInfo: () => ({ shell: 50001, foreground: h.command() ? [50002] : [50001] }),
    processStartOf: (pid: number) => pid,
    closeWorkspace: () => closed,
    sessionStarted: (name: string, started: { pane: string; workspace?: string }) => {
      const seat = w.team.seats.find((row) => row.name === name)!;
      expect(beginSession({ home: w.home, root: w.root, team: w.team, session: SESSION, seat, pane: started.pane })).toHaveProperty('id');
    },
    drop: () => {
      updateState(join(w.root, '.agents'), (state) => { delete state.sessions[SESSION]!.seats.alpha; });
      return true;
    },
    now: () => now,
    sleep: async (ms: number) => { now += ms; },
  });
  const steps = plan(w).filter((step) => ['create', 'launch', 'idle'].includes(step.do?.do ?? ''));
  const result = await executePlan(steps, SESSION, h.fake);
  expect(result.dropped).toContain('alpha');
  const stored = JSON.parse(readFileSync(join(w.root, '.agents/team.state.json'), 'utf8'));
  expect(Boolean(stored.sessions[SESSION].closed_lobby_folders?.alpha)).toBe(closed);
  if (closed) {
    expect(retireClosedChannelFolder({ ...w, dir: join(w.root, '.agents'), session: SESSION, seat: 'alpha' }, () => true))
      .toContain('retired its untouched lobby folder');
  }
});

function retirementWorld(prove = true) {
  const w = world();
  const dir = join(w.root, '.agents');
  const prepared = prepareChannelConfig(w.input('beta'));
  if (!prepared.ok) throw new Error(prepared.reason);
  prepared.lease.release();
  updateState(dir, (state) => {
    const current = state.sessions[SESSION]!;
    delete current.seats.beta;
    current.seats.alpha = { stage: 'ready', pane: 'pane-alpha', cli: 'claude-code' };
  });
  if (prove) prepared.freshFolder?.rememberClosed({ shell: 2147483646, cli: [2147483647] }, 'pane-beta');
  return { ...w, dir, seat: 'beta', session: SESSION, cwd: join(w.lobby, 'beta') };
}

test.each(['missing proof', 'planted file', 'replaced document', 'unreadable processes', 'prior binding', 'later session start'] as const)(
  'retirement preserves a lobby folder with %s', (scenario) => {
    const w = retirementWorld(scenario !== 'missing proof');
    if (scenario === 'planted file') writeFileSync(join(w.cwd, 'CLAUDE.md'), 'keep');
    if (scenario === 'replaced document') {
      const current = w.config('beta');
      renameSync(current, join(w.base, 'original'));
      writeFileSync(current, readFileSync(join(w.base, 'original')), { mode: 0o600 });
    }
    if (scenario === 'prior binding') updateState(w.dir, (state) => {
      state.sessions[SESSION]!.seats.beta = { stage: 'ready', pane: 'pane-beta' };
    });
    if (scenario === 'later session start') {
      const seat = w.team.seats.find((row) => row.name === w.seat)!;
      expect(beginSession({ ...w, seat, pane: 'pane-beta' })).toHaveProperty('id');
    }
    expect(retireClosedChannelFolder(w, () => scenario !== 'unreadable processes')).toContain('folder was kept');
    expect(existsSync(w.config('beta'))).toBe(true);
    expect(readdirSync(w.lobby)).toEqual(['beta']);
  },
);

test('a proven untouched lobby folder is archived whole and the next launch creates a fresh one', () => {
  const w = retirementWorld();
  const config = readFileSync(w.config('beta'));
  const approval = readFileSync(w.approval('beta'));
  const note = retireClosedChannelFolder(w, () => true);
  expect(note).toContain('retired its untouched lobby folder');
  const archive = readdirSync(w.lobby)[0]!;
  expect(readFileSync(join(w.lobby, archive, 'beta', '.mcp.json'))).toEqual(config);
  expect(readFileSync(join(w.lobby, archive, 'beta', '.claude/settings.local.json'))).toEqual(approval);
  expect(existsSync(w.cwd)).toBe(false);
  const readded = prepareChannelConfig(w.input('beta'));
  if (!readded.ok) throw new Error(readded.reason);
  readded.lease.release();
  expect(readded.freshFolder?.intact()).toBe(true);
});

test.each(['unused', 'occupied', 'edited', 'submitted'] as const)('retry checks an interrupted lobby folder (%s)', (scenario) => {
  const w = world();
  const dir = join(w.root, '.agents');
  const cwd = join(w.lobby, 'beta');
  updateState(dir, (state) => { state.sessions[SESSION]!.seats.beta = { stage: 'launched' }; });
  const prepared = prepareChannelConfig(w.input('beta'), { retry: false });
  if (!prepared.ok) throw new Error(prepared.reason);
  prepared.lease.release();
  expect(prepared.freshFolder?.intact()).toBe(true);
  const original = statSync(cwd).ino;
  const bytes = readFileSync(w.config('beta'));
  if (scenario === 'edited') writeFileSync(join(cwd, 'CLAUDE.md'), 'keep this file');
  if (scenario === 'submitted') prepared.freshFolder?.submitting();
  updateState(dir, (state) => { state.sessions[SESSION]!.briefs!.beta!.epoch = NEXT; });

  const retried = prepareChannelConfig(w.input('beta', NEXT), { retry: true, unused: () => scenario !== 'occupied' });
  if (!retried.ok) throw new Error(retried.reason);
  retried.lease.release();
  if (scenario === 'unused') {
    expect(retried.freshFolder?.intact()).toBe(true);
    expect(statSync(cwd).ino).not.toBe(original);
    const archive = readdirSync(w.lobby).find((name) => name.startsWith('.retired-channel-'))!;
    expect(readFileSync(join(w.lobby, archive, 'beta', '.mcp.json'))).toEqual(bytes);
    expect(entry(w, 'beta').args.at(-1)).toBe(NEXT);
  } else {
    expect(retried.freshFolder).toBeUndefined();
    expect(statSync(cwd).ino).toBe(original);
    expect(readdirSync(w.lobby)).toEqual(['beta']);
  }
});

test.skipIf(process.platform !== 'linux').each([false, true])(
  'placed lead remove retires only an unused folder (occupied %s)', async (occupied) => {
    const w = retirementWorld();
    const child = occupied ? Bun.spawn(['/bin/sleep', '15'], { cwd: w.cwd }) : null;
    try {
      const io = testIo(w.root, { kind: 'seat', name: 'alpha', pane: 'pane-alpha', session: SESSION });
      io.env.TEAMCLI_DEV_MODE = '1';
      const code = await runRemove(['beta'], io, {
        home: w.home, now: () => new Date(), sessionRunning: () => true, agents: () => [],
        alive: () => false, screen: () => ({ kind: 'idle' }), screenText: () => undefined,
        status: () => null, foreground: () => null,
      });
      expect({ code, stderr: code === 0 ? '' : io.err }).toEqual({ code: 0, stderr: '' });
      expect(io.out).toContain(occupied ? 'its lobby folder was kept' : 'retired its untouched lobby folder');
      expect(existsSync(w.cwd)).toBe(occupied);
      expect(readFileSync(w.file, 'utf8')).not.toContain('name: beta');
    } finally { if (child) { child.kill(); await child.exited; } }
  },
);

describe('launch-scoped channel config', () => {
  test('each seat owns an isolated project config with the current runner and explicit epoch', () => {
    const w = world();
    prepare(w).release();
    prepare(w, 'beta').release();
    for (const seat of ['alpha', 'beta']) {
      const actual = entry(w, seat);
      expect(actual.command).toBe(selfRunner().command);
      expect(actual.args).toEqual([selfRunner().entry, 'mcp', 'serve', '--seat', seat, '--session', SESSION, '--epoch', FIRST]);
      expect(actual.args).not.toContain('--file');
      expect(statSync(w.config(seat)).mode & 0o777).toBe(0o600);
    }
    expect(existsSync(join(w.lobby, '.mcp.json'))).toBe(false);
    expect(existsSync(join(w.home, '.claude.json'))).toBe(false);
  });

  test('relaunch replaces only the owned entry with its fresh epoch; private lobby refuses extra servers while project checkout preserves them', () => {
    const w = world();
    // Private lobby seat folder refuses extra servers or top-level keys unchanged.
    mkdirSync(join(w.lobby, 'alpha'), { mode: 0o700 });
    const planted = JSON.stringify({ unrelated: { keep: true }, mcpServers: { other: { command: 'synthetic' } } });
    writeFileSync(w.config(), planted);
    expect(prepareChannelConfig(w.input()).ok).toBe(false);
    expect(readFileSync(w.config(), 'utf8')).toBe(planted);
    rmSync(w.config());
    // Clean private lobby folder replaces the owned entry with its fresh epoch.
    prepare(w).release();
    w.claim(NEXT);
    prepare(w, 'alpha', NEXT).release();
    const config = JSON.parse(readFileSync(w.config(), 'utf8'));
    expect(Object.keys(config)).toEqual(['mcpServers']);
    expect(Object.keys(config.mcpServers)).toEqual(['team-inbox']);
    expect(config.mcpServers['team-inbox'].args.at(-1)).toBe(NEXT);
    const saved = readFileSync(w.config(), 'utf8');
    expect(prepareChannelConfig(w.input()).ok).toBe(false);
    expect(readFileSync(w.config(), 'utf8')).toBe(saved);
    // Project checkout (privateFolder = false) preserves unrelated keys and servers.
    const rootMcp = join(w.root, '.mcp.json');
    writeFileSync(rootMcp, planted);
    const pub = publishChannelPair(planChannelPair({ ...w.input(), cwd: w.root }, false), () => {});
    expect(pub.ok).toBe(true);
    if (pub.ok) pub.lease.release();
    const rootConfig = JSON.parse(readFileSync(rootMcp, 'utf8'));
    expect(rootConfig.unrelated).toEqual({ keep: true });
    expect(rootConfig.mcpServers.other).toEqual({ command: 'synthetic' });
    expect(rootConfig.mcpServers['team-inbox']).toBeDefined();
  });

  test('no claim, omitted epoch and stale epoch fail before folder/config creation', () => {
    const w = world();
    w.claim(null);
    expect(prepareChannelConfig(w.input()).ok).toBe(false);
    expect(existsSync(join(w.lobby, 'alpha'))).toBe(false);
    w.claim(NEXT);
    expect(prepareChannelConfig({ ...w.input(), epoch: undefined }).ok).toBe(false);
    expect(prepareChannelConfig(w.input()).ok).toBe(false);
    expect(existsSync(join(w.lobby, 'alpha'))).toBe(false);
  });

  test('claim replacement revokes an existing config lease before spawn', () => {
    const w = world();
    const lease = prepare(w);
    w.claim(NEXT);
    expect(() => lease.check()).toThrow('epoch');
    lease.release();
    expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(false);
  });

  test('an in-place config edit revokes the pre-spawn lease without deleting the edit', () => {
    const w = world();
    const lease = prepare(w);
    writeFileSync(w.config(), '{"unrelated":"edit"}');
    expect(() => lease.check()).toThrow('config changed');
    lease.release();
    expect(JSON.parse(readFileSync(w.config(), 'utf8')).unrelated).toBe('edit');
  });

  test('competing config writer refuses without changing the held config or lock', () => {
    const w = world();
    const first = prepare(w);
    const saved = readFileSync(w.config(), 'utf8');
    const approval = readFileSync(w.approval(), 'utf8');
    expect(prepareChannelConfig(w.input()).ok).toBe(false);
    expect(readFileSync(w.config(), 'utf8')).toBe(saved);
    expect(readFileSync(w.approval(), 'utf8')).toBe(approval);
    expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(true);
    first.release();
    prepare(w).release();
  });

  test('release never removes a replacement lock', () => {
    const w = world();
    const lease = prepare(w);
    const lock = join(w.lobby, 'alpha/.team-channel.lock');
    renameSync(lock, `${lock}-old`);
    mkdirSync(lock, { mode: 0o700 });
    lease.release();
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(`${lock}-old`)).toBe(true);
  });

  test('another process cannot publish while the first config lease is held', () => {
    const w = world();
    const lease = prepare(w);
    const saved = readFileSync(w.config(), 'utf8');
    const approval = readFileSync(w.approval(), 'utf8');
    const script = `import { prepareChannelConfig } from ${JSON.stringify(join(import.meta.dir, '../src/mcp/launch-config.ts'))};
      const read = prepareChannelConfig(${JSON.stringify(w.input())});
      if (read.ok) read.lease.release();
      process.exit(read.ok ? 0 : 3);`;
    const other = spawnSync(process.execPath, ['--eval', script], { encoding: 'utf8' });
    expect(other.status).toBe(3);
    expect(readFileSync(w.config(), 'utf8')).toBe(saved);
    expect(readFileSync(w.approval(), 'utf8')).toBe(approval);
    lease.check();
    lease.release();
  });

  test('a leftover channel lock is left for a hand cleanup', () => {
    const w = world();
    const lock = join(w.lobby, 'alpha/.team-channel.lock');
    mkdirSync(join(w.lobby, 'alpha'), { mode: 0o700 });
    mkdirSync(lock, { mode: 0o700 });
    const read = prepareChannelConfig(w.input());
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.reason).toBe('a leftover channel lock is in the seat folder; remove .team-channel.lock by hand and launch again');
    expect(existsSync(lock)).toBe(true);
  });

  test('a dead config writer leaves a closed claim that a later launch never reclaims', () => {
    const w = world();
    const script = `import { prepareChannelConfig } from ${JSON.stringify(join(import.meta.dir, '../src/mcp/launch-config.ts'))};
      const read = prepareChannelConfig(${JSON.stringify(w.input())});
      process.exit(read.ok ? 0 : 3);`;
    const dead = spawnSync(process.execPath, ['--eval', script], { encoding: 'utf8' });
    expect(dead.status).toBe(0);
    const saved = readFileSync(w.config(), 'utf8');
    expect(prepareChannelConfig(w.input()).ok).toBe(false);
    expect(readFileSync(w.config(), 'utf8')).toBe(saved);
    expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(true);
  });

  for (const shape of ['foreign-server', 'edited-owned-server', 'array', 'invalid-json', 'invalid-servers', 'hardlink', 'config-link', 'folder-link']) {
    test(`a ${shape} conflict is left untouched`, () => {
      const w = world();
      const folder = join(w.lobby, 'alpha');
      const elsewhere = join(w.base, 'unrelated');
      mkdirSync(elsewhere, { mode: 0o700 });
      const marker = join(elsewhere, 'keep.json');
      writeFileSync(marker, 'unrelated data');
      if (shape === 'folder-link') symlinkSync(elsewhere, folder);
      else {
        mkdirSync(folder, { mode: 0o700 });
        if (shape === 'config-link') symlinkSync(marker, w.config());
        else if (shape === 'hardlink') linkSync(marker, w.config());
        else if (shape === 'edited-owned-server') {
          prepare(w).release();
          const config = JSON.parse(readFileSync(w.config(), 'utf8'));
          config.mcpServers['team-inbox'].extra = 'keep';
          writeFileSync(w.config(), JSON.stringify(config));
        } else writeFileSync(w.config(), shape === 'array' ? '[]' : shape === 'invalid-json' ? '{'
          : shape === 'invalid-servers' ? '{"mcpServers":null}'
          : '{"mcpServers":{"team-inbox":{"command":"unrelated"}}}');
      }
      const before = existsSync(w.config()) ? readFileSync(w.config(), 'utf8') : undefined;
      expect(prepareChannelConfig(w.input()).ok).toBe(false);
      if (before !== undefined) expect(readFileSync(w.config(), 'utf8')).toBe(before);
      expect(readFileSync(marker, 'utf8')).toBe('unrelated data');
    });
  }

  test('wrong registry root, untrusted lobby and another start folder are refused', () => {
    const w = world();
    expect(prepareChannelConfig({ ...w.input(), root: w.base }).ok).toBe(false);
    expect(prepareChannelConfig({ ...w.input(), cwd: w.base }).ok).toBe(false);
    writeFileSync(w.file, readFileSync(w.file, 'utf8').replace(`  - ${w.lobby}\n`, ''));
    expect(prepareChannelConfig(w.input()).ok).toBe(false);
    expect(existsSync(join(w.lobby, 'alpha'))).toBe(false);
  });

  test('channel seat placement includes leads; ordinary seats and trust stores stay unchanged', () => {
    const w = world();
    for (const name of ['alpha', 'beta']) {
      const seat = w.team.seats.find((one) => one.name === name)!;
      const start = seatStart(w.team, seat, w.root, w.home);
      expect(start).toEqual({ cwd: join(w.lobby, name), lobby: true });
      expect(lobbyPretrustLine({ ...seat, cwd: join(w.lobby, name), lobby: true }, w.home, { write: true, now: new Date() })).toBeNull();
    }
    const ordinary = w.team.seats.find((one) => one.name === 'plain')!;
    expect(seatStart(w.team, ordinary, w.root, w.home)).toEqual({ cwd: join(w.lobby, 'plain'), lobby: true });
    expect(existsSync(join(w.home, '.claude.json'))).toBe(false);
  });

  test('an old config started after a new claim is refused by the existing explicit-epoch guard', async () => {
    const w = world();
    prepare(w).release();
    const oldEpoch = entry(w).args.at(-1) as string;
    // A relaunch's claim, written after this old server's process started: never adopted.
    w.claim(NEXT, '2099-01-01T00:00:00Z');
    const io = testIo(join(w.lobby, 'alpha'), { kind: 'seat', name: 'alpha', pane: 'pane-alpha', session: SESSION });
    const code = await runMcpServe({ seat: 'alpha', session: SESSION, epoch: oldEpoch }, io,
      { lines: (async function* () {})(), write: () => {} }, { home: w.home });
    expect(code).toBe(2);
    expect(io.err).toContain('not the seat\'s current launch epoch');
    expect(existsSync(join(w.root, '.agents/send-drops', SESSION, 'alpha/listener.json'))).toBe(false);
  });

});

describe('named project channel approval', () => {
  function settings(w: World, text: string) {
    mkdirSync(join(w.lobby, 'alpha'), { mode: 0o700 });
    mkdirSync(join(w.lobby, 'alpha/.claude'), { mode: 0o755 });
    writeFileSync(w.approval(), text);
  }

  test('fresh isolated folders approve only the named server without private settings metadata', () => {
    const w = world();
    for (const seat of ['alpha', 'beta']) {
      prepare(w, seat).release();
      expect(JSON.parse(readFileSync(w.approval(seat), 'utf8'))).toEqual({ enabledMcpjsonServers: ['team-inbox'] });
      expect(statSync(w.approval(seat)).mode & 0o777).toBe(0o600);
    }
    expect(existsSync(join(w.lobby, '.claude'))).toBe(false);
    expect(existsSync(join(w.lobby, 'plain'))).toBe(false);
    expect(existsSync(join(w.home, '.claude'))).toBe(false);
  });

  for (const broad of [undefined, false, true]) {
    test(`preserves existing project settings and names without changing an existing ${String(broad)} approval switch, and refuses them in a private lobby folder`, () => {
      const w = world();
      const original = { enabledMcpjsonServers: ['other', 'another'], disabledMcpjsonServers: ['rejected'],
        disabledMcpServers: ['unavailable'], nested: { keep: ['value'] }, enableAllProjectMcpServers: broad };
      const raw = JSON.stringify(original);
      // Private lobby folder refuses extra approvals/settings unchanged.
      settings(w, raw);
      expect(prepareChannelConfig(w.input()).ok).toBe(false);
      expect(readFileSync(w.approval(), 'utf8')).toBe(raw);
      // Project checkout (privateFolder = false) preserves existing settings and names.
      const rootClaude = join(w.root, '.claude');
      mkdirSync(rootClaude, { recursive: true, mode: 0o755 });
      const rootApproval = join(rootClaude, 'settings.local.json');
      writeFileSync(rootApproval, raw);
      const mode = statSync(rootClaude).mode;
      const pub1 = publishChannelPair(planChannelPair({ ...w.input(), cwd: w.root }, false), () => {});
      expect(pub1.ok).toBe(true);
      if (pub1.ok) pub1.lease.release();
      expect(JSON.parse(readFileSync(rootApproval, 'utf8'))).toEqual({ ...JSON.parse(JSON.stringify(original)),
        enabledMcpjsonServers: ['other', 'another', 'team-inbox'] });
      expect(statSync(rootClaude).mode).toBe(mode);
      const saved = readFileSync(rootApproval, 'utf8');
      const inode = statSync(rootApproval).ino;
      const pub2 = publishChannelPair(planChannelPair({ ...w.input(), cwd: w.root }, false), () => {});
      expect(pub2.ok).toBe(true);
      if (pub2.ok) pub2.lease.release();
      expect(readFileSync(rootApproval, 'utf8')).toBe(saved);
      expect(statSync(rootApproval).ino).toBe(inode);
    });
  }

  test('already-approved project settings retain their exact bytes and existing duplicate names, while private lobby refuses extra names', () => {
    const w = world();
    const saved = '{ "enabledMcpjsonServers": ["team-inbox", "other", "team-inbox"], "keep": true }\n';
    settings(w, saved);
    expect(prepareChannelConfig(w.input()).ok).toBe(false);
    expect(readFileSync(w.approval(), 'utf8')).toBe(saved);
    const rootClaude = join(w.root, '.claude');
    mkdirSync(rootClaude, { recursive: true, mode: 0o755 });
    const rootApproval = join(rootClaude, 'settings.local.json');
    writeFileSync(rootApproval, saved);
    const pub = publishChannelPair(planChannelPair({ ...w.input(), cwd: w.root }, false), () => {});
    expect(pub.ok).toBe(true);
    if (pub.ok) pub.lease.release();
    expect(readFileSync(rootApproval, 'utf8')).toBe(saved);
  });

  for (const text of ['{', '[]', 'null', '{"enabledMcpjsonServers":true}', '{"enabledMcpjsonServers":[3]}',
    '{"disabledMcpjsonServers":null}', '{"disabledMcpServers":{}}', '{"enableAllProjectMcpServers":"yes"}',
    '{"enabledMcpjsonServers":["team-inbox"],"disabledMcpjsonServers":["team-inbox"]}',
    '{"disabledMcpServers":["team-inbox"]}']) {
    test(`refuses invalid or denied local settings unchanged: ${text}`, async () => {
      const w = world();
      settings(w, text);
      writeFileSync(w.config(), '{"keep":"unchanged"}');
      const planted = '{"keep":"unchanged"}';
      const h = host(w, () => true, false);
      const report = await executePlan(plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch'), SESSION, h.fake);
      expectChannelRefusal(h, report);
      plantedBytes(w, text, planted);
      expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(false);
    });
  }

  for (const shape of ['folder-link', 'dangling-folder-link', 'folder-file', 'settings-link', 'settings-hardlink']) {
    test(`refuses unsafe approval path ${shape} without changing unrelated data`, () => {
      const w = world();
      mkdirSync(join(w.lobby, 'alpha'), { mode: 0o700 });
      const elsewhere = join(w.base, 'unrelated');
      mkdirSync(elsewhere, { mode: 0o700 });
      const marker = join(elsewhere, 'settings.local.json');
      writeFileSync(marker, '{"keep":true}');
      const folder = join(w.lobby, 'alpha/.claude');
      if (shape === 'folder-link') symlinkSync(elsewhere, folder);
      else if (shape === 'dangling-folder-link') symlinkSync(join(w.base, 'absent'), folder);
      else if (shape === 'folder-file') writeFileSync(folder, 'keep');
      else {
        mkdirSync(folder, { mode: 0o700 });
        if (shape === 'settings-link') symlinkSync(marker, w.approval());
        else linkSync(marker, w.approval());
      }
      expect(prepareChannelConfig(w.input()).ok).toBe(false);
      expect(existsSync(w.config())).toBe(false);
      expect(readFileSync(marker, 'utf8')).toBe('{"keep":true}');
    });
  }

  for (const unsafe of ['foreign-folder', 'foreign-file', 'writable-folder', 'special-folder']) {
    test(`synthetic metadata refuses ${unsafe} before publishing either file`, () => {
      const w = world();
      settings(w, '{"keep":true}');
      const target = unsafe === 'foreign-file' ? w.approval() : join(w.lobby, 'alpha/.claude');
      const original = fs.lstatSync;
      const metadata = spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
        if (args[0] !== target) return Reflect.apply(original, fs, args);
        const actual = original(target);
        return Object.assign(Object.create(actual), unsafe.startsWith('foreign-')
          ? { uid: (process.getuid?.() ?? 0) + 1 }
          : { mode: actual.mode | (unsafe === 'writable-folder' ? 0o022 : 0o2000) });
      }) as never);
      try {
        expect(prepareChannelConfig(w.input()).ok).toBe(false);
        expect(existsSync(w.config())).toBe(false);
        expect(readFileSync(w.approval(), 'utf8')).toBe('{"keep":true}');
      } finally { metadata.mockRestore(); }
    });
  }

  for (const change of ['edit', 'replace', 'parent']) {
    test(`a settings ${change} revokes the two-file lease without deleting the changed data`, () => {
      const w = world();
      const lease = prepare(w);
      const mcp = readFileSync(w.config(), 'utf8');
      if (change === 'replace') renameSync(w.approval(), `${w.approval()}.old`);
      if (change === 'parent') {
        renameSync(join(w.lobby, 'alpha/.claude'), join(w.lobby, 'alpha/.claude-old'));
        mkdirSync(join(w.lobby, 'alpha/.claude'), { mode: 0o700 });
      }
      writeFileSync(w.approval(), '{"keep":"changed"}');
      expect(() => lease.check()).toThrow();
      lease.release();
      expect(readFileSync(w.approval(), 'utf8')).toBe('{"keep":"changed"}');
      expect(readFileSync(w.config(), 'utf8')).toBe(mcp);
      expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(false);
    });
  }

  test('a failed second publication never creates a workspace and leaves only bounded files', async () => {
    const w = world();
    const h = host(w, () => true, false);
    const rename = fs.renameSync;
    let rejected = 0;
    const fail = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('/.claude/settings.local.json')) { rejected += 1; throw new Error('synthetic second-write failure'); }
      return rename(from, to);
    });
    try {
      const report = await executePlan(plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch'), SESSION, h.fake);
      expect(rejected).toBe(1);
      expect(report.dropped).toContain('alpha');
      expect(h.calls).toEqual([]);
      expect(existsSync(join(w.lobby, 'alpha'))).toBe(false);
    } finally { fail.mockRestore(); }
    prepare(w).release();
  });
});

describe('read-only listener startup epoch', () => {
  test('listener records the explicit startup epoch and never follows a newer claim', async () => {
    const w = world();
    const drop = join(w.root, '.agents/send-drops', SESSION, 'alpha');
    let startup: string | undefined;
    let after: string | undefined;
    const io = testIo(join(w.lobby, 'alpha'), { kind: 'seat', name: 'alpha', pane: 'pane-alpha', session: SESSION });
    const code = await runMcpServe({ seat: 'alpha', session: SESSION, epoch: FIRST }, io, {
      lines: (async function* () {
        startup = readListener(drop)?.epoch;
        w.claim(NEXT);
        after = readListener(drop)?.epoch;
      })(), write: () => {},
    }, { home: w.home });
    expect(code).toBe(0);
    expect(startup).toBe(FIRST);
    expect(after).toBe(FIRST);
  });

  test('an unbound compatible server omits metadata when no claim exists', async () => {
    const w = world();
    w.claim(null);
    const drop = join(w.root, '.agents/send-drops', SESSION, 'alpha');
    let observed = false;
    const io = testIo(w.root, { kind: 'seat', name: 'alpha', pane: 'pane-alpha', session: SESSION });
    expect(await runMcpServe({ seat: 'alpha', session: SESSION }, io, {
      lines: (async function* () {
        const marker = readListener(drop);
        expect(marker).not.toBeNull();
        expect(marker?.epoch).toBeUndefined();
        observed = true;
      })(), write: () => {},
    }, { home: w.home })).toBe(0);
    expect(observed).toBe(true);
  });

  test('legacy listeners remain readable and malformed optional metadata confers no epoch', () => {
    const w = world();
    const drop = join(w.base, 'synthetic-inbox');
    mkdirSync(drop, { mode: 0o700 });
    const marker = { v: 1 as const, seat: 'alpha', session: SESSION, root: w.root,
      cli: 'claude-code', pid: process.pid, ts: '2026-01-01T00:00:00Z' };
    expect(writeListener(drop, marker)).toBe(true);
    expect(readListener(drop)).toEqual(marker);
    expect(writeListener(drop, { ...marker, epoch: FIRST })).toBe(true);
    expect(readListener(drop)?.epoch).toBe(FIRST);
    expect(writeListener(drop, { ...marker, epoch: 'synthetic-invalid' })).toBe(true);
    expect(readListener(drop)).toEqual(marker);
  });
});

describe('claim, config, create and spawn ordering', () => {
  test('plan carries the exact epoch and config exists before create, registration and spawn', async () => {
    const w = world();
    const steps = plan(w);
    const launch = steps.find((step) => step.do?.do === 'launch')!.do;
    if (launch?.do !== 'launch') throw new Error('synthetic launch absent');
    expect(launch.channel?.epoch).toBe(FIRST);
    expect(launch.cwd).toBe(join(w.lobby, 'alpha'));
    const h = host(w);
    const report = await executePlan(steps.filter((step) => step.do?.do === 'create' || step.do?.do === 'launch'), SESSION, h.fake);
    expect(report.dropped).toEqual([]);
    expect(h.calls).toEqual(['create', 'register', 'spawn']);
    expect(h.patches.some(([, patch]) => patch.start_cwd === join(w.lobby, 'alpha'))).toBe(true);
    expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(false);
    expect(readState(join(w.root, '.agents')).sessions[SESSION]?.prepared_lobby_folders?.alpha).toBeUndefined();
  });

  test('claim changes between create and spawn refuse without rebinding', async () => {
    const w = world();
    const h = host(w);
    const create = h.fake.createWorkspace;
    h.fake.createWorkspace = (...args) => { const made = create(...args); w.claim(NEXT); return made; };
    let ran = '';
    const spawn = h.fake.paneRun;
    h.fake.paneRun = (session, pane, command) => {
      ran = command;
      return spawn(session, pane, command);
    };
    const steps = plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch');
    const report = await executePlan(steps, SESSION, h.fake);
    expect(report.dropped).toEqual(['alpha']);
    expect(h.calls).toEqual(['create']);
    expect(entry(w).args.at(-1)).toBe(FIRST);
    expect(ran).toBe('');
    expect(h.out.filter((line) => line.includes('its channel could not be prepared'))).toHaveLength(1);
  });

  test('failed spawn releases only its claim and preserves unrelated files', async () => {
    const w = world();
    mkdirSync(join(w.lobby, 'alpha'), { mode: 0o700 });
    const keep = join(w.lobby, 'alpha/keep.txt');
    writeFileSync(keep, 'keep');
    const h = host(w, () => false);
    const report = await executePlan(plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch'), SESSION, h.fake);
    expect(report.dropped).toEqual(['alpha']);
    expect(readFileSync(keep, 'utf8')).toBe('keep');
    expect(Object.keys(JSON.parse(readFileSync(w.config(), 'utf8')).mcpServers)).toEqual(['team-inbox']);
    expect(JSON.parse(readFileSync(w.approval(), 'utf8'))).toEqual({ enabledMcpjsonServers: ['team-inbox'] });
    expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(false);
  });

  for (const path of ['config', 'approval'] as const) {
    test(`a ${path} edit during registration prevents spawn with an unverified pair`, async () => {
      const w = world();
      const h = host(w);
      h.fake.registerInbox = () => { h.calls.push('register'); writeFileSync(w[path](), '{"keep":"edited"}'); return null; };
      const report = await executePlan(plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch'), SESSION, h.fake);
      expect(report.dropped).toEqual(['alpha']);
      expect(h.calls).toEqual(['create', 'register']);
      expect(readFileSync(w[path](), 'utf8')).toBe('{"keep":"edited"}');
      expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(false);
    });
  }

  test('config conflict or failed workspace creation never spawns', async () => {
    const w = world();
    const h = host(w, () => true, false);
    h.fake.createWorkspace = () => { h.calls.push('create'); return null; };
    let report = await executePlan(plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch'), SESSION, h.fake);
    expect(report.dropped).toEqual(['alpha']);
    expect(h.calls).toEqual(['create']);
    const conflict = '{"mcpServers":{"team-inbox":{"command":"other"}}}';
    writeFileSync(w.config(), conflict);
    const approval = existsSync(w.approval()) ? readFileSync(w.approval(), 'utf8') : null;
    h.calls.length = 0;
    h.out.length = 0;
    h.logs.length = 0;
    h.fake.createWorkspace = (_session, cwd) => {
      h.calls.push('create');
      expect(cwd).toBe(join(w.lobby, 'alpha'));
      return { pane: 'pane-alpha', workspace: 'workspace-alpha' };
    };
    // Keep the planner's preflight refusal; dropping it would execute an empty plan.
    report = await executePlan(plan(w), SESSION, h.fake);
    expect(readFileSync(w.config(), 'utf8')).toBe(conflict);
    if (approval !== null) expect(readFileSync(w.approval(), 'utf8')).toBe(approval);
    expect(existsSync(join(w.lobby, 'alpha/.team-channel.lock'))).toBe(false);
    expect(report.failureReasons?.alpha).toContain(`team-inbox channel in start folder ${join(w.lobby, 'alpha')}`);
    expect(report.failureReasons?.alpha).toContain('does not name one verifiable seat; repair it before launching');
    expect(h.calls).toEqual([]);
    expect(h.command()).toBe('');
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain(report.failureReasons!.alpha!);
  });
});

// Regression: the captured native MCP approval must never become a generic startup timeout.
const MCP_APPROVAL = readFileSync(new URL('./fixtures/claude-code/2.1.346/mcp-project-approval.txt', import.meta.url), 'utf8');
test('the captured MCP project approval is classified and named', () => {
  expect(readScreen('claude-code', MCP_APPROVAL).kind).toBe('confirmation');
  expect(namedLaunchDialog('claude-code', MCP_APPROVAL)?.name).toContain('MCP server approval');
});
test('a channel launch carries the named approval explicitly, without approving future servers', async () => {
  const w = world(); const h = host(w);
  await executePlan(plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch'), SESSION, h.fake);
  const words = cliWordList('claude-code', h.command())!;
  const at = words.indexOf('--settings');
  expect(at).toBeGreaterThanOrEqual(0);
  expect(words[at + 1]).toBe(w.cliHooks.alpha);
  const settings = JSON.parse(readFileSync(words[at + 1]!, 'utf8'));
  expect(settings.enabledMcpjsonServers).toEqual(['team-inbox']);
  expect(settings.enableAllProjectMcpServers).toBeUndefined();
  expect(settings.hooks).toBeDefined();
  expect(settings.permissions).toBeDefined();
});
test('a private channel with a missing legacy approval is repaired through the lobby gate', () => {
  const w = world(); prepare(w).release();
  fs.unlinkSync(w.approval());
  const result = prepareChannelConfig(w.input());
  expect(result.ok, result.ok ? '' : result.reason).toBe(true);
  if (result.ok) result.lease.release();
  expect(JSON.parse(readFileSync(w.approval(), 'utf8'))).toEqual({ enabledMcpjsonServers: ['team-inbox'] });
});
test('a foreign private approval refuses before any workspace or process is created', async () => {
  const w = world(); prepare(w).release();
  writeFileSync(w.approval(), JSON.stringify({ enabledMcpjsonServers: ['team-inbox', 'foreign'] }));
  const h = host(w, () => true, false);
  const report = await executePlan(plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch'), SESSION, h.fake);
  expect(report.dropped).toEqual(['alpha']);
  expect(h.calls).toEqual([]);
  expect(h.out.join('')).toContain('channel could not be prepared');
  expect(h.out.join('')).not.toContain('Launching without');
});

test('the ready check names the captured MCP approval and sends no dialog input', async () => {
  const w = world(); const h = host(w); const keys: string[] = [];
  h.fake.paneText = () => h.command() ? MCP_APPROVAL : 'fixture % ';
  h.fake.classify = () => 'confirmation';
  h.fake.sendKey = (_session, _pane, key) => { keys.push(key); return true; };
  await executePlan(plan(w).filter((step) => ['create', 'launch', 'idle'].includes(step.do?.do ?? '')), SESSION, h.fake);
  expect(h.out.join('')).toContain('MCP server approval (team-inbox)');
  expect(h.out.join('')).not.toContain('did not reach a ready prompt');
  expect(keys).toEqual([]);
});
test.each(['claude', 'env FIXTURE=1 claude', "sh -c 'exec claude'", 'claude -- "fixture prompt"'])(
  'the explicit approval reaches Claude through %s', (command) => {
    const result = channelApprovalCommand(command, '/synthetic', SESSION, 'alpha');
    const words = cliWordList('claude-code', result.command)!;
    expect(words[words.indexOf('--settings') + 1]).toBe('{"enabledMcpjsonServers":["team-inbox"]}');
    const delimiter = words.indexOf('--');
    if (delimiter !== -1) expect(words.indexOf('--settings')).toBeLessThan(delimiter);
  });
test.each(['claude --settings /unread/foreign.json', 'claude --mcp-config /unread/foreign.json',
  `claude --settings='{"enableAllProjectMcpServers":true}'`, 'claude --settings x --settings y'])(
  'foreign launch sources fail closed without reading them: %s', (command) => {
    expect(() => channelApprovalCommand(command, '/synthetic', SESSION, 'alpha')).toThrow();
  });
test('generated launch settings retain hooks and are checked again before submission', () => {
  const w = world();
  const before = process.env.TEAM_HOOKS_HOME;
  process.env.TEAM_HOOKS_HOME = 'project';
  try {
    const path = join(w.root, '.agents/hooks', SESSION, 'alpha.json');
    mkdirSync(join(path, '..'), { recursive: true });
    const body = JSON.stringify({ enabledMcpjsonServers: ['team-inbox'], hooks: { Stop: [] } });
    writeFileSync(path, body);
    const command = `claude --settings ${path}`;
    const result = channelApprovalCommand(command, w.root, SESSION, 'alpha');
    expect(result.command).toBe(command);
    result.check();
    writeFileSync(path, '{"enabledMcpjsonServers":[]}');
    expect(() => result.check()).toThrow('changed');
  } finally {
    if (before === undefined) delete process.env.TEAM_HOOKS_HOME;
    else process.env.TEAM_HOOKS_HOME = before;
  }
});

test('a stable project pair is still leased, and a missing older approval is repaired', () => {
  const w = world();
  writeFileSync(w.file, readFileSync(w.file, 'utf8').replace(/    cwd: [^\n]+\n/, '    cwd: .\n'));
  const input = { ...w.input(), cwd: w.root };
  const published = publishChannelPair(planChannelPair(input, false), () => {});
  if (!published.ok) throw new Error(published.reason);
  published.lease.release();
  const approval = join(w.root, '.claude/settings.local.json');
  fs.unlinkSync(approval);
  const repaired = prepareChannelConfig(input);
  if (!repaired.ok) throw new Error(repaired.reason);
  expect(JSON.parse(readFileSync(approval, 'utf8'))).toEqual({ enabledMcpjsonServers: ['team-inbox'] });
  repaired.lease.release();
  const ready = prepareChannelConfig(input);
  if (!ready.ok) throw new Error(ready.reason);
  try {
    writeFileSync(join(w.root, '.mcp.json'), '{"mcpServers":{}}');
    expect(() => ready.lease.check()).toThrow();
  } finally { ready.lease.release(); }
});

test('a channel can name exactly its leased MCP configuration', () => {
  const path = '/synthetic/seat/.mcp.json';
  const result = channelApprovalCommand(`claude --strict-mcp-config --mcp-config ${path}`, '/synthetic', SESSION, 'alpha', path);
  expect(cliWordList('claude-code', result.command)).toContain(path);
  expect(cliWordList('claude-code', result.command)).toContain('{"enabledMcpjsonServers":["team-inbox"]}');
});
test.each(['--mcp-config /synthetic/seat/.mcp.json /unread/foreign.json',
  '--mcp-config=/synthetic/seat/.mcp.json /unread/foreign.json',
  '--mcp-config /synthetic/seat/.mcp.json --mcp-config /unread/foreign.json',
  '--strict-mcp-config'])(
  'extra or absent strict MCP sources refuse: %s', (flags) => {
    expect(() => channelApprovalCommand(`claude ${flags}`, '/synthetic', SESSION, 'alpha', '/synthetic/seat/.mcp.json')).toThrow();
  });

test.each(['vendor-wrapper', 'vendor-wrapper claude'])(
  'a wrapper without generated launch settings refuses instead of replacing its unseen settings: %s', (command) => {
    expect(() => channelApprovalCommand(command, '/synthetic', SESSION, 'alpha')).toThrow();
  });


test('execute passes only the leased MCP path to the channel launch', async () => {
  const w = world(); const h = host(w);
  const steps = plan(w).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch');
  for (const step of steps) if (step.do?.do === 'launch') step.do.command += ` --mcp-config ${w.config()}`;
  const report = await executePlan(steps, SESSION, h.fake);
  expect(report.dropped).toEqual([]);
  expect(h.calls).toContain('spawn');
  expect(cliWordList('claude-code', h.command())).toContain(w.config());
});


test.each([
  { file: 'folder-trust-repository.txt', kind: 'question' as const, name: 'folder trust for /workspace/project/reviewer' },
  { file: 'mcp-project-approval.txt', kind: 'confirmation' as const, name: "Claude Code's MCP server approval (team-inbox)" },
])('an up prompt carries the concrete dialog name from $file', async ({ file, kind, name }) => {
  const w = world(); const h = host(w);
  const frame = readFileSync(new URL(`./fixtures/claude-code/2.1.346/${file}`, import.meta.url), 'utf8');
  const seen: string[] = [];
  h.fake.paneText = () => h.command() ? frame : 'fixture % ';
  h.fake.classify = () => kind;
  h.fake.dialog = { mode: 'prompt', run: async (input) => {
    seen.push(input.dialogName ?? 'unnamed');
    return { kind: 'left out', reason: 'its input ended', detail: '' };
  } };
  await executePlan(plan(w).filter((step) => ['create', 'launch', 'idle'].includes(step.do?.do ?? '')), SESSION, h.fake);
  expect(seen).toEqual([name]);
});

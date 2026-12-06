import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { approvalDifferences, approvalOf } from '../src/approve/approval.ts';
import { ownerSeatPinFile } from '../src/client/owner-pin-path.ts';
import { runInit, skeleton } from '../src/commands/init.ts';
import { runForget } from '../src/commands/forget.ts';
import { runConfig } from '../src/commands/config.ts';
import { bootstrapRecordProblem } from '../src/config/team-bootstrap.ts';
import { runUp, type UpSources } from '../src/commands/up.ts';
import { writeDevelopmentMode } from '../src/development_mode.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import type { Caller } from '../src/caller.ts';
import { runFeed } from '../src/commands/feed.ts';
import { listUnacked, plantMessage, runMessages } from '../src/commands/messages.ts';
import { runRename } from '../src/commands/rename.ts';
import { runSend, type SendHost } from '../src/commands/send.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { writeGrant } from '../src/permissions/grants.ts';
import { resolveCaller } from '../src/permissions/who.ts';
import { findAgent, getAgent } from '../src/registry/agents.ts';
import * as projects from '../src/registry/projects.ts';
import { registerLaunch } from '../src/registry/sync.ts';
import { getTeam, noteTeam, readTeams, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { archiveUnusedTeamConfig, readStoredTeamConfig } from '../src/registry/team-config-store.ts';
import { activate } from '../src/queue/floor.ts';
import { admitSend, sendGrantFor } from '../src/send/admit.ts';
import { readSendGrants, writeSendGrant } from '../src/send/grants.ts';
import { appendHistory } from '../src/send/history.ts';
import { resolveTarget } from '../src/send/resolve.ts';
import { beginSession, latestSessionOf, readStoreSessions } from '../src/sessions/registry.ts';
import { emptySession, readState, updateState } from '../src/state.ts';import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import { keyState } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';
import { intoRegistry, realRegistryTouched, storedTeam, underRegistry } from './helpers/registry-team.ts';

const NOW = new Date('2026-11-05T19:00:00.000Z');
const owner: Caller = { kind: 'owner' };

function makeTeamYaml(opts: {
  project: string;
  entity?: string;
  session?: string;
  inProject?: string;
  projectLead?: boolean;
}): string {
  const lines = [
    'format: 1',
    `project: ${opts.project}`,
    ...(opts.entity ? [`entity: ${opts.entity}`] : []),
    ...(opts.inProject ? [`in_project: ${opts.inProject}`] : []),
    ...(opts.projectLead ? ['project_lead: true'] : []),
    ...(opts.session ? [`session: ${opts.session}`] : []),
    'coordinator: lead',
    'operator: operator-1',
    'workspace:',
    '  mode: shared',
    'seats:',
    '  - role: coordinator',
    '    name: lead',
    '    nickname: nick-lead',
    '    label: lead',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    '    leads: true',
    '',
    '  - role: coordinator',
    '    name: operator-1',
    '    label: operator-1',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    '',
    '  - role: implementer',
    '    name: builder-1',
    '    label: builder-1',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    'delivery_order: [drop]',
    '',
  ];
  return lines.join('\n');
}

type TeamFixture = {
  base: string;
  home: string;
  root: string;
  file: string;
  dir: string;
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function createTeamInHome(
  base: string,
  home: string,
  folderName: string,
  yamlText: string,
  handleOffset = 0,
  signed = true,
): TeamFixture {
  const root = join(base, folderName);
  const dir = join(root, '.agents');
  mkdirSync(home, { recursive: true });
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });
  const realRoot = realpathSync(root);
  const realDir = join(realRoot, '.agents');
  const file = join(realDir, 'team.yaml');
  writeFileSync(file, yamlText);

  const loaded = loadTeamFile(realRoot, { home });
  if (!loaded.ok) throw new Error(`fixture team file invalid: ${loaded.errors.map((e) => e.message).join('; ')}`);
  if (signed) {
    writeApproval(
      storePath(loaded.team.project, realRoot, home),
      {
        approval: approvalOf(loaded.team, realRoot, NOW),
        file: yamlText,
      },
      [],
      home,
    );
  } else {
    mkdirSync(storePath(loaded.team.project, realRoot, home), { recursive: true });
  }

  const session = loaded.team.session;
  const handle = (n: number) => `seat_${String(n + handleOffset).padStart(12, '0')}`;
  updateState(realDir, (current) => {
    current.sessions[session] = {
      ...emptySession(),
      seats: {
        lead: { id: handle(1), stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' },
        'operator-1': { id: handle(2), stage: 'ready', pane: 'pane-op', workspace: 'ws-op' },
        'builder-1': { id: handle(4), stage: 'ready', pane: 'pane-b1', workspace: 'ws-b1' },
      },
    };
  });

  for (const seat of loaded.team.seats) {
    const seatState = readState(realDir).sessions[session]?.seats[seat.name];
    registerLaunch(
      { home, team: loaded.team, root: realRoot, by: 'owner', owner: true },
      seat,
      seatState?.pane ?? 'pane-spare',
      seatState?.id,
    );
  }

  const lobbyDir = join(home, '.config', 'team', 'lobbies', loaded.team.project);
  mkdirSync(lobbyDir, { recursive: true });
  upsertTeam(home, teamIdOf(realRoot), { session, lobby: lobbyDir, lobbies: { [session]: lobbyDir } });

  return { base, home, root: realRoot, file, dir: realDir };
}

function pinnedLocalFast(base: string, home: string, declared = true): void {
  expect(writeDevelopmentMode({ home, mode: 'local-fast', now: NOW, caller: 'test' }).ok).toBe(true);
  writeFileSync(ownerSeatPinFile(home), 'pinned');
  writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `floor: ${declared ? `\n  roots: [${base}]\n` : '{}\n'}`);
}

test.each(['local-fast', 'pinned local-fast', 'entity policy'] as const)('init requires the placed lead and a permitted root under %s', async (mode) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-init-pinned-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  createTeamInHome(workspace, home, 'origin', makeTeamYaml({ project: 'origin', entity: 'floor', session: 'origin' }));
  if (mode === 'pinned local-fast') {
    pinnedLocalFast(workspace, home, false);
  } else if (mode === 'local-fast') {
    expect(writeDevelopmentMode({ home, mode: 'local-fast', now: NOW, caller: 'owner' }).ok).toBe(true);
  } else {
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `floor:\n  roots: [${workspace}]\n`);
    expect(writePolicySet(home, { level: 'entity', target: 'floor', name: 'dev-mode', value: 'on' }, { now: NOW }).ok).toBe(true);
  }
  const target = join(workspace, 'new-team');
  mkdirSync(target);
  execFileSync('git', ['init', '-q', target], { env: gitEnv() });
  const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'origin' };
  const otherParent = join(base, 'other');
  mkdirSync(otherParent);
  execFileSync('git', ['init', '-q', otherParent], { env: gitEnv() });
  expect(await runInit([], testIo(otherParent, caller), home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
  for (const ordinary of [
    { kind: 'seat', name: 'builder-1', pane: 'pane-b1', session: 'origin' },
    { kind: 'seat', name: 'operator-1', pane: 'pane-op', session: 'origin' },
    { kind: 'unplaced', reason: 'it runs in a herdr pane without an agent' },
  ] as const) {
    expect(await runInit([], testIo(target, ordinary), home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
  }
  expect(existsSync(join(target, '.agents'))).toBe(false);
  const misplaced = testIo(target, { ...caller, pane: 'other' });
  expect(await runInit([], misplaced, home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
  const io = testIo(target, caller);
  expect(await runInit([], io, home, undefined, { loggedIn: () => true, now: () => NOW }), io.err).toBe(0);
  expect(io.err).toContain('dev mode continues');
  expect(getTeam(home, teamIdOf(target))?.entity).toBe('floor');
});

test.each(['file', 'registry'] as const)('only the initializing lead configures a new %s team before its own lead is placed',
  (source) => source === 'registry' ? underRegistry(exerciseBootstrap) : exerciseBootstrap());

function fakeFirstLeadStart(root: string, lead: string) {
  const idle = readFileSync(new URL('./fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8')
    .replace('gpt-5.6-terra', 'gpt-6.2-sol').replace('GPT-5.6-Terra', 'GPT-6.2-Sol');
  const pane = 'new-lead-pane';
  let running = false;
  let created = false;
  let named = false;
  const lines: string[] = [];
  const launch: NonNullable<UpSources['launch']> = {
    sessionState: () => running ? 'running' : 'absent',
    sessionUp: () => running,
    startServer: () => (running = true),
    createWorkspace: () => { created = true; return { pane, workspace: 'new-lead' }; },
    paneRun: (_session, _pane, command) => { lines.push(command); return true; },
    renameAgent: () => (named = true),
    closeWorkspace: () => true,
    agentPanes: () => created ? [pane] : [],
    agents: () => named ? [{ pane, workspace: 'new-lead', agent: 'codex', name: lead, status: 'idle', cwd: root }] : [],
    paneText: () => lines.length ? idle : 'fixture % ',
    foreground: () => lines.length ? ['codex'] : ['zsh'],
    processInfo: () => ({ shell: 50001, foreground: lines.length ? [50002] : [50001] }),
    processStartOf: () => null,
    typeText: () => true,
    sleep: async () => {},
    now: () => NOW,
  };
  return { launch, pane, lines, sessionRunning: () => running };
}

test('a same-entity lead can perform the first launch of an unregistered proposed file', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-first-peer-up-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  createTeamInHome(workspace, home, 'conformance', makeTeamYaml({ project: 'conformance', entity: 'floor' }));
  createTeamInHome(workspace, home, 'different', makeTeamYaml({ project: 'different', entity: 'other' }), 100);
  pinnedLocalFast(workspace, home);
  const root = join(workspace, 'coding-01');
  execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  const dir = join(root, '.agents');
  mkdirSync(dir);
  const stagedWorkspace = ['workspace:', '  mode: shared', '  base: next', '  protected:', '    - /home/floor/repos/material'].join('\n');
  const text = [
    'format: 1', 'project: coding-01', 'entity: floor', 'visibility: private', 'session: coding-01',
    'lobby: ~/.config/team/lobby', 'operator: swap-lead', stagedWorkspace, 'trust: []',
    'identity: {}', 'limits: { seats: 2 }', 'rules: ["Run the tests."]', 'seats:',
    '  - { role: orchestrator, name: swap-lead, leads: true, cli: codex, vendor: openai, model: GPT Sol, version: "6.2", launcher: codex, launch: codex, effort: medium, permission_mode: default }',
  ].join('\n') + '\n';
  const file = join(dir, 'team.yaml');
  writeFileSync(file, text);
  const upSources: UpSources = { home, now: () => NOW, sessionRunning: () => false, agents: () => [] };
  const lead: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'conformance' };
  const preview = testIo(root, lead);
  preview.env.TEAMCLI_DEV_MODE = '1';
  expect(await runUp(['--dry-run'], preview, upSources), preview.out + preview.err).toBe(0);
  expect(preview.out).toContain('swap-lead');
  expect(getTeam(home, teamIdOf(root))).toBeNull();
  expect(readFileSync(file, 'utf8')).toBe(text);

  const other = testIo(root, { ...lead, session: 'different' });
  expect(await runUp(['--dry-run'], other, upSources)).toBe(1);
  const unsafe = testIo(root, lead);
  writeFileSync(file, text.replace(stagedWorkspace, `${stagedWorkspace}\n  setup: ["echo unsafe"]`));
  expect(await runUp(['--dry-run'], unsafe, upSources)).toBe(1);
  expect(unsafe.err).toContain('requires shared workspace mode with no setup');
  writeFileSync(file, text);
  const occupied = testIo(root, lead);
  expect(await runUp(['--dry-run'], occupied, { ...upSources, sessionRunning: () => true })).toBe(1);
  expect(occupied.err).toContain('unused terminal-host session');
  expect(getTeam(home, teamIdOf(root))).toBeNull();

  const { launch, pane, lines, sessionRunning } = fakeFirstLeadStart(root, 'swap-lead');
  const start = testIo(root, lead);
  expect(await runUp([], start, { ...upSources, launch, sessionRunning }), start.out + start.err).toBe(0);
  expect(lines).toHaveLength(1);
  expect(readState(dir).sessions['coding-01']?.seats['swap-lead']).toMatchObject({ stage: 'ready', pane });
  expect(getTeam(home, teamIdOf(root))?.lifecycle).toBe('running');
});

test.each(['normal', 'interrupted'] as const)('unused-skeleton retirement permits a fresh bootstrap after a %s retirement', async (kind) => underRegistry(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-retire-skeleton-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  const origin = createTeamInHome(workspace, home, 'origin', makeTeamYaml({ project: 'origin', entity: 'floor', session: 'origin' }));
  pinnedLocalFast(workspace, home, false);
  const root = join(workspace, 'marketing');
  execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  const id = teamIdOf(root);
  const text = skeleton('marketing', null, '0.5.24', root, 'claude-code', 'floor')
    .replace('~/.config/team/lobbies/floor', '~/.config/team/lobby');
  const seed = { project: 'marketing', entity: 'floor', session: 'floor-marketing', lobby: null };
  expect(writeTeamText(join(root, '.agents', 'team.yaml'), text, { home, command: 'init', create: true, now: () => NOW }).ok).toBe(true);
  expect(noteTeam(home, root, seed, 'defined', 'test')).toBeNull();
  expect(activate(root, { home, build: null, actors: () => [], newRoot: true, now: () => NOW }).kind).toBe('activated');
  const lead: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'origin' };
  const sources = { home, now: () => NOW, sessionState: (): 'absent' | 'running' | null => 'absent' };
  const initSources = { loggedIn: () => true, now: () => NOW };
  expect(await runForget([id], testIo(root, owner), sources)).toBe(0);
  const stale = testIo(root, lead);
  expect(await runInit([], stale, home, undefined, initSources)).toBe(1);
  expect(stale.err).toContain('the registry already holds this team');
  expect(noteTeam(home, root, seed, 'defined', 'test')).toBeNull();

  const retire = async (caller: Caller = lead, overrides: Partial<typeof sources> = {}) => {
    const io = testIo(root, caller);
    const code = await runForget([id, '--unused-skeleton'], io, { ...sources, ...overrides });
    return { code, err: io.err };
  };
  expect(writeDevelopmentMode({ home, mode: 'off', now: NOW, caller: 'test' }).ok).toBe(true);
  expect((await retire()).err).toContain('requires the machine switch local-fast');
  expect(writeDevelopmentMode({ home, mode: 'local-fast', now: NOW, caller: 'test' }).ok).toBe(true);
  expect((await retire({ ...lead, pane: 'wrong-pane' })).err).toContain('only a placed lead');
  expect((await retire(lead, { sessionState: () => 'running' })).err).toContain('does not confirm');
  upsertTeam(home, id, { roster: [{ seat: 'orchestrator', role: 'orchestrator', agent: 'agt_000000000001' }] });
  expect((await retire()).err).toContain('empty roster');
  upsertTeam(home, id, { roster: [] });
  const occurred = join(root, '.agents', 'team.state.json');
  writeFileSync(occurred, '{"format":1,"sessions":{}}\n');
  expect((await retire()).err).toContain('state');
  renameSync(occurred, join(base, 'prior-state'));
  expect(writeGrant(home, { name: 'skeleton-test-grant', kind: 'team', grantee: id, capabilities: ['read'], roots: [root] }, { now: NOW }).ok).toBe(true);
  expect((await retire()).err).toContain('a grant names this team');
  renameSync(join(home, '.config', 'team', 'grants', 'skeleton-test-grant.json'), join(base, 'prior-grant'));
  const malformedGrant = join(home, '.config', 'team', 'grants', 'malformed.json');
  writeFileSync(malformedGrant, 'fixture-private-value');
  const unreadable = await retire();
  expect(unreadable.err).toContain('grant record');
  expect(unreadable.err).not.toContain('fixture-private-value');
  renameSync(malformedGrant, join(base, 'prior-malformed-grant'));
  expect(readStoredTeamConfig(home, id)).not.toBeNull();
  expect(getTeam(home, id)).not.toBeNull();

  if (kind === 'interrupted') {
    archiveUnusedTeamConfig(home, readStoredTeamConfig(home, id)!);
    expect(await runForget([id], testIo(root, owner), sources)).toBe(0);
    expect(getTeam(home, id)).toBeNull();
    expect(readStoredTeamConfig(home, id)).not.toBeNull();
  }
  const io = testIo(root, lead);
  expect(await runForget([id, '--unused-skeleton'], io, sources), io.err).toBe(0);
  expect(getTeam(home, id)).toBeNull();
  expect(readStoredTeamConfig(home, id)).toBeNull();
  const init = testIo(root, lead);
  expect(await runInit([], init, home, undefined, initSources), init.err).toBe(0);
  expect(getTeam(home, id)?.bootstrap?.agent).toBe(findAgent(home, { team: teamIdOf(origin.root), seat: 'lead' })?.id);
}));

test('bootstrap reuses an exact same-entity launch and records only verified Git worktrees', () => underRegistry(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-bootstrap-worktree-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  const launch = 'zsh ~/.config/team/floor/tools/as-account.sh codex -m gpt-6.2-sol -c model_reasoning_effort=medium';
  createTeamInHome(workspace, home, 'origin', makeTeamYaml({ project: 'origin', entity: 'floor', session: 'origin' }));
  const sourceText = makeTeamYaml({ project: 'source', entity: 'floor', session: 'source' });
  const source = createTeamInHome(workspace, home, 'source', sourceText.replace(
    '    name: builder-1\n    label: builder-1\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude --model claude-opus-5-5',
    `    name: builder-1\n    label: builder-1\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: "6.2"\n    effort: medium\n    launch: ${launch}`,
  ), 100);
  intoRegistry(source.root, home);
  pinnedLocalFast(workspace, home, false);
  const root = join(workspace, 'new-team');
  const tree = join(workspace, 'linked seat');
  const unrelated = join(workspace, 'unrelated');
  const git = (cwd: string, ...words: string[]) => execFileSync('git', words, { cwd, env: gitEnv() });
  execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial', '--allow-empty');
  git(root, 'worktree', 'add', '-q', '-b', 'seat', tree);
  git(workspace, 'clone', '-q', root, unrelated);
  const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'origin' };
  const init = testIo(root, caller);
  expect(await runInit([], init, home, undefined, { loggedIn: () => true, now: () => NOW }), init.err).toBe(0);
  const seat = {
    role: 'orchestrator', name: 'orchestrator', leads: true, model_from: 'launcher',
    mode: 'shared', inbound: 'accept', delivery_order: ['typed', 'mcp-inbox'],
    cli: 'codex', vendor: 'openai', model: 'GPT Sol', version: '6.2', effort: 'medium', launch, cwd: relative(root, tree),
  };
  const edit = async (rows: object[]) => {
    const io = testIo(root, caller);
    const code = await runConfig(['set', 'seats', JSON.stringify(rows)], io, { home, now: () => NOW });
    return { code, err: io.err };
  };
  for (const [extra, expected] of [
    [{ launch: launch.replace(' -m ', '  -m ') }, 'live team record'],
    [{ launch: `${launch} --new-flag` }, 'live team record'],
    [{ model: 'GPT Terra' }, 'live team record'],
    [{ cwd: relative(root, unrelated) }, 'a Git worktree'],
    [{ access: 'write' }, 'seat capabilities'],
  ] as const) {
    const refused = await edit([{ ...seat, ...extra }]);
    expect(refused.code, refused.err).toBe(2);
    expect(refused.err).toContain(expected);
  }
  upsertTeam(home, teamIdOf(source.root), { lifecycle: 'stopped' });
  expect((await edit([seat])).err).toContain('live team record');
  upsertTeam(home, teamIdOf(source.root), { lifecycle: 'running', entity: 'other' });
  expect((await edit([seat])).err).toContain('live team record');
  upsertTeam(home, teamIdOf(source.root), { entity: 'floor' });
  const saved = await edit([seat]);
  expect(saved.code, saved.err).toBe(0);
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  expect(loaded.team.trust.slice(2)).toEqual([tree]);
  const enrollment = getTeam(home, teamIdOf(root))?.bootstrap;
  expect(enrollment).toBeDefined();
  const launchCheck = () => bootstrapRecordProblem({ home, root, team: loaded.team, text: loaded.text, enrollment: enrollment!, now: NOW }, { checkSeats: true });
  expect(launchCheck()).toBeNull();
  const rules = testIo(root, caller);
  expect(await runConfig(['set', 'rules', '["Run the tests."]'], rules, { home, now: () => NOW }), rules.err).toBe(0);
  const trust = testIo(root, caller);
  expect(await runConfig(['set', 'trust', JSON.stringify([tree, unrelated])], trust, { home, now: () => NOW })).toBe(1);
  const setTrust = (folders: string[]) => runConfig(['set', 'trust', JSON.stringify(folders)], testIo(root, owner), { home, now: () => NOW });
  expect(await setTrust([...loaded.team.trust, unrelated])).toBe(0);
  expect((await edit([{ ...seat, cwd: '.' }])).err).toContain('owner changed the trust list');
  expect(await setTrust(loaded.team.trust)).toBe(0);
  git(root, 'worktree', 'remove', tree);
  expect(launchCheck()).toContain('a Git worktree');
  const changed = await edit([{ ...seat, cwd: '.' }]);
  expect(changed.code, changed.err).toBe(0);
  const reread = loadTeamFile(root, { home });
  if (!reread.ok) throw new Error(JSON.stringify(reread.errors));
  expect(reread.team.trust.slice(2)).toEqual([]);
}));

test.each(['fresh start', 'conflicting server', 'owner warning'] as const)(
  'a placed bootstrap lead prepares the Claude project channel on %s', (scenario) => underRegistry(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-bootstrap-channel-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  const recipe = 'zsh ~/.config/team/floor/tools/as-account.sh claude --model opus --dangerously-skip-permissions --dangerously-load-development-channels server:team-inbox';
  const origin = createTeamInHome(workspace, home, 'origin', makeTeamYaml({
    project: 'origin', entity: 'floor', session: 'origin',
  }).replace('launch: claude --model claude-opus-5-5', `launch: ${recipe}`));
  intoRegistry(origin.root, home);
  pinnedLocalFast(workspace, home, false);
  const root = join(workspace, 'new-team');
  // An explicit mode, not the umask's: the project folder holds the lead's channel, refused when
  // its group can write it.
  mkdirSync(root, { mode: 0o755 });
  execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'origin' };
  const init = testIo(root, caller);
  expect(await runInit([], init, home, undefined, { loggedIn: () => true, now: () => NOW }), init.err).toBe(0);
  const settings = { home, now: () => NOW };
  const seat = {
    role: 'orchestrator', name: 'orchestrator', leads: true, cwd: '.',
    cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', launch: recipe,
  };
  const edit = testIo(root, caller);
  expect(await runConfig(['set', 'seats', JSON.stringify([seat])], edit, settings), edit.err).toBe(0);
  const present = () => true;
  const idle = readFileSync(new URL('./fixtures/claude-code/2.1.302/idle.txt', import.meta.url), 'utf8');
  const dialog = scenario === 'owner warning'
    ? readFileSync(new URL('./fixtures/claude-code/2.1.330/bypass-permissions.txt', import.meta.url), 'utf8')
    : [
    'WARNING: Loading development channels', 'Channels: server:team-inbox',
    '❯ 1. I am using this for local development', '  2. Exit', '',
    'Enter to confirm · Esc to cancel',
  ].join('\n');
  const pane = 'new-lead-pane';
  const mcp = join(root, '.mcp.json');
  const approval = join(root, '.claude', 'settings.local.json');
  let running = false;
  let created = false;
  let named = false;
  let clock = NOW.getTime();
  let enters = 0;
  let closed = 0;
  const lines: string[] = [];
  const sources: UpSources = { ...settings, sessionRunning: () => running, agents: () => [],
    terminal: () => ({
      isTTY: false, drain: () => {},
      key: async () => { throw new Error('bootstrap has no owner terminal'); },
    }),
    doctor: { ...settings, sessionRunning: () => running, version: () => '2.1.302', onPath: present, loggedIn: present, herdrVersion: () => '0.7.1' },
    launch: {
      sessionState: () => running ? 'running' : 'absent',
      sessionUp: () => running,
      startServer: () => (running = true),
      createWorkspace: () => { created = true; return { pane, workspace: 'new-lead' }; },
      paneRun: (_session, _pane, command) => {
        lines.push(command);
        return true;
      },
      renameAgent: () => (named = true),
      closeWorkspace: () => { closed += 1; return true; },
      workspacePanes: () => created ? [pane] : [],
      agentPanes: () => created ? [pane] : [],
      agents: () => named ? [{ pane, workspace: 'new-lead', agent: 'claude', name: 'orchestrator', status: 'idle', cwd: root }] : [],
      paneText: () => lines.length ? (enters === 0 ? dialog : idle) : 'fixture % ',
      foreground: () => lines.length ? ['claude'] : ['zsh'],
      processInfo: () => ({ shell: 50001, foreground: lines.length ? [50002] : [50001] }),
      processStartOf: () => null,
      pressEnter: () => { enters += 1; return true; },
      sleep: async (ms) => { clock += ms; },
      now: () => new Date(clock),
    },
  };
  const preview = testIo(root, caller);
  expect(await runUp(['orchestrator', '--dry-run'], preview, sources), preview.err).toBe(0);
  expect(existsSync(mcp)).toBe(false);
  expect(existsSync(approval)).toBe(false);
  const unrelated = '{"mcpServers":{"team-inbox":{"command":"unrelated"}}}';
  if (scenario === 'conflicting server') writeFileSync(mcp, unrelated);
  const start = testIo(root, caller);
  const code = await runUp(['orchestrator', '--json'], start, sources);
  if (scenario === 'conflicting server') {
    expect(code).toBe(1);
    expect(start.out + start.err).toContain('already owned by another configuration');
    expect(readFileSync(mcp, 'utf8')).toBe(unrelated);
    expect(existsSync(approval)).toBe(false);
    expect(lines).toHaveLength(0);
    expect(enters).toBe(0);
    return;
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('--dangerously-load-development-channels server:team-inbox');
  expect(JSON.parse(readFileSync(mcp, 'utf8')).mcpServers['team-inbox'].args).toContain('orchestrator');
  expect(JSON.parse(readFileSync(approval, 'utf8')).enabledMcpjsonServers).toEqual(['team-inbox']);
  if (scenario === 'owner warning') {
    expect(code).toBe(1);
    expect(start.out + start.err).toContain('Bypass Permissions warning');
    expect(enters).toBe(0);
    expect(closed).toBe(1);
    expect(getTeam(home, teamIdOf(root))?.bootstrap?.complete).not.toBe(true);
    return;
  }
  expect(code, start.out + start.err).toBe(0);
  expect(enters).toBe(1);
  expect(closed).toBe(0);
  expect(getTeam(home, teamIdOf(root))?.bootstrap?.complete).toBe(true);
}));

async function exerciseBootstrap() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-bootstrap-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  createTeamInHome(workspace, home, 'origin', makeTeamYaml({ project: 'origin', entity: 'floor', session: 'origin' }));
  createTeamInHome(workspace, home, 'another', makeTeamYaml({ project: 'another', entity: 'floor', session: 'another' }), 100);
  pinnedLocalFast(workspace, home, false);
  const root = join(workspace, 'new-team');
  execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  const initiator: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'origin' };
  const io = testIo(root, initiator);
  expect(await runInit([], io, home, undefined, { loggedIn: () => true, now: () => NOW }), io.err).toBe(0);
  const sources = { home, now: () => NOW };
  const edit = async (caller: Caller, path: string, value: string) => {
    const editIo = testIo(root, caller);
    const code = await runConfig(['set', path, value], editIo, sources);
    return { code, err: editIo.err };
  };
  expect((await edit({ ...initiator, session: 'another' }, 'rules', '["other lead"]')).code).toBe(1);
  expect((await edit(initiator, 'trust', '["/"]')).code).toBe(1);
  expect((await edit(initiator, 'delegates', '{}')).code).toBe(1);
  expect((await edit(initiator, 'grant', '{}')).code).toBe(1);
  expect((await edit(initiator, 'rules', '["Run the tests."]')).code).toBe(0);
  const seats = [{
    role: 'orchestrator', name: 'orchestrator', cli: 'codex', vendor: 'openai',
    model: 'GPT Sol', version: '6.2', launcher: 'codex', launch: 'codex', effort: 'medium', permission_mode: 'default', leads: true,
  }];
  const configured = await edit(initiator, 'seats', JSON.stringify(seats));
  expect(configured.code, configured.err).toBe(0);
  const effort = await edit(initiator, 'seats', JSON.stringify([{ ...seats[0], effort: 'max' }]));
  expect(effort.code).toBe(2);
  expect(effort.err).toContain('seat-effort-max of high');
  for (const [extra, code, expected] of [
    [{ account: 'different-account' }, 1, 'is not in budgets.accounts'],
    [{ cwd: '../origin' }, 2, 'start folder must be in'],
    [{ launch: 'zsh ./outside.sh' }, 2, 'launch field must name the launcher binary alone'],
    [{ assistant: true }, 2, 'cannot add launch scripts or seat capabilities'],
  ] as const) {
    const refused = await edit(initiator, 'seats', JSON.stringify([{ ...seats[0], ...extra }]));
    expect(refused.code, refused.err).toBe(code);
    expect(refused.err).toContain(expected);
  }
  expect(writePolicySet(home, { level: 'entity', target: 'floor', name: 'allowed-models', value: ['gpt-6.2-sol'] }, { now: NOW }).ok).toBe(true);
  const model = await edit(initiator, 'seats', JSON.stringify([{ ...seats[0], model: 'GPT Terra' }]));
  expect(model.code, model.err).toBe(2);
  expect(model.err).toContain('allowed-models');

  const builder = { ...seats[0], name: 'builder', role: 'builder', leads: false, cwd: '.' };
  expect((await edit(initiator, 'seats', JSON.stringify([...seats, builder]))).code).toBe(0);
  const present = () => true;
  const upSources: UpSources = { ...sources, sessionRunning: () => false, agents: () => [],
    doctor: { ...sources, sessionRunning: () => false, version: () => '0.167.0', onPath: present, loggedIn: present, herdrVersion: () => '0.7.1' } };
  const plan = testIo(root, initiator);
  expect(await runUp(['--dry-run'], plan, upSources), plan.out + plan.err).toBe(0);
  expect(plan.out).toContain('orchestrator');
  expect(plan.out).toContain('skip builder: not named in this run');
  expect(plan.out).not.toContain('<pane of builder>');
  // The target has no herdr session yet. The call is a Bash tool under another lead's
  // live shell, so only that source session can supply the placement proof.
  const peer = testIo(root);
  peer.env = { HERDR_PANE_ID: 'pane-lead', HERDR_SOCKET_PATH: join(home, '.config/herdr/sessions/another/herdr.sock'), TEAMCLI_DEV_MODE: '1' };
  const namesTried = new Set<string | undefined>();
  peer.callerSources = (session) => ({
    env: peer.env, stdinIsTTY: false, ownerSignsElsewhere: () => true,
    ancestors: () => [{ pid: 91, name: 'bash' }, { pid: 93, name: 'claude' }, { pid: 94, name: 'zsh' }, { pid: 95, name: 'herdr' }],
    agents: () => {
      namesTried.add(session);
      return session === 'another'
        ? [{ name: 'lead', pane: 'pane-lead', workspace: 'ws-lead', agent: 'claude', status: 'working', cwd: null }]
        : null;
    },
    paneRootPid: () => 94,
  });
  expect(await runUp(['--dry-run'], peer, upSources), peer.out + peer.err).toBe(0);
  expect(namesTried).toContain('another');
  expect(peer.out).toContain('skip builder: not named in this run');
  peer.out = peer.err = '';
  const deniedByLoad = { ...upSources, machine: () => ({ loadPerCore: 500, memoryFree: 50, diskFree: 1e12, swapTotal: 0, swapFree: 0, swapUsed: 0 }) };
  expect(await runUp(['--dry-run'], peer, deniedByLoad)).toBe(1);
  expect(peer.out + peer.err).toContain('load');
  for (const caller of [
    { ...initiator, session: 'another', pane: 'moved-pane' },
    { ...initiator, session: 'another', name: 'operator-1', pane: 'pane-op' },
  ] satisfies Caller[]) {
    const unrelated = testIo(root, caller);
    expect(await runUp(['--dry-run'], unrelated, upSources)).toBe(1);
  }
  const wrongSeat = testIo(root, initiator);
  expect(await runUp(['builder', '--dry-run'], wrongSeat, upSources)).toBe(1);
  expect(wrongSeat.err).toContain('bootstrap starts only orchestrator');
  expect(writeDevelopmentMode({ home, mode: 'off', now: NOW, caller: 'test' }).ok).toBe(true);
  expect((await edit(initiator, 'rules', '["mode off"]')).code).toBe(1);
  expect(writeDevelopmentMode({ home, mode: 'local-fast', now: NOW, caller: 'test' }).ok).toBe(true);
  const loaded = loadTeamFile(root, { home });
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  const team = loaded.team;
  const { launch, pane, lines, sessionRunning } = fakeFirstLeadStart(root, team.orchestrator);
  const start = testIo(root, { ...initiator, session: 'another' });
  expect(await runUp([], start, { ...upSources, sessionRunning, launch }), start.out + start.err).toBe(0);
  expect(lines).toHaveLength(1);
  expect(readState(join(root, '.agents')).sessions[team.session]?.seats[team.orchestrator]).toMatchObject({ stage: 'ready', pane });
  expect((await edit(initiator, 'rules', '["expired"]')).code).toBe(1);
  const ownLead: Caller = { kind: 'seat', name: team.orchestrator, pane: 'new-lead-pane', session: team.session };
  expect((await edit(ownLead, 'rules', '["The new lead takes over."]')).code).toBe(0);
  expect(getTeam(home, teamIdOf(root))?.bootstrap?.complete).toBe(true);
  updateState(join(root, '.agents'), (state) => { delete state.sessions[team.session]; });
  expect((await edit(initiator, 'rules', '["the lead is down"]')).code).toBe(1);
}

test('a pinned machine lets its placed lead rekey a moved root without changing its session or grants', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rekey-pinned-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  const fx = createTeamInHome(workspace, home, 'before', makeTeamYaml({ project: 'movable', entity: 'floor', session: 'movable' }));
  pinnedLocalFast(workspace, home, false);
  await underRegistry(async () => {
    intoRegistry(fx.root, home);
    const oldId = teamIdOf(fx.root);
    const target = join(workspace, 'after');
    renameSync(fx.root, target);
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'movable' };
    const args = ['--team', 'movable', '--from', 'movable', '--rekey'];
    expect(await runRename([...args, '--dry-run'], testIo(target, { ...caller, pane: 'other' }), { home, now: () => NOW })).toBe(1);
    const audit = join(target, '.agents', 'team.log');
    const before = existsSync(audit) ? readFileSync(audit, 'utf8') : null;
    expect(await runRename([...args, '--dry-run'], testIo(target, caller), { home, now: () => NOW })).toBe(0);
    expect(existsSync(audit) ? readFileSync(audit, 'utf8') : null).toBe(before);
    const io = testIo(target, caller);
    expect(await runRename(args, io, { home, now: () => NOW }), io.err).toBe(0);
    expect(getTeam(home, oldId)).toBeNull();
    expect(getTeam(home, teamIdOf(target))).toMatchObject({ root: target, session: 'movable' });
    expect(approvalStanding(target, home).kind).toBe('verified');
    expect(storedTeam(target, home)?.root).toBe(target);
  });
});

test.each(['rename', 'rekey'] as const)('a pinned lead may %s a team with no signed authority or owner key', async (operation) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-keyless-rename-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  const fx = createTeamInHome(workspace, home, 'before',
    makeTeamYaml({ project: 'movable', entity: 'floor', session: 'movable' }), 0, false);
  writeFileSync(ownerSeatPinFile(home), 'pinned');
  writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `floor:\n  roots: [${workspace}]\n`);
  await underRegistry(async () => {
    intoRegistry(fx.root, home);
    const oldId = teamIdOf(fx.root);
    const target = operation === 'rekey' ? join(workspace, 'after') : fx.root;
    if (operation === 'rekey') renameSync(fx.root, target);
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'movable' };
    const args = operation === 'rekey' ? ['--team', 'movable', '--rekey'] : ['--team', 'renamed'];
    const settings = { home, now: () => NOW };
    expect(await runRename([...args, '--dry-run'], testIo(target, { ...caller, pane: 'wrong-pane' }), settings)).toBe(1);
    const grantFolder = join(home, '.config', 'team', 'grants');
    mkdirSync(grantFolder, { recursive: true });
    const grantPath = join(grantFolder, 'existing.json');
    writeFileSync(grantPath, '{"grant":"cannot verify without an owner key"}');
    const blocked = testIo(target, caller);
    expect(await runRename(args, blocked, settings)).toBe(1);
    expect(blocked.err).toContain('cannot prove that authority stays unchanged');
    expect(getTeam(home, oldId)?.project).toBe('movable');
    renameSync(grantPath, join(grantFolder, '.fixture'));
    const preview = testIo(target, caller);
    expect(await runRename([...args, '--dry-run'], preview, settings), preview.err).toBe(0);
    expect(getTeam(home, oldId)?.project).toBe('movable');
    const io = testIo(target, caller);
    expect(await runRename(args, io, settings), io.err).toBe(0);
    const currentId = teamIdOf(target);
    expect(getTeam(home, currentId)).toMatchObject({
      root: target, session: 'movable', project: operation === 'rekey' ? 'movable' : 'renamed',
    });
    if (operation === 'rekey') expect(getTeam(home, oldId)).toBeNull();
    expect(approvalStanding(target, home).kind).toBe('none');
    expect(keyState(home).kind).toBe('missing');
  });
});

test('a pinned lead rekey cannot reissue an existing root-scoped grant', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rekey-grant-')));
  dirs.push(base);
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  const fx = createTeamInHome(workspace, home, 'before', makeTeamYaml({ project: 'movable', entity: 'floor', session: 'movable' }));
  pinnedLocalFast(workspace, home);
  const oldId = teamIdOf(fx.root);
  expect(writeGrant(home, { name: 'merge', kind: 'team', grantee: oldId, capabilities: ['merge'], roots: [fx.root] }, { now: NOW }).ok).toBe(true);
  const target = join(workspace, 'after');
  renameSync(fx.root, target);
  const io = testIo(target, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'movable' });
  expect(await runRename(['--team', 'movable', '--rekey', '--dry-run'], io, { home, now: () => NOW })).toBe(1);
  expect(io.err).toContain('this move affects existing authority');
  expect(getTeam(home, oldId)?.root).toBe(fx.root);
  expect(getTeam(home, teamIdOf(target))).toBeNull();
});

describe('team rename --team', () => {
  test('1. two teams of one name: renames team & project membership, keeps teamId key, and resolves @team-b and @project-x unambiguously', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rename-dup-')));
    dirs.push(base);
    const home = join(base, 'home');

    // Team A: project-x (root: root-a, session: project-x)
    const productFx = createTeamInHome(
      base,
      home,
      'root-a',
      makeTeamYaml({ project: 'project-x', entity: 'floor', session: 'project-x', inProject: 'project-x', projectLead: true }),
    );
    // Team B: also named `project: project-x` at root `root-b` with session `team-b`
    const marketingFx = createTeamInHome(
      base,
      home,
      'root-b',
      makeTeamYaml({ project: 'project-x', entity: 'floor', session: 'team-b' }),
    );

    const productId = teamIdOf(productFx.root);
    const marketingId = teamIdOf(marketingFx.root);
    expect(productId).not.toBe(marketingId);
    // Teams may share a display name, but a successful rename needs distinct lobby ownership.
    const productLobby = join(home, '.config', 'team', 'lobbies', 'team-a');
    mkdirSync(productLobby, { recursive: true });
    upsertTeam(home, productId, { lobby: productLobby, lobbies: { 'project-x': productLobby } });

    // Before rename: `lead@project-x` is ambiguous across the two `project-x` teams
    const beforeTarget = resolveTarget(home, 'lead@project-x', testIo(productFx.root, owner), () => [
      { name: 'lead', pane: 'pane-lead', cli: 'claude' },
    ]);
    expect('error' in beforeTarget).toBe(true);
    if ('error' in beforeTarget) {
      expect(beforeTarget.kind).toBe('ambiguous');
      expect(beforeTarget.error).toContain('"project-x" names 2 teams');
    }

    // Rename team B to `team-b` and join project `project-x`
    const renameIo = testIo(marketingFx.root, owner);
    const code = await runRename(
      ['--team', 'team-b', '--in-project', 'project-x'],
      renameIo,
      { home, now: () => NOW },
    );
    expect(code, `${renameIo.err}${renameIo.out}`).toBe(0);
    expect(renameIo.out).toContain('renamed team project-x -> team-b');

    // Key invariance: teamId is unchanged
    expect(teamIdOf(marketingFx.root)).toBe(marketingId);
    const marketingRecord = getTeam(home, marketingId);
    expect(marketingRecord).not.toBeNull();
    expect(marketingRecord?.project).toBe('team-b');
    expect(marketingRecord?.projectId).toBe('project-x');
    expect(marketingRecord?.projects).toContain('project-x');

    // Project registry holds both teams under `project-x`
    const matProject = projects.get(home, 'project-x');
    expect(matProject?.teams).toContain(productId);
    expect(matProject?.teams).toContain(marketingId);

    // Approval standing remains verified with zero differences
    const loadedAfter = loadTeamFile(marketingFx.root, { home });
    expect(loadedAfter.ok).toBe(true);
    if (loadedAfter.ok) {
      expect(loadedAfter.team.project).toBe('team-b');
      expect(loadedAfter.team.inProject).toBe('project-x');
      expect(approvalStanding(marketingFx.root, home).kind).toBe('verified');
      expect(approvalDifferences(loadedAfter.team, marketingFx.root, home)).toEqual([]);
    }

    // Now `lead@team-b` resolves to team B, and `lead@project-x` resolves unambiguously to team A!
    const toMarketing = resolveTarget(home, 'lead@team-b', testIo(productFx.root, owner), () => [
      { name: 'lead', pane: 'pane-lead', cli: 'claude' },
    ]);
    expect('error' in toMarketing).toBe(false);
    if (!('error' in toMarketing)) {
      expect(toMarketing.team.id).toBe(marketingId);
      expect(toMarketing.team.project).toBe('team-b');
    }

    const toProduct = resolveTarget(home, 'lead@project-x', testIo(marketingFx.root, owner), () => [
      { name: 'lead', pane: 'pane-lead', cli: 'claude' },
    ]);
    expect('error' in toProduct).toBe(false);
    if (!('error' in toProduct)) {
      expect(toProduct.team.id).toBe(productId);
      expect(toProduct.team.project).toBe('project-x');
    }
  });

  test('3. nothing pending is lost: state store, lobbies, sessions, drops, mailboxes, history, rules and grants carry over', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rename-carry-')));
    dirs.push(base);
    const home = join(base, 'home');

    const fx = createTeamInHome(
      base,
      home,
      'carry-repo',
      makeTeamYaml({ project: 'old-team', entity: 'floor', session: 'old-team' }),
    );
    const teamId = teamIdOf(fx.root);

    // 1) Pending send-drop under .agents/send-drops/old-team/builder-1/drop-001
    const dropDir = join(fx.root, '.agents', 'send-drops', 'old-team', 'builder-1');
    mkdirSync(dropDir, { recursive: true });
    writeFileSync(join(dropDir, 'drop-001'), 'From lead: pending work before team rename\n');

    // 2) Signed mailbox message
    plantMessage(home, fx.root, 'builder-1', 'm-team-001', {
      kind: 'message',
      id: 'm-team-001',
      to: 'builder-1',
      root: fx.root,
      session: 'old-team',
      at: NOW.toISOString(),
      body: 'mailbox survives team rename',
      from: 'lead',
    });

    // 3) Message history in storePath('old-team', fx.root, home)/messages.jsonl
    appendHistory('old-team', fx.root, home, {
      ts: '2026-11-05T18:50:00.000Z',
      from: 'lead',
      to: 'builder-1',
      body: 'history line before team rename',
      id: 'hist-1',
      outcome: 'delivered',
    });

    // 4) Session registry entry in storePath('old-team', fx.root, home)/sessions.jsonl
    const loadedOld = loadTeamFile(fx.root, { home });
    if (!loadedOld.ok) throw new Error('expected valid old team');
    beginSession({
      home,
      root: fx.root,
      team: loadedOld.team,
      session: 'old-team',
      seat: loadedOld.team.seats.find((s) => s.name === 'builder-1')!,
      pane: 'pane-b1',
      cli_session: 'sess-uuid-1234',
      now: NOW,
    });

    // 5) Per-seat rules file in old state folder
    const oldStore = storePath('old-team', fx.root, home);
    mkdirSync(join(oldStore, 'rules'), { recursive: true });
    writeFileSync(join(oldStore, 'rules', 'builder-1.md'), '# Builder rules\n');

    // 6) Team-scoped capability grant and send-grant naming @old-team
    expect(
      writeGrant(
        home,
        {
          name: 'team-merge',
          kind: 'team',
          grantee: teamId,
          capabilities: ['merge'],
          roots: [fx.root],
        },
        { now: NOW },
      ).ok,
    ).toBe(true);

    expect(
      writeSendGrant(
        home,
        {
          name: 'cross-to-old-team',
          from: 'lead@other-team',
          to: 'lead@old-team',
          expires: '2026-12-31T00:00:00.000Z',
        },
        { now: NOW },
      ).ok,
    ).toBe(true);

    // Run team rename --team new-team --session new-team
    const io = testIo(fx.root, owner);
    const code = await runRename(['--team', 'new-team', '--session', 'new-team'], io, {
      home,
      now: () => NOW,
    });
    expect(code, `${io.err}${io.out}`).toBe(0);

    // State folder moved from old-team-<hash> to new-team-<hash>
    const newStore = storePath('new-team', fx.root, home);
    expect(existsSync(oldStore)).toBe(false);
    expect(existsSync(newStore)).toBe(true);
    expect(existsSync(join(newStore, 'rules', 'builder-1.md'))).toBe(true);

    // Lobby moved and recorded on TeamRecord
    const teamRec = getTeam(home, teamId);
    expect(teamRec?.project).toBe('new-team');
    expect(teamRec?.session).toBe('new-team');
    expect(teamRec?.lobby).toBe(join(home, '.config', 'team', 'lobbies', 'new-team'));
    expect(existsSync(join(home, '.config', 'team', 'lobbies', 'new-team'))).toBe(true);

    // Herdr session state and agent reach.session updated
    expect(readState(fx.dir).sessions['new-team']?.seats['builder-1']?.pane).toBe('pane-b1');
    expect(findAgent(home, { team: teamId, seat: 'builder-1' })?.reach.session).toBe('new-team');

    // Sessions registry preserved and updated under new-team
    const loadedNew = loadTeamFile(fx.root, { home });
    expect(loadedNew.ok).toBe(true);
    if (loadedNew.ok) {
      expect(latestSessionOf(home, loadedNew.team, fx.root, 'new-team', 'builder-1')?.cli_session).toBe('sess-uuid-1234');
    }

    // Pending send-drops carried to new session folder
    expect(
      readFileSync(join(fx.root, '.agents', 'send-drops', 'new-team', 'builder-1', 'drop-001'), 'utf8'),
    ).toBe('From lead: pending work before team rename\n');

    // Mailbox message still unacked and readable via runMessages
    expect(listUnacked(fx.root, 'new-team', home).some((d) => d.id === 'm-team-001')).toBe(true);
    const msgIo = testIo(fx.root, owner);
    expect(await runMessages([], msgIo, { home, now: () => NOW })).toBe(0);
    expect(msgIo.out).toContain('mailbox survives team rename');

    // History preserved and readable via team feed
    const feedIo = testIo(fx.root, owner);
    expect(await runFeed(['--seat', 'builder-1', '--json'], feedIo, { home })).toBe(0);
    const feedParsed = JSON.parse(feedIo.out) as { events: Array<{ body: string }> };
    expect(feedParsed.events.some((e) => e.body === 'history line before team rename')).toBe(true);

    // Team-scoped send grant re-signed to @new-team by owner, and capability grant still valid
    const sendGrants = readSendGrants(home);
    expect(sendGrants.some((g) => g.to === 'lead@new-team')).toBe(true);
  });

  test('4. root move is never recomputed silently: refused without --rekey, and explicitly re-keyed with --rekey by the owner', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rename-rootmove-')));
    dirs.push(base);
    const home = join(base, 'home');

    const fx = createTeamInHome(
      base,
      home,
      'before-move',
      makeTeamYaml({ project: 'movable', entity: 'floor', session: 'movable', inProject: 'project-x' }),
    );
    const oldRoot = fx.root;
    const oldId = teamIdOf(oldRoot);
    projects.upsertProject(home, 'project-x', { name: 'project-x', entity: 'floor', teams: [oldId], by: 'owner', at: NOW.toISOString() });
    upsertTeam(home, oldId, {
      project: 'movable',
      entity: 'floor',
      projectId: 'project-x',
      projects: ['project-x'],
      root: oldRoot,
      session: 'movable',
      by: 'owner',
      at: NOW.toISOString(),
    });
    const builderAgentId = findAgent(home, { team: oldId, seat: 'builder-1' })!.id;
    expect(
      writeGrant(
        home,
        {
          name: 'movable-merge',
          kind: 'team',
          grantee: oldId,
          capabilities: ['merge'],
          roots: [oldRoot],
        },
        { now: NOW },
      ).ok,
    ).toBe(true);
    expect(
      writeGrant(
        home,
        {
          name: 'builder-merge',
          kind: 'seat',
          grantee: builderAgentId,
          capabilities: ['merge'],
          roots: [oldRoot],
        },
        { now: NOW },
      ).ok,
    ).toBe(true);

    // Move the repository folder on disk to a new path
    const newRoot = join(base, 'after-move');
    renameSync(oldRoot, newRoot);
    const newId = teamIdOf(newRoot);
    expect(newId).not.toBe(oldId);

    // Without --rekey: refuses the root move and states why, naming oldId and newId
    const refuseIo = testIo(newRoot, owner);
    const refuseCode = await runRename(
      ['--team', 'moved-team', '--from', 'movable'],
      refuseIo,
      { home, now: () => NOW },
    );
    expect(refuseCode).toBe(1);
    expect(refuseIo.err).toContain(oldId);
    expect(refuseIo.err).toContain(newId);
    expect(refuseIo.err).toContain('--rekey');
    // Old record was not silently recomputed or lost
    expect(getTeam(home, oldId)).not.toBeNull();
    expect(getTeam(home, newId)).toBeNull();

    // With --rekey by owner: explicitly re-keys record, state folder, project membership, agents, and team grants
    const rekeyIo = testIo(newRoot, owner);
    const rekeyCode = await runRename(
      ['--team', 'moved-team', '--from', 'movable', '--rekey'],
      rekeyIo,
      { home, now: () => NOW },
    );
    expect(rekeyCode, `${rekeyIo.err}${rekeyIo.out}`).toBe(0);
    expect(getTeam(home, oldId)).toBeNull();
    const newTeamRec = getTeam(home, newId);
    expect(newTeamRec).not.toBeNull();
    expect(newTeamRec?.project).toBe('moved-team');
    expect(newTeamRec?.root).toBe(newRoot);
    expect(projects.get(home, 'project-x')?.teams).toContain(newId);
    expect(projects.get(home, 'project-x')?.teams).not.toContain(oldId);
    expect(findAgent(home, { team: newId, seat: 'builder-1' })).not.toBeNull();
    expect(approvalStanding(newRoot, home).kind).toBe('verified');

    // Re-issued team and seat grants now admit builder-1 under newId and newRoot
    const loadedAfter = loadTeamFile(newRoot, { home });
    expect(loadedAfter.ok).toBe(true);
    if (loadedAfter.ok) {
      const decision = resolveCaller(
        { kind: 'seat', name: 'builder-1', pane: 'pane-b1', session: loadedAfter.team.session },
        { id: newId, orchestrator: loadedAfter.team.orchestrator, operator: loadedAfter.team.operator, seats: loadedAfter.team.seats },
        newRoot,
        home,
        'merge',
        { session: loadedAfter.team.session, recordedPane: 'pane-b1', stage: 'ready' },
        NOW,
      );
      expect(decision).toMatchObject({ effect: 'allow', rule: 'seat-grant' });
    }
  });

  test('5. admission (owner or lead in dev mode) and --dry-run parity with real-run refusals', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rename-dryrun-')));
    dirs.push(base);
    const home = join(base, 'home');

    const fx1 = createTeamInHome(
      base,
      home,
      'team-one',
      makeTeamYaml({ project: 'alpha', entity: 'floor', session: 'alpha' }),
    );
    const fx2 = createTeamInHome(
      base,
      home,
      'team-two',
      makeTeamYaml({ project: 'beta', entity: 'floor', session: 'beta' }),
    );

    // 1) Non-lead seat is refused on both --dry-run and real run
    const builderCaller: Caller = { kind: 'seat', name: 'builder-1', pane: 'pane-b1', session: 'alpha' };
    const dryRefuseCaller = testIo(fx1.root, builderCaller);
    expect(await runRename(['--team', 'gamma', '--dry-run'], dryRefuseCaller, { home, now: () => NOW })).toBe(1);
    const realRefuseCaller = testIo(fx1.root, builderCaller);
    expect(await runRename(['--team', 'gamma'], realRefuseCaller, { home, now: () => NOW })).toBe(1);
    expect(dryRefuseCaller.err).toBe(realRefuseCaller.err);

    // 2) Lead seat without dev mode is refused for team rename, and admitted when dev mode is active
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'alpha' };
    const leadNoDev = testIo(fx1.root, leadCaller);
    expect(await runRename(['--team', 'gamma', '--dry-run'], leadNoDev, { home, now: () => NOW })).toBe(1);
    const leadNoDevReal = testIo(fx1.root, leadCaller);
    expect(await runRename(['--team', 'gamma'], leadNoDevReal, { home, now: () => NOW })).toBe(1);
    expect(leadNoDev.err).toBe(leadNoDevReal.err);

    // 3) Colliding with an existing team name in the same entity ('beta') is refused identically on --dry-run and real run
    const dryCollide = testIo(fx1.root, owner);
    expect(await runRename(['--team', 'beta', '--dry-run'], dryCollide, { home, now: () => NOW })).toBe(1);
    const realCollide = testIo(fx1.root, owner);
    expect(await runRename(['--team', 'beta'], realCollide, { home, now: () => NOW })).toBe(1);
    expect(dryCollide.err).toBe(realCollide.err);

    // 4) Valid --dry-run exits 0, prints planned rename, and writes nothing
    const beforeYaml = readFileSync(fx1.file, 'utf8');
    const dryOk = testIo(fx1.root, owner);
    expect(await runRename(['--team', 'gamma', '--in-project', 'project-x', '--dry-run'], dryOk, { home, now: () => NOW })).toBe(0);
    expect(dryOk.out).toContain('alpha -> gamma (dry run)');
    expect(readFileSync(fx1.file, 'utf8')).toBe(beforeYaml);
    expect(getTeam(home, teamIdOf(fx1.root))?.project).toBe('alpha');

    // 5) Lead in dev mode can execute the rename
    const leadDev = testIo(fx1.root, leadCaller);
    leadDev.env.TEAMCLI_DEV_MODE = '1';
    expect(await runRename(['--team', 'gamma', '--in-project', 'project-x'], leadDev, { home, now: () => NOW }), `${leadDev.err}${leadDev.out}`).toBe(0);
    expect(getTeam(home, teamIdOf(fx1.root))?.project).toBe('gamma');
    expect(getTeam(home, teamIdOf(fx1.root))?.projectId).toBe('project-x');
  });

  test('6. works under registry source (team-config/<id>.json) without touching real ~/.config/team', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rename-reg-')));
    dirs.push(base);
    const home = join(base, 'home');
    const fx = createTeamInHome(
      base,
      home,
      'reg-repo',
      makeTeamYaml({ project: 'reg-old', entity: 'floor', session: 'reg-old' }),
    );
    intoRegistry(fx.root, home);

    const io = testIo(fx.root, owner);
    const code = await underRegistry(() =>
      runRename(['--team', 'reg-new', '--in-project', 'teamcli'], io, { home, now: () => NOW }),
    );
    expect(code, `${io.err}${io.out}`).toBe(0);
    const stored = storedTeam(fx.root, home);
    expect(stored?.edited_by).toBe('rename');
    expect(stored?.text).toContain('project: reg-new');
    expect(stored?.text).toContain('in_project: teamcli');
    expect(realRegistryTouched()).toBe(false);
  });

  test('7. entity create-grant does not admit team rename (non-lead or lead with dev mode off, or detached caller)', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rename-creategrant-')));
    dirs.push(base);
    const home = join(base, 'home');

    const fx = createTeamInHome(
      base,
      home,
      'cg-repo',
      makeTeamYaml({ project: 'cg-old', entity: 'floor', session: 'cg-old' }),
    );
    const teamId = teamIdOf(fx.root);
    const builderAgent = findAgent(home, { team: teamId, seat: 'builder-1' })!;
    const leadAgent = findAgent(home, { team: teamId, seat: 'lead' })!;

    const grantsFolder = join(home, '.config', 'team', 'grants');
    mkdirSync(grantsFolder, { recursive: true });
    writeFileSync(
      join(grantsFolder, 'cg-builder.json'),
      JSON.stringify({
        agent: builderAgent.id,
        paths: [base],
        expires: '2026-12-31T00:00:00.000Z',
      }),
    );
    writeFileSync(
      join(grantsFolder, 'cg-lead.json'),
      JSON.stringify({
        agent: leadAgent.id,
        paths: [base],
        expires: '2026-12-31T00:00:00.000Z',
      }),
    );
    writeFileSync(
      join(grantsFolder, 'cg-team.json'),
      JSON.stringify({
        team: teamId,
        paths: [base],
        expires: '2026-12-31T00:00:00.000Z',
      }),
    );

    // Non-lead with entity create-grant is refused (with or without dev mode)
    const builderCaller: Caller = { kind: 'seat', name: 'builder-1', pane: 'pane-b1', session: 'cg-old' };
    const builderIo = testIo(fx.root, builderCaller);
    expect(await runRename(['--team', 'cg-new'], builderIo, { home, now: () => NOW })).toBe(1);
    expect(builderIo.err).toContain('only the owner or `leads` (in development mode) renames a team');

    const builderDevIo = testIo(fx.root, builderCaller);
    builderDevIo.env.TEAMCLI_DEV_MODE = '1';
    expect(await runRename(['--team', 'cg-new'], builderDevIo, { home, now: () => NOW })).toBe(1);

    // Lead with entity create-grant but dev mode OFF is refused
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'cg-old' };
    const leadNoDevIo = testIo(fx.root, leadCaller);
    expect(await runRename(['--team', 'cg-new'], leadNoDevIo, { home, now: () => NOW })).toBe(1);
    expect(leadNoDevIo.err).toContain('only the owner (or `leads` in development mode) renames a team');

    // Detached caller with entity create-grant is refused
    const detachedIo = testIo(fx.root, { kind: 'owner-no-tty' });
    expect(await runRename(['--team', 'cg-new'], detachedIo, { home, now: () => NOW })).toBe(1);
    expect(getTeam(home, teamId)?.project).toBe('cg-old');
  });

  test('8. sendGrantFor / teamSpelled honours previousNames until & TEAM_RENAME_GRACE and never aliases a name another team holds', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-rename-grantgrace-')));
    dirs.push(base);
    const home = join(base, 'home');

    const senderFx = createTeamInHome(
      base,
      home,
      'sender-repo',
      makeTeamYaml({ project: 'sender-team', entity: 'other-entity', session: 'sender-team' }),
    );
    const marketingFx = createTeamInHome(
      base,
      home,
      'root-b',
      makeTeamYaml({ project: 'project-x', entity: 'floor', session: 'team-b' }),
    );
    const senderId = teamIdOf(senderFx.root);
    const marketingId = teamIdOf(marketingFx.root);

    // Standing send grant to builder-1@project-x
    expect(
      writeSendGrant(
        home,
        {
          name: 'to-project-x-builder',
          from: 'builder-1@sender-team',
          to: 'builder-1@project-x',
          expires: '2027-06-01T00:00:00.000Z',
        },
        { now: NOW },
      ).ok,
    ).toBe(true);

    // Lead in dev mode renames team B from `project-x` -> `team-b` (does not re-sign grant)
    const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'team-b' };
    const leadDevIo = testIo(marketingFx.root, leadCaller);
    leadDevIo.env.TEAMCLI_DEV_MODE = '1';
    expect(
      await runRename(['--team', 'team-b'], leadDevIo, { home, now: () => NOW }),
      `${leadDevIo.err}${leadDevIo.out}`,
    ).toBe(0);

    const grants = readSendGrants(home);
    expect(grants).toHaveLength(1);
    expect(grants[0]?.to).toBe('builder-1@project-x');

    const callerSide = { seat: 'builder-1', team: senderId };
    const marketingTarget = { seat: 'builder-1', team: marketingId };

    // 1) When no other team holds `project-x`, within the 30-day grace window, the grant admits marketingTarget
    const teamsNoConflict = readTeams(home);
    expect(sendGrantFor(callerSide, marketingTarget, grants, teamsNoConflict, NOW)).toEqual({
      name: 'to-project-x-builder',
    });

    // 2) After the 30-day `until` grace date expires, `teamSpelled` no longer admits via previousNames
    const afterGrace = new Date(NOW.getTime() + 31 * 86_400_000);
    expect(sendGrantFor(callerSide, marketingTarget, grants, teamsNoConflict, afterGrace)).toBeUndefined();

    // 3) When TEAM_RENAME_GRACE=off, `teamSpelled` refuses previousNames alias even before `until`
    const prevEnv = process.env.TEAM_RENAME_GRACE;
    process.env.TEAM_RENAME_GRACE = 'off';
    try {
      expect(sendGrantFor(callerSide, marketingTarget, grants, teamsNoConflict, NOW)).toBeUndefined();
    } finally {
      if (prevEnv === undefined) delete process.env.TEAM_RENAME_GRACE;
      else process.env.TEAM_RENAME_GRACE = prevEnv;
    }

    // 4) When another team holds `project: project-x` (two teams of one name), `builder-1@project-x`
    //    never aliases the renamed team B — it only matches the team that holds `project-x`.
    const productFx = createTeamInHome(
      base,
      home,
      'root-a',
      makeTeamYaml({ project: 'project-x', entity: 'floor', session: 'project-x' }),
    );
    const productId = teamIdOf(productFx.root);
    const productTarget = { seat: 'builder-1', team: productId };
    const teamsWithProduct = readTeams(home);

    expect(sendGrantFor(callerSide, marketingTarget, grants, teamsWithProduct, NOW)).toBeUndefined();
    expect(sendGrantFor(callerSide, productTarget, grants, teamsWithProduct, NOW)).toEqual({
      name: 'to-project-x-builder',
    });
  });
});

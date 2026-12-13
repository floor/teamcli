// Synthetic tests for general-grant new-team bootstrap (init, swap, add on a not-up team).
// No real key store, grant store, or team is read or touched.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generalDoor } from '../src/client/general-door.ts';
import { issueOwnerGeneralGrant, SCOPED_GRANT_REFUSAL } from '../src/client/general-grant.ts';
import { newClientKeyPair, writeClientKeyFiles } from '../src/client/records.ts';
import { actionRequestsFolder, approveTeamCreate, createTeamCreateRequest } from '../src/client/team-create.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runInit } from '../src/commands/init.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { readState } from '../src/state.ts';
import { seatStart } from '../src/worktree/place.ts';
import type { Io } from '../src/io.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { installKey } from '../src/store/keys.ts';
import { runPresetSwap } from '../src/swap/preset.ts';
import { gitEnv } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const TEST_KEY = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8'));
const NOW = new Date('2026-12-11T12:30:00.000Z');
const FUTURE = new Date('2027-01-11T12:30:00.000Z');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(process.cwd(), `.${prefix}`)));
  dirs.push(dir);
  return dir;
}

function makeIo(cwd: string, home: string, caller: Io['caller']): Io & { out: string; err: string } {
  let out = '';
  let err = '';
  return {
    get out() { return out; },
    get err() { return err; },
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    stdin: () => '',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    cwd,
    env: { HOME: home },
    caller,
  };
}

function initGitRepo(root: string): void {
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  writeFileSync(join(root, 'README.md'), 'demo\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, env: gitEnv() });
}

function writeEntities(home: string, entity: string, rootDir: string): void {
  const dir = join(home, '.config', 'team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'entities.yaml'), `${entity}:\n  root: ${rootDir}\n  roots:\n    - ${rootDir}\n`);
}

function makeAddSources(home: string, launched: string[]): AddSources {
  return {
    home,
    now: () => NOW,
    sessionState: () => 'absent',
    agents: () => [],
    workspaces: () => [],
    doctor: {
      onPath: () => '/usr/bin/fake',
      herdr: () => true,
      herdrVersion: () => '0.8.0',
      sessionRunning: () => false,
      version: () => '2.0.0',
      agents: () => [],
      running: () => [],
      now: () => NOW,
      home,
      loggedIn: () => true,
    } as never,
    launch: {
      startServer: () => { launched.push('startServer'); return true; },
      sessionUp: () => { launched.push('sessionUp'); return true; },
      createWorkspace: () => { launched.push('createWorkspace'); return { pane: 'pane-1', workspace: 'ws-1' }; },
      paneRun: () => { launched.push('paneRun'); return true; },
      typeLine: () => true,
      renameAgent: () => true,
      closeWorkspace: () => true,
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      agentList: () => [],
      workspaces: () => [],
      workspacePanes: () => [],
      seatStates: () => ({}),
      processInfo: () => null,
      classify: () => 'idle',
      paneText: () => '',
      foreground: () => [],
      pressEnter: () => true,
      sleep: async () => {},
      now: () => NOW.getTime(),
    } as never,
  };
}

function cardFiles(home: string): string[] {
  const folder = actionRequestsFolder(home);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((f) => f.endsWith('.json'));
}

describe('General grant new-team bootstrap (init, swap, add on a not-up team)', () => {
  test('wildcard general grant admits init (setting entity) and add --preset on a not-up team with no card and no partial launch', async () => {
    const base = makeDir('gg-new-team-');
    const home = join(base, 'home');
    const entityDir = join(base, 'acme-projects');
    const teamRoot = join(entityDir, 'newproj');
    initGitRepo(teamRoot);
    writeEntities(home, 'acme', entityDir);
    mkdirSync(home, { recursive: true });
    installKey(home, TEST_KEY);

    const pair = newClientKeyPair();
    const written = writeClientKeyFiles(join(home, '.config', 'team-client', 'main-orch'), pair);
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    const keyPath = written.keyPath;
    const issued = issueOwnerGeneralGrant(home, {
      clientId: 'main-orch',
      publicKey: pair.publicKey,
      entities: ['*'],
      ops: ['*'],
      mayIssue: false,
      expires: FUTURE,
    }, NOW);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    // 1. team init --general <grant> --key <key>: runs with no card and populates entity from declared roots.
    const initIo = makeIo(teamRoot, home, { kind: 'seat', name: 'orchestrator', pane: 'pane-1', session: 'acme' });
    const initCode = await runInit(
      ['--general', issued.path, '--key', keyPath],
      initIo,
      home,
      undefined,
      { loggedIn: () => true, now: () => NOW, registryHome: home },
    );
    expect(initCode, `${initIo.out}\n${initIo.err}`).toBe(0);
    expect(cardFiles(home)).toEqual([]);

    const loadedAfterInit = readTeamConfig(teamRoot, { home });
    expect(loadedAfterInit.ok).toBe(true);
    if (!loadedAfterInit.ok) return;
    expect(loadedAfterInit.team.entity).toBe('acme');

    // 2. team swap orchestrator antigravity on the not-up team via generalDoor: writes record, launches nothing.
    const swapDoor = generalDoor('swap', ['orchestrator', 'antigravity', '--general', issued.path, '--key', keyPath], makeIo(teamRoot, home, { kind: 'seat', name: 'orchestrator', pane: 'pane-1', session: 'acme' }), NOW);
    expect(swapDoor.kind).toBe('admitted');
    if (swapDoor.kind !== 'admitted') return;
    const swapIo = swapDoor.io as ReturnType<typeof makeIo>;
    const swapCode = await runPresetSwap(swapDoor.argv, swapIo, {
      home,
      now: () => NOW,
      sources: {
        sessionRunning: () => false,
        agents: () => null,
      } as never,
    });
    expect(swapCode, `${swapIo.out}\n${swapIo.err}`).toBe(0);
    const afterSwap = readTeamConfig(teamRoot, { home });
    expect(afterSwap.ok).toBe(true);
    if (!afterSwap.ok) return;
    const orchSeat = afterSwap.team.seats.find((s) => s.name === 'orchestrator');
    expect(orchSeat?.cli).toBe('antigravity');
    expect(orchSeat?.model).toBe('Gemini Neon');

    // 3. team add builder --preset grok-build on the not-up team via generalDoor: writes record, launches nothing, no card.
    const launched: string[] = [];
    const addDoor = generalDoor('add', ['builder', '--preset', 'grok-build', '--general', issued.path, '--key', keyPath], makeIo(teamRoot, home, { kind: 'seat', name: 'orchestrator', pane: 'pane-1', session: 'acme' }), NOW);
    expect(addDoor.kind).toBe('admitted');
    if (addDoor.kind !== 'admitted') return;
    const addIo = addDoor.io as ReturnType<typeof makeIo>;
    const addCode = await runAdd(addDoor.argv, addIo, makeAddSources(home, launched));
    expect(addCode, `${addIo.out}\n${addIo.err}`).toBe(0);
    expect(launched).toEqual([]);
    expect(cardFiles(home)).toEqual([]);

    const afterAdd = readTeamConfig(teamRoot, { home });
    expect(afterAdd.ok).toBe(true);
    if (!afterAdd.ok) return;
    const builderSeat = afterAdd.team.seats.find((s) => s.name === 'builder');
    expect(builderSeat?.cli).toBe('grok');
    expect(builderSeat?.launcher).toBe('grok-build');
  });

  test('round 2: non-lead --preset/--recipe gets its own worktree under entity worktrees, and --recipe cursor:<id> works with no donor', async () => {
    const base = makeDir('gg-round2-');
    const home = join(base, 'home');
    const entityDir = join(base, 'acme-projects');
    const teamRoot = join(entityDir, 'newproj');
    initGitRepo(teamRoot);
    writeEntities(home, 'acme', entityDir);
    mkdirSync(home, { recursive: true });
    installKey(home, TEST_KEY);

    const pair = newClientKeyPair();
    const written = writeClientKeyFiles(join(home, '.config', 'team-client', 'main-orch'), pair);
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    const keyPath = written.keyPath;
    const issued = issueOwnerGeneralGrant(home, {
      clientId: 'main-orch', publicKey: pair.publicKey, entities: ['*'], ops: ['*'], mayIssue: false, expires: FUTURE,
    }, NOW);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const caller = { kind: 'seat' as const, name: 'orchestrator', pane: 'pane-1', session: 'acme' };
    expect(await runInit(['--general', issued.path, '--key', keyPath], makeIo(teamRoot, home, caller), home, undefined, { loggedIn: () => true, now: () => NOW, registryHome: home })).toBe(0);

    // 1. team add builder --preset grok-build creates worktree at <worktrees>/newproj/builder and passes seatStart
    const launched1: string[] = [];
    const addGrokDoor = generalDoor('add', ['builder', '--preset', 'grok-build', '--general', issued.path, '--key', keyPath], makeIo(teamRoot, home, caller), NOW);
    expect(addGrokDoor.kind).toBe('admitted');
    if (addGrokDoor.kind !== 'admitted') return;
    expect(await runAdd(addGrokDoor.argv, addGrokDoor.io, makeAddSources(home, launched1))).toBe(0);
    expect(launched1).toEqual([]);

    const expectedGrokWt = join(entityDir, 'worktrees', 'newproj', 'builder');
    expect(existsSync(expectedGrokWt)).toBe(true);
    const loaded1 = readTeamConfig(teamRoot, { home });
    expect(loaded1.ok).toBe(true);
    if (!loaded1.ok) return;
    const grokSeat = loaded1.team.seats.find((s) => s.name === 'builder');
    expect(grokSeat?.cwd).toBe(relative(teamRoot, expectedGrokWt));
    const state1 = readState(join(teamRoot, '.agents')).sessions[loaded1.team.session];
    const grokStart = seatStart(loaded1.team, grokSeat!, teamRoot, home, undefined, undefined, state1);
    expect('problem' in grokStart ? grokStart.problem : null).toBeNull();

    // 2. Bare cursor:gpt refuses and prints accepted ids
    const badIo = makeIo(teamRoot, home, caller);
    const badDoor = generalDoor('add', ['builder-cursor', '--recipe', 'cursor:gpt', '--general', issued.path, '--key', keyPath], badIo, NOW);
    expect(badDoor.kind).toBe('admitted');
    if (badDoor.kind !== 'admitted') return;
    expect(await runAdd(badDoor.argv, badDoor.io, makeAddSources(home, []))).toBe(1);
    expect(badIo.err).toContain('gpt-5.6-sol-high');

    // 3. team add builder-cursor --recipe cursor:gpt-5.6-sol builds from cursor profile with no donor, creates worktree, passes seatStart
    const launched2: string[] = [];
    const addCursorIo = makeIo(teamRoot, home, caller);
    const addCursorDoor = generalDoor('add', ['builder-cursor', '--recipe', 'cursor:gpt-5.6-sol', '--general', issued.path, '--key', keyPath], addCursorIo, NOW);
    expect(addCursorDoor.kind).toBe('admitted');
    if (addCursorDoor.kind !== 'admitted') return;
    expect(await runAdd(addCursorDoor.argv, addCursorDoor.io, makeAddSources(home, launched2)), `${addCursorIo.out}\n${addCursorIo.err}`).toBe(0);
    expect(launched2).toEqual([]);

    const expectedCursorWt = join(entityDir, 'worktrees', 'newproj', 'builder-cursor');
    expect(existsSync(expectedCursorWt)).toBe(true);
    const loaded2 = readTeamConfig(teamRoot, { home });
    expect(loaded2.ok).toBe(true);
    if (!loaded2.ok) return;
    const cursorSeat = loaded2.team.seats.find((s) => s.name === 'builder-cursor');
    expect(cursorSeat?.cli).toBe('cursor');
    expect(cursorSeat?.vendor).toBe('openai');
    expect(cursorSeat?.model).toBe('GPT Sol');
    expect(cursorSeat?.version).toBe('5.6');
    expect(cursorSeat?.launch).toBe('cursor-agent --trust --force --sandbox disabled --model gpt-5.6-sol-high');
    expect(cursorSeat?.cwd).toBe(relative(teamRoot, expectedCursorWt));
    const state2 = readState(join(teamRoot, '.agents')).sessions[loaded2.team.session];
    const cursorStart = seatStart(loaded2.team, cursorSeat!, teamRoot, home, undefined, undefined, state2);
    expect('problem' in cursorStart ? cursorStart.problem : null).toBeNull();
  });

  test('round 3: roots-only entity resolves worktrees in dry-run (printing path/branch) and real run even under high load; entity with no worktrees names the setting', async () => {
    const base = makeDir('gg-round3-');
    const home = join(base, 'home');
    const entityDir = join(base, 'acme-projects');
    const teamRoot = join(entityDir, 'newproj');
    initGitRepo(teamRoot);
    // Only `roots:` list (no scalar `root:` or `worktrees:`)
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  roots:\n    - ${entityDir}\n`);
    installKey(home, TEST_KEY);

    const pair = newClientKeyPair();
    const written = writeClientKeyFiles(join(home, '.config', 'team-client', 'main-orch'), pair);
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    const keyPath = written.keyPath;
    const issued = issueOwnerGeneralGrant(home, {
      clientId: 'main-orch', publicKey: pair.publicKey, entities: ['*'], ops: ['*'], mayIssue: false, expires: FUTURE,
    }, NOW);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const caller = { kind: 'seat' as const, name: 'orchestrator', pane: 'pane-1', session: 'acme' };
    expect(await runInit(['--general', issued.path, '--key', keyPath], makeIo(teamRoot, home, caller), home, undefined, { loggedIn: () => true, now: () => NOW, registryHome: home })).toBe(0);

    const highLoadSources = (launched: string[]): AddSources => ({
      ...makeAddSources(home, launched),
      machine: () => ({ load: 60, cores: 10, memoryAvailableMb: 4096, memoryTotalMb: 16384 } as never),
    });

    // 1. Dry-run grok-build prints planned worktree path and branch, creates nothing
    const dryGrokIo = makeIo(teamRoot, home, caller);
    const dryGrokDoor = generalDoor('add', ['builder', '--preset', 'grok-build', '--dry-run', '--general', issued.path, '--key', keyPath], dryGrokIo, NOW);
    expect(dryGrokDoor.kind).toBe('admitted');
    if (dryGrokDoor.kind !== 'admitted') return;
    expect(await runAdd(dryGrokDoor.argv, dryGrokDoor.io, highLoadSources([])), `${dryGrokIo.out}\n${dryGrokIo.err}`).toBe(0);
    const expectedGrokWt = join(entityDir, 'worktrees', 'newproj', 'builder');
    expect(dryGrokIo.out).toContain(expectedGrokWt);
    expect(dryGrokIo.out).toContain('seat/newproj/builder');
    expect(existsSync(expectedGrokWt)).toBe(false);

    // 2. Dry-run cursor:gpt-5.6-sol prints planned worktree path and branch, creates nothing
    const dryCursorIo = makeIo(teamRoot, home, caller);
    const dryCursorDoor = generalDoor('add', ['builder-cursor', '--recipe', 'cursor:gpt-5.6-sol', '--dry-run', '--general', issued.path, '--key', keyPath], dryCursorIo, NOW);
    expect(dryCursorDoor.kind).toBe('admitted');
    if (dryCursorDoor.kind !== 'admitted') return;
    expect(await runAdd(dryCursorDoor.argv, dryCursorDoor.io, highLoadSources([])), `${dryCursorIo.out}\n${dryCursorIo.err}`).toBe(0);
    const expectedCursorWt = join(entityDir, 'worktrees', 'newproj', 'builder-cursor');
    expect(dryCursorIo.out).toContain(expectedCursorWt);
    expect(dryCursorIo.out).toContain('seat/newproj/builder-cursor');
    expect(existsSync(expectedCursorWt)).toBe(false);

    // 3. Real runs create both worktrees under high load
    const realGrokDoor = generalDoor('add', ['builder', '--preset', 'grok-build', '--general', issued.path, '--key', keyPath], makeIo(teamRoot, home, caller), NOW);
    expect(realGrokDoor.kind).toBe('admitted');
    if (realGrokDoor.kind !== 'admitted') return;
    expect(await runAdd(realGrokDoor.argv, realGrokDoor.io, highLoadSources([]))).toBe(0);
    expect(existsSync(expectedGrokWt)).toBe(true);

    const realCursorDoor = generalDoor('add', ['builder-cursor', '--recipe', 'cursor:gpt-5.6-sol', '--general', issued.path, '--key', keyPath], makeIo(teamRoot, home, caller), NOW);
    expect(realCursorDoor.kind).toBe('admitted');
    if (realCursorDoor.kind !== 'admitted') return;
    expect(await runAdd(realCursorDoor.argv, realCursorDoor.io, highLoadSources([]))).toBe(0);
    expect(existsSync(expectedCursorWt)).toBe(true);

    // 4. Entity with no worktrees/root/roots configured refuses naming the setting to set
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  name: Acme\n`);
    const noWtIo = makeIo(teamRoot, home, caller);
    const noWtDoor = generalDoor('add', ['builder-2', '--preset', 'grok-build', '--dry-run', '--general', issued.path, '--key', keyPath], noWtIo, NOW);
    expect(noWtDoor.kind).toBe('admitted');
    if (noWtDoor.kind !== 'admitted') return;
    expect(await runAdd(noWtDoor.argv, noWtDoor.io, highLoadSources([]))).toBe(1);
    expect(noWtIo.err).toContain('team config set --entity acme worktrees');
  });

  test('round 4: when session is running, worktree is created before seatStart; later failure names left-behind worktree and re-run reuses it', async () => {
    const base = makeDir('gg-round4-');
    const home = join(base, 'home');
    const entityDir = join(base, 'acme-projects');
    const teamRoot = join(entityDir, 'newproj');
    initGitRepo(teamRoot);
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  roots:\n    - ${entityDir}\n`);
    installKey(home, TEST_KEY);

    const pair = newClientKeyPair();
    const written = writeClientKeyFiles(join(home, '.config', 'team-client', 'main-orch'), pair);
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    const keyPath = written.keyPath;
    const issued = issueOwnerGeneralGrant(home, {
      clientId: 'main-orch', publicKey: pair.publicKey, entities: ['*'], ops: ['*'], mayIssue: false, expires: FUTURE,
    }, NOW);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const caller = { kind: 'seat' as const, name: 'orchestrator', pane: 'pane-1', session: 'acme' };
    expect(await runInit(['--general', issued.path, '--key', keyPath], makeIo(teamRoot, home, caller), home, undefined, { loggedIn: () => true, now: () => NOW, registryHome: home })).toBe(0);

    // 1. Session running, high load refuses AFTER worktree creation -> must NOT hit "needs an existing start folder",
    //    must create the worktree, and must report what was left behind.
    const expectedWt = join(entityDir, 'worktrees', 'newproj', 'builder');
    const failIo = makeIo(teamRoot, home, caller);
    const failDoor = generalDoor('add', ['builder', '--preset', 'grok-build', '--general', issued.path, '--key', keyPath], failIo, NOW);
    expect(failDoor.kind).toBe('admitted');
    if (failDoor.kind !== 'admitted') return;
    const failCode = await runAdd(failDoor.argv, failDoor.io, {
      ...makeAddSources(home, []),
      sessionState: () => 'running',
      seatBudget: () => ({ kind: 'refuse', why: 'synthetic budget limit' }),
    });
    expect(failCode).toBe(1);
    expect(failIo.err).not.toContain('needs an existing start folder');
    expect(existsSync(expectedWt)).toBe(true);
    expect(failIo.err).toContain(`worktree left at ${expectedWt} (branch seat/newproj/builder)`);

    // 2. Re-run with worktree already existing on disk -> reuses it cleanly without refusing
    const rerunIo = makeIo(teamRoot, home, caller);
    const rerunDoor = generalDoor('add', ['builder', '--preset', 'grok-build', '--general', issued.path, '--key', keyPath], rerunIo, NOW);
    expect(rerunDoor.kind).toBe('admitted');
    if (rerunDoor.kind !== 'admitted') return;
    const rerunCode = await runAdd(rerunDoor.argv, rerunDoor.io, {
      ...makeAddSources(home, []),
      sessionState: () => 'absent',
    });
    expect(rerunCode, `${rerunIo.out}\n${rerunIo.err}`).toBe(0);
    expect(existsSync(expectedWt)).toBe(true);
  });

  test('forged signature, wrong key, out-of-scope op, and entity-listed grant still refuse', async () => {
    const base = makeDir('gg-forged-');
    const home = join(base, 'home');
    const teamRoot = join(base, 'repo');
    initGitRepo(teamRoot);
    mkdirSync(home, { recursive: true });
    installKey(home, TEST_KEY);

    const pair = newClientKeyPair();
    const otherPair = newClientKeyPair();
    const w1 = writeClientKeyFiles(join(home, '.config', 'team-client', 'client-a'), pair);
    const w2 = writeClientKeyFiles(join(home, '.config', 'team-client', 'wrong'), otherPair);
    expect(w1.ok && w2.ok).toBe(true);
    if (!w1.ok || !w2.ok) return;
    const keyPath = w1.keyPath;
    const wrongKeyPath = w2.keyPath;

    // Valid wildcard grant
    const valid = issueOwnerGeneralGrant(home, {
      clientId: 'client-a', publicKey: pair.publicKey, entities: ['*'], ops: ['*'], mayIssue: false, expires: FUTURE,
    }, NOW);
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;

    // Forged signature copy
    const forgedPath = join(base, 'forged.json');
    const raw = JSON.parse(readFileSync(valid.path, 'utf8'));
    raw.signature = '0'.repeat(128);
    writeFileSync(forgedPath, JSON.stringify(raw, null, 2));

    // Out-of-scope op grant (status only)
    const statusOnly = issueOwnerGeneralGrant(home, {
      clientId: 'client-b', publicKey: pair.publicKey, entities: ['*'], ops: ['status'], mayIssue: false, expires: FUTURE,
    }, NOW);
    expect(statusOnly.ok).toBe(true);
    if (!statusOnly.ok) return;

    // Entity-listed grant (refused by narrow door)
    const scoped = issueOwnerGeneralGrant(home, {
      clientId: 'client-c', publicKey: pair.publicKey, entities: ['acme'], ops: ['*'], mayIssue: false, expires: FUTURE,
    }, NOW);
    expect(scoped.ok).toBe(true);
    if (!scoped.ok) return;

    const caller = { kind: 'seat' as const, name: 'orchestrator', pane: 'pane-1', session: 'acme' };
    // Forged signature refuses init and add
    const io1 = makeIo(teamRoot, home, caller);
    expect(await runInit(['--general', forgedPath, '--key', keyPath], io1, home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
    expect(generalDoor('add', ['builder', '--preset', 'grok-build', '--general', forgedPath, '--key', keyPath], makeIo(teamRoot, home, caller), NOW).kind).toBe('refused');

    // Wrong key refuses init and add
    const io2 = makeIo(teamRoot, home, caller);
    expect(await runInit(['--general', valid.path, '--key', wrongKeyPath], io2, home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
    expect(generalDoor('add', ['builder', '--preset', 'grok-build', '--general', valid.path, '--key', wrongKeyPath], makeIo(teamRoot, home, caller), NOW).kind).toBe('refused');

    // Out-of-scope op refuses init and add
    const io3 = makeIo(teamRoot, home, caller);
    expect(await runInit(['--general', statusOnly.path, '--key', keyPath], io3, home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
    expect(generalDoor('add', ['builder', '--preset', 'grok-build', '--general', statusOnly.path, '--key', keyPath], makeIo(teamRoot, home, caller), NOW).kind).toBe('refused');

    // Entity-listed grant refuses with SCOPED_GRANT_REFUSAL
    const scopedDoor = generalDoor('add', ['builder', '--preset', 'grok-build', '--general', scoped.path, '--key', keyPath], makeIo(teamRoot, home, caller), NOW);
    expect(scopedDoor.kind).toBe('target');
    if (scopedDoor.kind === 'target') expect(scopedDoor.why).toBe(SCOPED_GRANT_REFUSAL);
  });

  test('standing team-create always rule admits bare init without a card and prevents init --request from raising a card', async () => {
    const base = makeDir('gg-always-init-');
    const home = join(base, 'home');
    const entityDir = join(base, 'projects');
    const firstRepo = join(entityDir, 'first');
    const secondRepo = join(entityDir, 'second');
    initGitRepo(firstRepo);
    initGitRepo(secondRepo);
    writeEntities(home, 'acme', entityDir);

    const ownerStore = seatOwner(home);
    // Owner approves an always rule covering entityDir
    const req = createTeamCreateRequest(home, firstRepo, 'abc123', NOW, { requestedBy: 'seat orchestrator' });
    expect(req.ok).toBe(true);
    if (!req.ok) return;
    const ans = approveTeamCreate(home, req.record.request_id, 'always', ownerStore, NOW);
    expect(ans.ok).toBe(true);
    const cardsBefore = cardFiles(home).length;

    const caller = { kind: 'seat' as const, name: 'orchestrator', pane: 'pane-1', session: 'acme' };
    // init --request refuses without raising a new card because the standing always rule already admits it
    const reqIo = makeIo(secondRepo, home, caller);
    const reqCode = await runInit(['--request'], reqIo, home, undefined, { loggedIn: () => true, now: () => NOW, ownerSeatStore: ownerStore, present: false });
    expect(reqCode).toBe(1);
    expect(reqIo.err).toContain('run it without --request');
    expect(cardFiles(home).length).toBe(cardsBefore);

    // Bare team init succeeds with no card
    const bareIo = makeIo(secondRepo, home, caller);
    const bareCode = await runInit([], bareIo, home, undefined, { loggedIn: () => true, now: () => NOW, ownerSeatStore: ownerStore, registryHome: home });
    expect(bareCode, `${bareIo.out}\n${bareIo.err}`).toBe(0);
    expect(cardFiles(home).length).toBe(cardsBefore);
    const loaded = readTeamConfig(secondRepo, { home });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.team.entity).toBe('acme');
  });

  test('entity coordinator swaps preset and adds seat on a not-up sub-team; running session with unreadable agents still fails closed', async () => {
    const base = makeDir('gg-coord-not-up-');
    const home = join(base, 'home');
    const entityDir = join(base, 'acme-projects');
    const headRoot = join(entityDir, 'acme');
    const subRoot = join(entityDir, 'subproj');
    initGitRepo(headRoot);
    initGitRepo(subRoot);
    writeEntities(home, 'acme', entityDir);

    // Head team (project === entity === 'acme') with orchestrator 'lead' placed on pane-1
    mkdirSync(join(headRoot, '.agents'), { recursive: true });
    writeFileSync(join(headRoot, '.agents', 'team.yaml'), `format: 1
project: acme
entity: acme
operator: lead
workspace:
  mode: shared
seats:
  - role: orchestrator
    name: lead
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5
`);
    writeFileSync(join(headRoot, '.agents', 'team.state.json'), JSON.stringify({
      format: 1,
      sessions: { acme: { worktrees: {}, seats: { lead: { stage: 'ready', pane: 'pane-1', workspace: 'ws-1' } } } },
    }));
    upsertTeam(home, teamIdOf(headRoot), {
      root: headRoot, project: 'acme', session: 'acme', entity: 'acme',
      lobby: join(home, '.config', 'team', 'lobbies', 'acme'),
      lifecycle: 'running', roster: [],
    });

    // Sub-team (not up yet) with skeleton orchestrator
    mkdirSync(join(subRoot, '.agents'), { recursive: true });
    writeFileSync(join(subRoot, '.agents', 'team.yaml'), `format: 1
project: subproj
entity: acme
operator: orchestrator
workspace:
  mode: shared
seats:
  - role: orchestrator
    name: orchestrator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5
`);
    upsertTeam(home, teamIdOf(subRoot), {
      root: subRoot, project: 'subproj', session: 'subproj', entity: 'acme',
      lobby: join(home, '.config', 'team', 'lobbies', 'subproj'),
      lifecycle: 'defined', roster: [],
    });
    // Explicitly widen allowed-models so this test exercises the unreadable-agents and not-up swap/add paths.
    expect(writePolicySet(home, { level: 'entity', target: 'acme', name: 'allowed-models', value: '*' }, { now: NOW }).ok).toBe(true);

    const coordCaller = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };

    // 1. Running session with unreadable agents MUST still fail closed on swap
    const failSwapIo = makeIo(subRoot, home, coordCaller);
    const failSwapCode = await runPresetSwap(['orchestrator', 'antigravity'], failSwapIo, {
      home,
      now: () => NOW,
      sources: { sessionRunning: () => true, agents: () => null } as never,
    });
    expect(failSwapCode).toBe(1);
    expect(failSwapIo.err).toContain('running seat list');

    // 2. Not-up session: coordinator swaps orchestrator to antigravity -> writes record, launches nothing
    const swapIo = makeIo(subRoot, home, coordCaller);
    const swapCode = await runPresetSwap(['orchestrator', 'antigravity'], swapIo, {
      home,
      now: () => NOW,
      sources: { sessionRunning: () => false, agents: () => null } as never,
    });
    expect(swapCode, `${swapIo.out}\n${swapIo.err}`).toBe(0);
    const afterSwap = readTeamConfig(subRoot, { home });
    expect(afterSwap.ok).toBe(true);
    if (!afterSwap.ok) return;
    expect(afterSwap.team.seats.find((s) => s.name === 'orchestrator')?.cli).toBe('antigravity');

    // 3. Not-up session: coordinator adds builder --preset grok-build -> writes record, launches nothing
    const launched: string[] = [];
    const addIo = makeIo(subRoot, home, coordCaller);
    const addCode = await runAdd(['builder', '--preset', 'grok-build'], addIo, makeAddSources(home, launched));
    expect(addCode, `${addIo.out}\n${addIo.err}`).toBe(0);
    expect(launched).toEqual([]);
    const afterAdd = readTeamConfig(subRoot, { home });
    expect(afterAdd.ok).toBe(true);
    if (!afterAdd.ok) return;
    expect(afterAdd.team.seats.find((s) => s.name === 'builder')?.cli).toBe('grok');
  });
});

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { realSources as realAddSources, runAdd } from '../src/commands/add.ts';
import { realSources as realDownSources, runDown } from '../src/commands/down.ts';
import { runPolicy } from '../src/commands/policy.ts';
import { realSources as realRemoveSources, runRemove } from '../src/commands/remove.ts';
import { realSources as realRestartSources, runRestart } from '../src/commands/restart.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { setHerdrRun } from '../src/herdr.ts';
import { entityLifecyclePolicyOf, isEntityLifecyclePolicyKey } from '../src/policy/lifecycle.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { get as getProject, upsertProject } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { runPresetSwap } from '../src/swap/preset.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T08:00:00Z');
const ENTITY = 'north';
const MASON_SESSION = '33333333-2222-4333-8444-555555555555';
const MUTATING = new Set(['send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start', 'delete', 'rename', 'signal', 'run']);
const dirs: string[] = [];

const RELEASE_DEFAULTS = {
  coordinatorLeadManagement: 'on',
  seatSelfRestart: 'on',
  leadOrchestratorEdit: 'owner-or-coordinator',
  downGrantRequired: 'when-declared',
} as const;

const FAIL_CLOSED = {
  coordinatorLeadManagement: 'off',
  seatSelfRestart: 'off',
  leadOrchestratorEdit: 'owner-only',
  downGrantRequired: 'when-declared',
} as const;

beforeEach(() => {
  setHerdrRun((args) => {
    if (args.some((arg) => MUTATING.has(arg))) throw new Error('a live terminal host was called');
    if (args[0] === 'session' && args[1] === 'list') return { sessions: [] };
    if (args.includes('list')) return [];
    return [];
  });
});

afterEach(() => {
  setHerdrRun(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function initGit(root: string): void {
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
}

function quietMachine() {
  return {
    loadPerCore: 0.1,
    memoryFree: 50,
    diskFree: 100e9,
    swapTotal: null,
    swapFree: null,
    swapUsed: null,
    cpuIdle: 90,
  };
}

function removeSources(home: string) {
  return {
    ...realRemoveSources,
    home,
    now: () => NOW,
    sessionRunning: () => false,
    agents: () => [],
    screen: () => ({ kind: 'idle' as const }),
    status: () => 'idle',
    foreground: () => [],
  };
}

function addSources(home: string) {
  return {
    ...realAddSources,
    home,
    now: () => NOW,
    sessionState: () => 'absent' as const,
    agents: () => [],
    workspaces: () => [],
    machine: () => quietMachine(),
    doctor: {
      ...realAddSources.doctor,
      home,
      loggedIn: () => true,
      onPath: () => true,
      version: () => 'claude 1.0.0',
    },
  };
}

function makeWorld(opts?: { grant?: boolean }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lifecycle-ind-')));
  dirs.push(base);
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const headRoot = join(base, 'north');
  const subRoot = join(base, 'north-lab');
  initGit(headRoot);
  initGit(subRoot);
  writeFileSync(join(headRoot, '.agents', 'team.yaml'), `format: 1
entity: ${ENTITY}
project: ${ENTITY}
session: ${ENTITY}
coordinator: chief
operator: chief
lobby: ${lobby}
trust:
  - ${lobby}
  - ${headRoot}
workspace:
  mode: shared
seats:
  - name: chief
    role: orchestrator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
`);
  updateState(join(headRoot, '.agents'), (s) => {
    const sess = (s.sessions[ENTITY] ??= emptySession());
    sess.seats.chief = { stage: 'ready', pane: 'pane-chief', workspace: 'ws-chief' };
  });
  upsertTeam(home, teamIdOf(headRoot), {
    root: headRoot,
    entity: ENTITY,
    project: ENTITY,
    session: ENTITY,
    lobby,
  });
  const grant = opts?.grant
    ? `grant:\n  session: north-lab\n  seat: guide\n  scope:\n    - down\n`
    : '';
  writeFileSync(join(subRoot, '.agents', 'team.yaml'), `format: 1
entity: ${ENTITY}
project: north-lab
session: north-lab
coordinator: guide
operator: clerk
${grant}lobby: ${lobby}
trust:
  - ${lobby}
  - ${subRoot}
workspace:
  mode: shared
seats:
  - name: guide
    role: orchestrator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: clerk
    role: operator
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: mason
    role: builder
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
`);
  updateState(join(subRoot, '.agents'), (s) => {
    const sess = (s.sessions['north-lab'] ??= emptySession());
    sess.seats.guide = {
      stage: 'ready', pane: 'pane-guide', workspace: 'ws-guide',
      agent_session: '11111111-2222-4333-8444-555555555555',
      launched: { shell: 100, cli: [200] },
    };
    sess.seats.clerk = {
      stage: 'ready', pane: 'pane-clerk', workspace: 'ws-clerk',
      agent_session: '22222222-2222-4333-8444-555555555555',
      launched: { shell: 101, cli: [201] },
    };
    sess.seats.mason = {
      stage: 'ready', pane: 'pane-mason', workspace: 'ws-mason',
      agent_session: MASON_SESSION,
      launched: { shell: 102, cli: [202] },
    };
  });
  upsertTeam(home, teamIdOf(subRoot), {
    root: subRoot,
    entity: ENTITY,
    project: 'north-lab',
    session: 'north-lab',
    lobby,
  });
  const chief: Caller = { kind: 'seat', name: 'chief', pane: 'pane-chief', session: ENTITY };
  const guide: Caller = { kind: 'seat', name: 'guide', pane: 'pane-guide', session: 'north-lab' };
  const mason: Caller = { kind: 'seat', name: 'mason', pane: 'pane-mason', session: 'north-lab' };
  return { home, headRoot, subRoot, chief, guide, mason };
}

function setEntity(home: string, name: string, value: string): void {
  const wrote = writePolicySet(home, { level: 'entity', target: ENTITY, name, value }, { now: NOW });
  if (!wrote.ok) throw new Error(wrote.why);
}

function policyOf(home: string, root: string) {
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(loaded.issues?.map((issue) => issue.message).join('; ') || 'team load failed');
  return entityLifecyclePolicyOf(home, root, NOW, loaded.team);
}

function bindProject(home: string, root: string, id: string, title: string): void {
  upsertProject(home, id, { name: title, entity: ENTITY });
  upsertTeam(home, teamIdOf(root), { projectId: id, projects: [id] });
}

function tamperProjectPolicy(home: string, id: string): void {
  const wrote = writePolicySet(home, { level: 'project', target: id, name: 'dev-mode', value: 'off' }, { now: NOW });
  if (!wrote.ok) throw new Error(wrote.why);
  const proj = getProject(home, id);
  const entry = proj?.policies?.['dev-mode'] as { signature?: string } | undefined;
  if (!entry || typeof entry.signature !== 'string') throw new Error('missing project policy signature');
  const tail = entry.signature.endsWith('aa') ? 'bb' : 'aa';
  upsertProject(home, id, {
    policies: { ...proj!.policies, 'dev-mode': { ...entry, signature: entry.signature.slice(0, -2) + tail } },
  });
}

describe('entity lifecycle policy release defaults', () => {
  test('an unset chain reads the four release defaults, and only those keys are the owner-only lifecycle set', () => {
    const w = makeWorld();
    expect(policyOf(w.home, w.subRoot)).toEqual(RELEASE_DEFAULTS);
    for (const key of ['coordinator-lead-management', 'seat-self-restart', 'lead-orchestrator-edit', 'down-grant-required']) {
      expect(isEntityLifecyclePolicyKey(key)).toBe(true);
      expect(isEntityLifecyclePolicyKey(` ${key} `)).toBe(true);
    }
    expect(isEntityLifecyclePolicyKey('dev-mode')).toBe(false);
    expect(isEntityLifecyclePolicyKey('leads.authority')).toBe(false);
  });

  test('by default the entity coordinator swaps and starts a declared lead and operator, and the lead cannot start its own orchestrator seat', async () => {
    const w = makeWorld();
    const sources = removeSources(w.home);
    const keepGuide = testIo(w.subRoot, w.chief);
    expect(await runRemove(['guide', '--keep', '--dry-run'], keepGuide, sources), `${keepGuide.out}\n${keepGuide.err}`).toBe(0);
    const keepClerk = testIo(w.subRoot, w.chief);
    expect(await runRemove(['clerk', '--keep', '--dry-run'], keepClerk, sources), `${keepClerk.out}\n${keepClerk.err}`).toBe(0);
    const preset = testIo(w.subRoot, w.chief);
    expect(await runPresetSwap(['guide', 'claude-code', '--dry-run'], preset, { home: w.home, now: () => NOW }), `${preset.out}\n${preset.err}`).toBe(0);
    const adding = addSources(w.home);
    const addGuide = testIo(w.subRoot, w.chief);
    expect(await runAdd(['guide', '--dry-run'], addGuide, adding), `${addGuide.out}\n${addGuide.err}`).toBe(0);
    const addClerk = testIo(w.subRoot, w.chief);
    expect(await runAdd(['clerk', '--dry-run'], addClerk, adding), `${addClerk.out}\n${addClerk.err}`).toBe(0);
    const self = testIo(w.subRoot, w.guide);
    expect(await runAdd(['guide', '--dry-run'], self, adding), `${self.out}\n${self.err}`).toBe(1);
  });

  test('coordinator-lead-management off refuses the coordinator remove, swap, preset swap, and add of a lead seat', async () => {
    const w = makeWorld();
    setEntity(w.home, 'coordinator-lead-management', 'off');
    expect(policyOf(w.home, w.subRoot).coordinatorLeadManagement).toBe('off');
    const sources = removeSources(w.home);
    const removed = testIo(w.subRoot, w.chief);
    expect(await runRemove(['clerk', '--dry-run'], removed, sources), `${removed.out}\n${removed.err}`).toBe(1);
    const swapped = testIo(w.subRoot, w.chief);
    expect(await runRemove(['clerk', '--keep', '--dry-run'], swapped, sources), `${swapped.out}\n${swapped.err}`).toBe(1);
    const preset = testIo(w.subRoot, w.chief);
    expect(await runPresetSwap(['clerk', 'claude-code', '--dry-run'], preset, { home: w.home, now: () => NOW }), `${preset.out}\n${preset.err}`).toBe(1);
    const added = testIo(w.subRoot, w.chief);
    expect(await runAdd(['guide', '--dry-run'], added, addSources(w.home)), `${added.out}\n${added.err}`).toBe(1);
  });

  test('seat-self-restart defaults on and queues the seat, and off refuses before anything is signalled', async () => {
    const w = makeWorld();
    const restartSources = {
      ...realRestartSources,
      home: w.home,
      now: () => NOW,
      sessionRunning: () => true,
      sessionState: () => 'running' as const,
      agents: () => [{
        name: 'mason', agent: 'claude', pane: 'pane-mason', workspace: 'ws-mason',
        status: 'idle', cwd: w.subRoot, session: MASON_SESSION,
      }],
      screen: () => ({ kind: 'idle' as const }),
      screenText: () => '',
      status: () => 'idle',
      foreground: () => ['claude'],
    };
    const queued = testIo(w.subRoot, w.mason);
    expect(await runRestart(['mason', '--self'], queued, restartSources), `${queued.out}\n${queued.err}`).toBe(0);
    expect(queued.out).toContain('restart queued');
    setEntity(w.home, 'seat-self-restart', 'off');
    const refused = testIo(w.subRoot, w.mason);
    expect(await runRestart(['mason', '--self'], refused, restartSources), `${refused.out}\n${refused.err}`).toBe(1);
    expect(refused.err).toContain('seat-self-restart');
  });

  test('the lead cannot edit its orchestrator seat by default, and owner-only also refuses the coordinator there while an operator swap stays admitted', async () => {
    const w = makeWorld();
    const sources = removeSources(w.home);
    const leadRemove = testIo(w.subRoot, w.guide);
    expect(await runRemove(['guide', '--dry-run'], leadRemove, sources), `${leadRemove.out}\n${leadRemove.err}`).toBe(1);
    const leadAdd = testIo(w.subRoot, w.guide);
    expect(await runAdd(['guide', '--preset', 'claude-code', '--dry-run'], leadAdd, addSources(w.home)), `${leadAdd.out}\n${leadAdd.err}`).toBe(1);
    setEntity(w.home, 'lead-orchestrator-edit', 'owner-only');
    const coordRemove = testIo(w.subRoot, w.chief);
    expect(await runRemove(['guide', '--dry-run'], coordRemove, sources), `${coordRemove.out}\n${coordRemove.err}`).toBe(1);
    const coordPreset = testIo(w.subRoot, w.chief);
    expect(await runPresetSwap(['guide', 'claude-code', '--dry-run'], coordPreset, { home: w.home, now: () => NOW }), `${coordPreset.out}\n${coordPreset.err}`).toBe(1);
    const operatorSwap = testIo(w.subRoot, w.chief);
    expect(await runRemove(['clerk', '--keep', '--dry-run'], operatorSwap, sources), `${operatorSwap.out}\n${operatorSwap.err}`).toBe(0);
  });

  test('down-grant-required defaults to asking the grant gate when the file declares one, and off does not ask', async () => {
    const w = makeWorld({ grant: true });
    let asked = 0;
    const sources = {
      ...realDownSources,
      home: w.home,
      now: () => NOW,
      sessionRunning: () => false,
      agents: () => [],
      screen: () => ({ kind: 'idle' as const }),
      status: () => 'idle',
      grantGate: () => {
        asked += 1;
        return { kind: 'refused' as const, id: 'grant.approval' as const, text: 'synthetic grant refusal' };
      },
    };
    const askedIo = testIo(w.subRoot, w.guide);
    expect(await runDown(['--dry-run'], askedIo, sources), `${askedIo.out}\n${askedIo.err}`).toBe(1);
    expect(asked).toBe(1);
    expect(`${askedIo.out}\n${askedIo.err}`).toContain('synthetic grant refusal');
    setEntity(w.home, 'down-grant-required', 'off');
    asked = 0;
    const skipped = testIo(w.subRoot, w.guide);
    expect(await runDown(['--dry-run'], skipped, sources), `${skipped.out}\n${skipped.err}`).toBe(0);
    expect(asked).toBe(0);
  });

  test('dev mode, from the environment or a signed entity policy, does not lift set or unset of the four keys', async () => {
    const w = makeWorld();
    setEntity(w.home, 'coordinator-lead-management', 'off');
    setEntity(w.home, 'seat-self-restart', 'off');
    setEntity(w.home, 'lead-orchestrator-edit', 'owner-only');
    setEntity(w.home, 'down-grant-required', 'when-declared');
    const keys = [
      ['coordinator-lead-management', 'on'],
      ['seat-self-restart', 'on'],
      ['lead-orchestrator-edit', 'owner-or-coordinator'],
      ['down-grant-required', 'off'],
    ] as const;
    const callers = [
      [w.headRoot, w.chief],
      [w.subRoot, w.guide],
    ] as const;
    for (const [cwd, caller] of callers) {
      for (const [key, value] of keys) {
        const setIo = testIo(cwd, caller);
        setIo.env = { ...setIo.env, TEAMCLI_DEV_MODE: '1' };
        expect(await runPolicy(['set', 'entity', key, value, '--entity', ENTITY], setIo, { home: w.home, now: () => NOW }), `${key} set\n${setIo.err}`).toBe(1);
        expect(setIo.err).toContain('only the owner');
        const unsetIo = testIo(cwd, caller);
        unsetIo.env = { ...unsetIo.env, TEAMCLI_DEV_MODE: '1' };
        expect(await runPolicy(['unset', 'entity', key, '--entity', ENTITY], unsetIo, { home: w.home, now: () => NOW }), `${key} unset\n${unsetIo.err}`).toBe(1);
        expect(unsetIo.err).toContain('only the owner');
      }
    }
    setEntity(w.home, 'dev-mode', 'on');
    for (const [cwd, caller] of callers) {
      for (const [key, value] of keys) {
        const setIo = testIo(cwd, caller);
        expect(await runPolicy(['set', 'entity', key, value, '--entity', ENTITY], setIo, { home: w.home, now: () => NOW }), `${key} signed\n${setIo.err}`).toBe(1);
        expect(setIo.err).toContain('only the owner');
        const unsetIo = testIo(cwd, caller);
        expect(await runPolicy(['unset', 'entity', key, '--entity', ENTITY], unsetIo, { home: w.home, now: () => NOW }), `${key} signed unset\n${unsetIo.err}`).toBe(1);
        expect(unsetIo.err).toContain('only the owner');
      }
    }
    expect(policyOf(w.home, w.subRoot)).toEqual(FAIL_CLOSED);
  });

  test('the owner can change one lifecycle key, and a placed seat still cannot', async () => {
    const w = makeWorld();
    setEntity(w.home, 'seat-self-restart', 'off');
    const owner = testIo(w.headRoot, { kind: 'owner' });
    expect(await runPolicy(['set', 'entity', 'seat-self-restart', 'on', '--entity', ENTITY], owner, { home: w.home, now: () => NOW }), `${owner.out}\n${owner.err}`).toBe(0);
    expect(policyOf(w.home, w.subRoot).seatSelfRestart).toBe('on');
    const seat = testIo(w.headRoot, w.chief);
    seat.env = { ...seat.env, TEAMCLI_DEV_MODE: '1' };
    expect(await runPolicy(['set', 'entity', 'seat-self-restart', 'off', '--entity', ENTITY], seat, { home: w.home, now: () => NOW }), seat.err).toBe(1);
    expect(policyOf(w.home, w.subRoot).seatSelfRestart).toBe('on');
  });

  test('a tampered policy on the target project fails closed, and a tampered policy on another project does not', async () => {
    const broken = makeWorld();
    bindProject(broken.home, broken.subRoot, 'widgets', 'Widgets');
    setEntity(broken.home, 'coordinator-lead-management', 'on');
    tamperProjectPolicy(broken.home, 'widgets');
    expect(policyOf(broken.home, broken.subRoot)).toEqual(FAIL_CLOSED);
    const refused = testIo(broken.subRoot, broken.chief);
    expect(await runRemove(['guide', '--keep', '--dry-run'], refused, removeSources(broken.home)), `${refused.out}\n${refused.err}`).toBe(1);

    const other = makeWorld();
    bindProject(other.home, other.subRoot, 'widgets', 'Widgets');
    upsertProject(other.home, 'gadgets', { name: 'Gadgets', entity: ENTITY });
    tamperProjectPolicy(other.home, 'gadgets');
    setEntity(other.home, 'coordinator-lead-management', 'on');
    expect(policyOf(other.home, other.subRoot).coordinatorLeadManagement).toBe('on');
    const admitted = testIo(other.subRoot, other.chief);
    expect(await runRemove(['guide', '--keep', '--dry-run'], admitted, removeSources(other.home)), `${admitted.out}\n${admitted.err}`).toBe(0);
  });
});

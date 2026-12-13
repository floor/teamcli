import { afterEach, describe, expect, test } from 'bun:test';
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
import { entityLifecyclePolicyOf } from '../src/policy/lifecycle.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { get as getProject, upsertProject } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { runPresetSwap } from '../src/swap/preset.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T07:00:00Z');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function initGit(root: string): void {
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
}

function makeWorld(opts?: { withDownGrant?: boolean }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'entity-lc-pol-')));
  dirs.push(base);
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(lobby, { recursive: true, mode: 0o700 });

  const headRoot = join(base, 'acme');
  initGit(headRoot);
  writeFileSync(join(headRoot, '.agents', 'team.yaml'), `format: 1
entity: acme
project: acme
session: acme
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
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.chief = { stage: 'ready', pane: 'pane-chief', workspace: 'ws-chief' };
  });
  upsertTeam(home, teamIdOf(headRoot), {
    root: headRoot,
    entity: 'acme',
    project: 'acme',
    session: 'acme',
    lobby,
  });

  const subRoot = join(base, 'acme-sub');
  initGit(subRoot);
  const grantBlock = opts?.withDownGrant
    ? `grant:\n  session: acme-sub\n  seat: lead\n  scope:\n    - down\n`
    : '';
  writeFileSync(join(subRoot, '.agents', 'team.yaml'), `format: 1
entity: acme
project: acme-sub
session: acme-sub
coordinator: lead
operator: op
${grantBlock}lobby: ${lobby}
trust:
  - ${lobby}
  - ${subRoot}
workspace:
  mode: shared
seats:
  - name: lead
    role: orchestrator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude --model claude-sonnet-4-6
  - name: op
    role: operator
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude --model claude-sonnet-4-6
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude --model claude-sonnet-4-6
`);
  updateState(join(subRoot, '.agents'), (s) => {
    const sess = (s.sessions['acme-sub'] ??= emptySession());
    sess.seats.lead = {
      stage: 'ready',
      pane: 'pane-lead',
      workspace: 'ws-lead',
      agent_session: '11111111-2222-4333-8444-555555555555',
      launched: { shell: 100, cli: [200] },
    };
    sess.seats.op = {
      stage: 'ready',
      pane: 'pane-op',
      workspace: 'ws-op',
      agent_session: '22222222-2222-4333-8444-555555555555',
      launched: { shell: 101, cli: [201] },
    };
    sess.seats.worker = {
      stage: 'ready',
      pane: 'pane-worker',
      workspace: 'ws-worker',
      agent_session: '33333333-2222-4333-8444-555555555555',
      launched: { shell: 102, cli: [202] },
    };
  });
  upsertTeam(home, teamIdOf(subRoot), {
    root: subRoot,
    entity: 'acme',
    project: 'acme-sub',
    session: 'acme-sub',
    lobby,
  });

  const coordCaller: Caller = { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' };
  const leadCaller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme-sub' };
  const workerCaller: Caller = { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme-sub' };

  return { home, headRoot, subRoot, coordCaller, leadCaller, workerCaller };
}

function setEntityPolicy(home: string, name: string, value: string): void {
  const res = writePolicySet(home, { level: 'entity', target: 'acme', name, value }, { now: NOW });
  if (!res.ok) throw new Error(res.why);
}

describe('entity lifecycle policy defaults and narrow overrides', () => {
  test('default (unset): coordinator swaps a sub-team lead seat (remove --keep + plain add), and preset-swaps orchestrator/operator', async () => {
    const w = makeWorld();
    const removeSources = {
      ...realRemoveSources,
      home: w.home,
      now: () => NOW,
      sessionRunning: () => false,
      agents: () => [],
      screen: () => ({ kind: 'idle' as const }),
      status: () => 'idle',
      foreground: () => [],
    };

    const swapOrchIo = testIo(w.subRoot, w.coordCaller);
    const swapOrchCode = await runRemove(['lead', '--keep', '--dry-run'], swapOrchIo, removeSources);
    expect(swapOrchCode, `${swapOrchIo.out}\n${swapOrchIo.err}`).toBe(0);

    const swapOpIo = testIo(w.subRoot, w.coordCaller);
    const swapOpCode = await runRemove(['op', '--keep', '--dry-run'], swapOpIo, removeSources);
    expect(swapOpCode, `${swapOpIo.out}\n${swapOpIo.err}`).toBe(0);

    const presetIo = testIo(w.subRoot, w.coordCaller);
    const presetCode = await runPresetSwap(['lead', 'claude-code', '--dry-run'], presetIo, { home: w.home, now: () => NOW });
    expect(presetCode, `${presetIo.out}\n${presetIo.err}`).toBe(0);

    // Second half of the swap: coordinator starts the declared lead/operator seat again with plain `add`.
    const addSources = {
      ...realAddSources,
      home: w.home,
      now: () => NOW,
      sessionState: () => 'absent' as const,
      agents: () => [],
      workspaces: () => [],
      machine: () => ({
        loadPerCore: 0.1,
        memoryFree: 50,
        diskFree: 100e9,
        swapTotal: null,
        swapFree: null,
        swapUsed: null,
        cpuIdle: 90,
      }),
    };
    const addLeadIo = testIo(w.subRoot, w.coordCaller);
    const addLeadCode = await runAdd(['lead', '--dry-run'], addLeadIo, addSources);
    expect(addLeadCode, `${addLeadIo.out}\n${addLeadIo.err}`).toBe(0);

    const addOpIo = testIo(w.subRoot, w.coordCaller);
    const addOpCode = await runAdd(['op', '--dry-run'], addOpIo, addSources);
    expect(addOpCode, `${addOpIo.out}\n${addOpIo.err}`).toBe(0);

    // A lead still cannot start/change its own orchestrator seat.
    const selfAddIo = testIo(w.subRoot, w.leadCaller);
    expect(await runAdd(['lead', '--dry-run'], selfAddIo, addSources)).toBe(1);
  });

  test('narrowed coordinator-lead-management=off refuses coordinator remove/swap/preset-swap of lead seats', async () => {
    const w = makeWorld();
    setEntityPolicy(w.home, 'coordinator-lead-management', 'off');
    const removeSources = {
      ...realRemoveSources,
      home: w.home,
      now: () => NOW,
      sessionRunning: () => false,
      agents: () => [],
      screen: () => ({ kind: 'idle' as const }),
      status: () => 'idle',
      foreground: () => [],
    };

    const rmIo = testIo(w.subRoot, w.coordCaller);
    expect(await runRemove(['op', '--dry-run'], rmIo, removeSources)).toBe(1);

    const swapIo = testIo(w.subRoot, w.coordCaller);
    expect(await runRemove(['op', '--keep', '--dry-run'], swapIo, removeSources)).toBe(1);

    const presetIo = testIo(w.subRoot, w.coordCaller);
    expect(await runPresetSwap(['op', 'claude-code', '--dry-run'], presetIo, { home: w.home, now: () => NOW })).toBe(1);

    const addIo = testIo(w.subRoot, w.coordCaller);
    expect(await runAdd(['lead', '--dry-run'], addIo, {
      ...realAddSources,
      home: w.home,
      now: () => NOW,
      sessionState: () => 'absent' as const,
      agents: () => [],
      workspaces: () => [],
      machine: () => ({
        loadPerCore: 0.1,
        memoryFree: 50,
        diskFree: 100e9,
        swapTotal: null,
        swapFree: null,
        swapUsed: null,
        cpuIdle: 90,
      }),
    })).toBe(1);
  });

  test('default (unset): seat-self-restart=on admits --self; narrowed off refuses --self', async () => {
    const w = makeWorld();
    const restartSources = {
      ...realRestartSources,
      home: w.home,
      now: () => NOW,
      sessionRunning: () => true,
      sessionState: () => 'running' as const,
      agents: () => [{ name: 'worker', agent: 'claude', pane: 'pane-worker', workspace: 'ws-worker', status: 'idle', cwd: w.subRoot, session: '33333333-2222-4333-8444-555555555555' }],
      screen: () => ({ kind: 'idle' as const }),
      screenText: () => '',
      status: () => 'idle',
      foreground: () => ['claude'],
    };

    const okIo = testIo(w.subRoot, w.workerCaller);
    const okCode = await runRestart(['worker', '--self'], okIo, restartSources);
    expect(okCode, `${okIo.out}\n${okIo.err}`).toBe(0);

    setEntityPolicy(w.home, 'seat-self-restart', 'off');
    const offIo = testIo(w.subRoot, w.workerCaller);
    const offCode = await runRestart(['worker', '--self'], offIo, restartSources);
    expect(offCode).toBe(1);
    expect(offIo.err).toContain('seat-self-restart');
  });

  test('lead editing/removing its own orchestrator seat is refused under default; lead-orchestrator-edit=owner-only also refuses coordinator on orchestrator', async () => {
    const w = makeWorld();
    const removeSources = {
      ...realRemoveSources,
      home: w.home,
      now: () => NOW,
      sessionRunning: () => false,
      agents: () => [],
      screen: () => ({ kind: 'idle' as const }),
      status: () => 'idle',
      foreground: () => [],
    };

    // Sub-team lead refused on removing or adding its own orchestrator seat
    const leadRmIo = testIo(w.subRoot, w.leadCaller);
    expect(await runRemove(['lead', '--dry-run'], leadRmIo, removeSources)).toBe(1);

    const leadAddIo = testIo(w.subRoot, w.leadCaller);
    expect(await runAdd(['lead', '--preset', 'claude-code', '--dry-run'], leadAddIo, { ...realAddSources, home: w.home, now: () => NOW })).toBe(1);

    // Narrow to owner-only: coordinator is also refused on orchestrator (but still admitted on operator)
    setEntityPolicy(w.home, 'lead-orchestrator-edit', 'owner-only');

    const coordRmOrchIo = testIo(w.subRoot, w.coordCaller);
    expect(await runRemove(['lead', '--dry-run'], coordRmOrchIo, removeSources)).toBe(1);

    const coordPresetOrchIo = testIo(w.subRoot, w.coordCaller);
    expect(await runPresetSwap(['lead', 'claude-code', '--dry-run'], coordPresetOrchIo, { home: w.home, now: () => NOW })).toBe(1);

    const coordRmOpIo = testIo(w.subRoot, w.coordCaller);
    expect(await runRemove(['op', '--keep', '--dry-run'], coordRmOpIo, removeSources)).toBe(0);
  });

  test('default (unset): down-grant-required=when-declared asks grantGate when team file declares grant; off skips grantGate', async () => {
    const w = makeWorld({ withDownGrant: true });
    let grantAsked = 0;
    const downSources = {
      ...realDownSources,
      home: w.home,
      now: () => NOW,
      sessionRunning: () => false,
      agents: () => [],
      screen: () => ({ kind: 'idle' as const }),
      status: () => 'idle',
      grantGate: () => {
        grantAsked += 1;
        return { kind: 'refused' as const, id: 'grant.approval' as const, text: 'synthetic grant refusal' };
      },
    };

    const defaultIo = testIo(w.subRoot, w.leadCaller);
    const defaultCode = await runDown(['--dry-run'], defaultIo, downSources);
    expect(defaultCode).toBe(1);
    expect(grantAsked).toBe(1);

    setEntityPolicy(w.home, 'down-grant-required', 'off');
    grantAsked = 0;
    const offIo = testIo(w.subRoot, w.leadCaller);
    const offCode = await runDown(['--dry-run'], offIo, downSources);
    expect(offCode, `${offIo.out}\n${offIo.err}`).toBe(0);
    expect(grantAsked).toBe(0);
  });

  test('changing or unsetting any of the four keys is owner-only even with dev mode on (env and signed policy)', async () => {
    const w = makeWorld();
    // Pre-populate restrictive values so we can verify both set and unset leave them unchanged.
    setEntityPolicy(w.home, 'coordinator-lead-management', 'off');
    setEntityPolicy(w.home, 'seat-self-restart', 'off');
    setEntityPolicy(w.home, 'lead-orchestrator-edit', 'owner-only');
    setEntityPolicy(w.home, 'down-grant-required', 'when-declared');

    const keys = [
      ['coordinator-lead-management', 'on'],
      ['seat-self-restart', 'on'],
      ['lead-orchestrator-edit', 'owner-or-coordinator'],
      ['down-grant-required', 'off'],
    ] as const;

    // 1. Env fallback: TEAMCLI_DEV_MODE=1 for placed coordinator and placed lead.
    for (const [cwd, caller] of [
      [w.headRoot, w.coordCaller],
      [w.subRoot, w.leadCaller],
    ] as const) {
      for (const [key, val] of keys) {
        const setIo = testIo(cwd, caller);
        setIo.env = { ...setIo.env, TEAMCLI_DEV_MODE: '1' };
        expect(await runPolicy(['set', 'entity', key, val, '--entity', 'acme'], setIo, { home: w.home, now: () => NOW })).toBe(1);

        const unsetIo = testIo(cwd, caller);
        unsetIo.env = { ...unsetIo.env, TEAMCLI_DEV_MODE: '1' };
        expect(await runPolicy(['unset', 'entity', key, '--entity', 'acme'], unsetIo, { home: w.home, now: () => NOW })).toBe(1);
      }
    }

    // 2. Signed entity dev-mode=on policy for placed coordinator and placed lead.
    setEntityPolicy(w.home, 'dev-mode', 'on');
    for (const [cwd, caller] of [
      [w.headRoot, w.coordCaller],
      [w.subRoot, w.leadCaller],
    ] as const) {
      for (const [key, val] of keys) {
        const setIo = testIo(cwd, caller);
        expect(await runPolicy(['set', 'entity', key, val, '--entity', 'acme'], setIo, { home: w.home, now: () => NOW })).toBe(1);

        const unsetIo = testIo(cwd, caller);
        expect(await runPolicy(['unset', 'entity', key, '--entity', 'acme'], unsetIo, { home: w.home, now: () => NOW })).toBe(1);
      }
    }

    // Effective policy remains unchanged (all restrictive values intact).
    const loaded = readTeamConfig(w.subRoot, { home: w.home });
    if (!loaded.ok) throw new Error('load failed');
    expect(entityLifecyclePolicyOf(w.home, w.subRoot, NOW, loaded.team)).toEqual({
      coordinatorLeadManagement: 'off',
      seatSelfRestart: 'off',
      leadOrchestratorEdit: 'owner-only',
      downGrantRequired: 'when-declared',
    });
  });

  test('tampered applicable project policy fails closed to restrictive lifecycle values even when entity and team policies are sound', async () => {
    const w = makeWorld();
    upsertProject(w.home, 'widgets', { name: 'Widgets', entity: 'acme' });
    upsertTeam(w.home, teamIdOf(w.subRoot), { projectId: 'widgets', projects: ['widgets'] });
    setEntityPolicy(w.home, 'coordinator-lead-management', 'on');

    const projWritten = writePolicySet(
      w.home,
      { level: 'project', target: 'widgets', name: 'dev-mode', value: 'off' },
      { now: NOW },
    );
    if (!projWritten.ok) throw new Error(projWritten.why);
    // Tamper ONLY the project policy's signature.
    const proj = getProject(w.home, 'widgets');
    const devEntry = proj?.policies?.['dev-mode'] as Record<string, unknown> | undefined;
    if (!devEntry || typeof devEntry.signature !== 'string') throw new Error('missing project policy signature');
    const badSig = devEntry.signature.slice(0, -2) + (devEntry.signature.endsWith('aa') ? 'bb' : 'aa');
    upsertProject(w.home, 'widgets', {
      policies: { ...proj!.policies, 'dev-mode': { ...devEntry, signature: badSig } },
    });

    const loaded = readTeamConfig(w.subRoot, { home: w.home });
    if (!loaded.ok) throw new Error('load failed');
    expect(entityLifecyclePolicyOf(w.home, w.subRoot, NOW, loaded.team)).toEqual({
      coordinatorLeadManagement: 'off',
      seatSelfRestart: 'off',
      leadOrchestratorEdit: 'owner-only',
      downGrantRequired: 'when-declared',
    });

    // Coordinator lead swap is refused because the chain fails closed.
    const rmIo = testIo(w.subRoot, w.coordCaller);
    const rmCode = await runRemove(['lead', '--keep', '--dry-run'], rmIo, {
      ...realRemoveSources,
      home: w.home,
      now: () => NOW,
      sessionRunning: () => false,
      agents: () => [],
      foreground: () => [],
      screen: () => ({ kind: 'idle' as const }),
      status: () => 'idle',
    });
    expect(rmCode).toBe(1);
  });
});

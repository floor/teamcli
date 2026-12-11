// P1.7: Entity coordinator cross-team read / up / swap / restart across its entity's teams,
// never the owner's human pane, and `up` only inside owner-declared entity roots.
// Synthetic 3-team entity + foreign-entity team; no real panes or stores.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { runPresetSwap } from '../src/swap/preset.ts';
import { entityCoordinatorForTeam, entityCoordinatorUpAdmits } from '../src/entity-coordinator.ts';
import { currentTeam } from '../src/file/current.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { mayReadTeam } from '../src/read-gate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-10T19:15:00Z');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTeamYaml(project: string, entity: string, root: string, lobby: string, includeHuman = false): string {
  return `format: 1
project: ${project}
entity: ${entity}
session: ${project}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: 6
  temporary: 2
workspace:
  mode: shared
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions
${includeHuman ? `  - name: owner-pane
    role: owner
    human: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude
` : ''}  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    cwd: .
    launch: claude --model claude-sonnet-5-5 --dangerously-skip-permissions
`;
}

function syntheticEntityWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'entity-coord-')));
  dirs.push(base);
  const home = join(base, 'home');
  const lobby = join(home, 'lobby');
  const entityProjects = join(home, 'demo-projects');
  const outsideDir = join(base, 'outside');
  mkdirSync(join(home, '.config', 'team', 'entities', 'demo'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(entityProjects, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  keyOf(home);

  // Declare owner-approved projects_root for entity "demo" in ~/.config/team/entities.yaml
  writeFileSync(
    join(home, '.config', 'team', 'entities.yaml'),
    `demo:\n  root: ${entityProjects}\n`,
    { mode: 0o600 },
  );

  const setupTeam = (name: string, entity: string, parentDir: string, includeHuman = false) => {
    const root = join(parentDir, name);
    mkdirSync(join(root, '.agents'), { recursive: true });
    const yaml = makeTeamYaml(name, entity, root, lobby, includeHuman);
    writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
    const parsed = validateTeamFile(yaml, { home, root });
    if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
    writeApproval(storePath(name, root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);
    upsertTeam(home, teamIdOf(root), {
      root,
      project: name,
      session: name,
      entity,
      lobby,
      lifecycle: 'running',
      roster: [],
    });
    return { name, root, team: parsed.team };
  };

  // Team 1 (head team of entity demo): project === entity === "demo"
  const head = setupTeam('demo', 'demo', entityProjects);
  writeFileSync(
    join(head.root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        demo: {
          worktrees: {},
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
            worker: { stage: 'ready', pane: 'pane-2', workspace: 'w2' },
          },
        },
      },
    }, null, 2)}\n`,
  );

  // Team 2 (sub-team inside owner-declared entity root, with owner-pane)
  const subInside = setupTeam('sub-a', 'demo', entityProjects, true);

  // Team 3 (sub-team of demo outside owner-declared entity root)
  const subOutside = setupTeam('sub-b', 'demo', outsideDir);

  // Foreign-entity team
  const foreign = setupTeam('other', 'other', outsideDir);

  return { home, head, subInside, subOutside, foreign };
}

const coordCaller = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'demo' };
const nonCoordCaller = { kind: 'seat' as const, name: 'worker', pane: 'pane-2', session: 'demo' };

describe('Entity coordinator cross-team access (P1.7)', () => {
  test('mayReadTeam admits entity coordinator across entity teams, refuses non-coordinator and foreign entity', () => {
    const { home, subInside, foreign } = syntheticEntityWorld();
    const curSub = currentTeam(subInside.root, undefined, NOW, home);
    expect(curSub.ok).toBe(true);
    if (!curSub.ok) return;

    expect(mayReadTeam(curSub, testIo(subInside.root, coordCaller), { home })).toBe(true);
    expect(mayReadTeam(curSub, testIo(subInside.root, nonCoordCaller), { home })).toBe(false);

    const curForeign = currentTeam(foreign.root, undefined, NOW, home);
    expect(curForeign.ok).toBe(true);
    if (!curForeign.ok) return;
    expect(mayReadTeam(curForeign, testIo(foreign.root, coordCaller), { home })).toBe(false);
  });

  test('entity coordinator can preset-swap a worker AND a non-human sub-team lead, but never the owner human pane or foreign entity', async () => {
    const { home, subInside, foreign } = syntheticEntityWorld();
    const swapSources = {
      agents: () => [
        { name: 'lead', agent: 'claude', cwd: subInside.root, pane: 'sub-a:p1', workspace: 'sub-a-w1', status: 'idle' },
        { name: 'worker', agent: 'claude', cwd: subInside.root, pane: 'sub-a:p2', workspace: 'sub-a-w2', status: 'idle' },
      ],
    } as never;

    // Swap worker on sub-a
    const workerIo = testIo(subInside.root, coordCaller);
    expect(await runPresetSwap(['worker', 'vibe', '--dry-run'], workerIo, { home, now: () => NOW, sources: swapSources }), workerIo.out + workerIo.err).toBe(0);
    expect(workerIo.out).toContain('swap worker to vibe');

    // Swap non-human sub-team lead on sub-a
    const subLeadIo = testIo(subInside.root, coordCaller);
    expect(await runPresetSwap(['lead', 'vibe', '--dry-run'], subLeadIo, { home, now: () => NOW, sources: swapSources }), subLeadIo.out + subLeadIo.err).toBe(0);
    expect(subLeadIo.out).toContain('swap lead to vibe');

    // Never swap the owner's human pane
    const humanIo = testIo(subInside.root, coordCaller);
    expect(await runPresetSwap(['owner-pane', 'vibe', '--dry-run'], humanIo, { home, now: () => NOW, sources: swapSources })).toBe(1);

    // Never swap a foreign entity's seat
    const foreignIo = testIo(foreign.root, coordCaller);
    expect(await runPresetSwap(['worker', 'vibe', '--dry-run'], foreignIo, { home, now: () => NOW, sources: swapSources })).toBe(1);
  });

  test('entity coordinator `up` is admitted only inside owner-declared entity roots and respects owner-asks', () => {
    const { home, subInside, subOutside, foreign } = syntheticEntityWorld();

    expect(
      entityCoordinatorUpAdmits(testIo(subInside.root, coordCaller), {
        home,
        root: subInside.root,
        cwd: subInside.root,
        entity: 'demo',
        now: NOW,
        team: subInside.team,
      }),
    ).toBe(true);

    // Outside owner-declared entity root -> refused
    expect(
      entityCoordinatorUpAdmits(testIo(subOutside.root, coordCaller), {
        home,
        root: subOutside.root,
        cwd: subOutside.root,
        entity: 'demo',
        now: NOW,
        team: subOutside.team,
      }),
    ).toBe(false);

    // Foreign entity -> refused
    expect(
      entityCoordinatorForTeam(testIo(foreign.root, coordCaller), {
        home,
        root: foreign.root,
        entity: 'other',
      }),
    ).toBeNull();

    // Explicit `leads.authority: owner-asks` -> refused
    expect(
      writePolicySet(home, {
        level: 'team',
        target: teamIdOf(subInside.root),
        teamRoot: subInside.root,
        name: 'leads.authority',
        value: 'owner-asks',
      }, { now: NOW }).ok,
    ).toBe(true);
    expect(
      entityCoordinatorUpAdmits(testIo(subInside.root, coordCaller), {
        home,
        root: subInside.root,
        cwd: subInside.root,
        entity: 'demo',
        now: NOW,
        team: subInside.team,
      }),
    ).toBe(false);
  });
});

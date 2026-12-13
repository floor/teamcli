import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { teamCyclePhase } from '../src/policy/cycle.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { getPolicySpec } from '../src/policy/types.ts';
import { projectIdOf, upsertProject } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { gitEnv } from './helpers.ts';

const NOW = new Date('2026-12-13T15:40:00Z');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cycle-policy-'))); roots.push(base);
  const home = join(base, 'home'); const root = join(base, 'repo');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  const file = join(root, '.agents', 'team.yaml');
  writeFileSync(file, `format: 1
project: app
entity: acme
in_project: project-a
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude
    version: "1"
    launch: claude
`);
  const projectId = projectIdOf('project-a');
  upsertProject(home, projectId, { name: 'project-a', entity: 'acme', by: 'owner' });
  upsertTeam(home, teamIdOf(root), { project: 'app', session: 'app', root, entity: 'acme', projectId });
  const team = () => {
    const loaded = readTeamConfig(root, { home });
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    return loaded.team;
  };
  const set = (level: 'entity' | 'project' | 'team', value: 'build' | 'milestone', expiry?: string) => {
    const result = writePolicySet(home, { level, target: level === 'entity' ? 'acme' : level === 'project' ? projectId : teamIdOf(root),
      teamRoot: root, name: 'cycle', value, expiry }, { now: NOW });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  };
  return { home, root, file, team, set, phase: (now = NOW) => teamCyclePhase(home, root, now, team()) };
}

test('cycle is enforced at entity/project/team and permits only tightening milestone to build', () => {
  const spec = getPolicySpec('cycle')!;
  expect(spec.kind).toBe('enforced'); expect(spec.needsOwner).toBe(true);
  expect(spec.levels).toEqual(['entity', 'project', 'team']);
  expect(spec.defaultValue).toBe('milestone');
  expect(spec.parseValue('build')).toBe('build'); expect(spec.parseValue('milestone')).toBe('milestone');
  expect(spec.parseValue('test')).toBeNull();
  expect(spec.isWithin('build', 'milestone')).toBe(true);
  expect(spec.isWithin('milestone', 'build')).toBe(false);
});

test('a verified chain with no cycle declaration retains milestone', () => { expect(world().phase()).toBe('milestone'); });
test('a team build declaration closes the cycle', () => { const w = world(); w.set('team', 'build'); expect(w.phase()).toBe('build'); });
test('a project milestone can be tightened by the team', () => {
  const w = world(); w.set('project', 'milestone'); w.set('team', 'build'); expect(w.phase()).toBe('build');
});
test('a lower milestone cannot reopen an entity build', () => {
  const w = world(); w.set('entity', 'build'); w.set('team', 'milestone'); expect(w.phase()).toBe('build');
});
test('a signed team milestone is readable', () => { const w = world(); w.set('team', 'milestone'); expect(w.phase()).toBe('milestone'); });
test('a tampered team policy closes even when the caller holds an earlier parsed team', () => {
  const w = world(); w.set('team', 'milestone'); const held = w.team();
  const before = readFileSync(w.file, 'utf8');
  const tampered = before.replace('setter: "owner"', 'setter: "forged"');
  expect(tampered).not.toBe(before);
  writeFileSync(w.file, tampered);
  expect(teamCyclePhase(w.home, w.root, NOW, held)).toBe('build');
});
test.each(['entities.yaml', 'projects.yaml'])('an unreadable %s policy chain closes to build', (name) => {
  const w = world(); writeFileSync(join(w.home, '.config', 'team', name), '[broken'); expect(w.phase()).toBe('build');
});
test('an unreadable team source closes despite a preloaded team', () => {
  const w = world(); const held = w.team(); writeFileSync(w.file, '[broken');
  expect(teamCyclePhase(w.home, w.root, NOW, held)).toBe('build');
});
test('Step 1 expiry counts as unset and does not invent an automatic milestone close', () => {
  const w = world(); w.set('team', 'build', '2026-12-13T15:40:01Z');
  expect(w.phase(new Date('2026-12-13T15:40:02Z'))).toBe('milestone');
});

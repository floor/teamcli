import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restoreLifecycleProblem } from '../src/launch/restore-lifecycle.ts';
import { readTeams, teamIdOf, teamsFile, upsertTeam } from '../src/registry/teams.ts';
import { createRunMemo, withRunMemo } from '../src/run-memo.ts';

const bases: string[] = [];
afterEach(() => { for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true }); });

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'restore-lifecycle-')));
  bases.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  mkdirSync(root);
  mkdirSync(home);
  return { base, root, home };
}
type World = ReturnType<typeof world>;
const problem = (w: World) => restoreLifecycleProblem(w.home, w.root, { project: 'acme' });
function registered(w: World, lifecycle: 'running' | 'stopped' | 'defined' = 'running', id = teamIdOf(w.root)) {
  return upsertTeam(w.home, id, { root: w.root, project: 'acme', session: 'acme-dev', lifecycle });
}

test('an unregistered root cannot automatically restore', () => {
  expect(problem(world())).toMatch(/no matching running registry team/);
});

test('a different checkout of the same project does not authorize restore', () => {
  const w = world();
  const other = join(w.base, 'other');
  mkdirSync(other);
  upsertTeam(w.home, teamIdOf(other), { root: other, project: 'acme', session: 'other', lifecycle: 'running' });
  expect(problem(w)).not.toBeNull();
});

test('a running row for another project does not authorize restore', () => {
  const w = world();
  upsertTeam(w.home, teamIdOf(w.root), { root: w.root, project: 'other', session: 'acme-dev', lifecycle: 'running' });
  expect(problem(w)).not.toBeNull();
});

test.each(['stopped', 'defined'] as const)('a matching %s row stays inactive', (lifecycle) => {
  const w = world(); registered(w, lifecycle);
  expect(problem(w)).toContain(`registry team is ${lifecycle}`);
});

test('only a matching running row authorizes automatic restore', () => {
  const w = world(); registered(w);
  expect(problem(w)).toBeNull();
  const alias = join(w.base, 'alias');
  symlinkSync(w.root, alias);
  expect(problem({ ...w, root: alias })).toBeNull();
});

test('a matching inactive alias still wins over a running row', () => {
  const w = world(); registered(w);
  registered(w, 'stopped', 'old-alias');
  expect(problem(w)).toContain('registry team is stopped');
});

test('unreadable registry data refuses rather than being treated as an unregistered exemption', () => {
  const w = world(); registered(w);
  writeFileSync(teamsFile(w.home), 'teams: [\n');
  expect(problem(w)).toContain('cannot be verified');
});

test('a stop after an earlier memoized read is observed', () => {
  const w = world(); registered(w);
  const memo = createRunMemo();
  withRunMemo(memo, () => { readTeams(w.home); });
  registered(w, 'stopped');
  expect(withRunMemo(memo, () => problem(w))).toContain('registry team is stopped');
});


test('a test world is never automatically restored even with a matching running row', () => {
  const w = world(); registered(w);
  expect(restoreLifecycleProblem(w.home, w.root, { project: 'acme', testWorld: true })).toContain('test_world');
});

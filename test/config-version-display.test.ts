// A recorded version/display correction is one validated write, with no launch rewrite.
import { afterEach, expect, test } from 'bun:test';
import { retireFixtures } from './helpers/retire-fixtures.ts';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import { readTeamText } from '../src/file/team-text.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { intoRegistry } from './helpers/registry-team.ts';

const roots: string[] = [];
afterEach(() => { retireFixtures(roots.splice(0)); });
function scene(source: 'file' | 'registry' = 'file') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'config-version-')));
  roots.push(base);
  const root = join(base, 'repo'), home = join(base, 'home'), file = join(root, '.agents/team.yaml');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  writeFileSync(file, `format: 1
project: fixture
session: fixture
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: codex
    vendor: openai
    model: GPT Sol
    version: '6.1'
    launch: codex -m gpt-6.1-sol
  - role: reviewer
    name: reviewer
    cli: codex
    vendor: openai
    model: GPT Astra
    # Keep this observation comment.
    version: '6.3' # Recorded before correction.
    display: GPT Astra 6.3
    launch: codex -m gpt-6-astra
`);
  if (source === 'registry') intoRegistry(root, home);
  const env = { TEAM_CONFIG_SOURCE: source };
  const options = { home, env, agents: () => [] };
  const text = () => readTeamText(file, { home, env });
  const run = async (args: string[], caller: Parameters<typeof testIo>[1] = { kind: 'owner' }) => {
    const io = testIo(root, caller);
    io.env = { HOME: home };
    const code = await runConfig(args, io, options);
    return { code, out: io.out, err: io.err };
  };
  return { root, home, file, env, text, run };
}
const assignments = ['seats.reviewer.version=6', 'seats.reviewer.display=GPT Astra 6'];
for (const source of ['file', 'registry'] as const) {
  for (const form of ['assignments', 'flat YAML', 'nested YAML'] as const) {
    test(`${source}: ${form} previews then changes version and display in one validated write`, async () => {
      const at = scene(source), before = at.text();
      const from = join(at.home, 'changes.yaml');
      if (form === 'flat YAML') writeFileSync(from, 'seats.reviewer.version: 6\nseats.reviewer.display: GPT Astra 6\n');
      if (form === 'nested YAML') writeFileSync(from, 'seats:\n  reviewer:\n    version: 6\n    display: GPT Astra 6\n');
      const args = ['set', ...(form === 'assignments' ? assignments : ['--from', from])];
      const dry = await at.run([...args, '--dry-run', '--json']);
      expect(dry.code, dry.out + dry.err).toBe(0);
      expect(JSON.parse(dry.out).dry_run).toBe(true);
      expect(at.text()).toBe(before);
      const changed = await at.run(args);
      expect(changed.code, changed.out + changed.err).toBe(0);
      const loaded = readTeamConfig(at.root, { home: at.home, env: at.env });
      expect(loaded.ok && loaded.team.seats.find(s => s.name === 'reviewer')).toMatchObject({
        version: '6', display: 'GPT Astra 6', launch: 'codex -m gpt-6-astra', model: 'GPT Astra',
      });
      const got = await at.run(['get', 'seats.reviewer', '--json']);
      expect(got.code).toBe(0);
      expect(JSON.parse(got.out).value).toMatchObject({ display: 'GPT Astra 6', launch: 'codex -m gpt-6-astra' });
      expect(at.text()).toContain('# Keep this observation comment.');
      expect(at.text()).toContain('# Recorded before correction.');
    });
  }
}

test('display-first assignments also work; an invalid final pair leaves every byte unchanged', async () => {
  const at = scene();
  const before = at.text();
  const invalid = await at.run(['set', assignments[0]!, 'seats.reviewer.display=GPT Astra 7']);
  expect(invalid.code).toBe(1);
  expect(at.text()).toBe(before);
  const dry = await at.run(['set', assignments[0]!, 'seats.reviewer.display=GPT Astra 7', '--dry-run']);
  expect(dry.code).toBe(1);
  expect(at.text()).toBe(before);
  const valid = await at.run(['set', ...assignments.toReversed()]);
  expect(valid.code, valid.err).toBe(0);
});

test('a paired edit keeps ordinary admission and the protected-seat boundary', async () => {
  const at = scene();
  const before = at.text();
  expect((await at.run(['set', ...assignments], { kind: 'owner-no-tty' })).code).toBe(1);
  expect(at.text()).toBe(before);
  updateState(join(at.root, '.agents'), state => {
    (state.sessions.fixture ??= emptySession()).seats.lead = { pane: 'fixture-lead', stage: 'ready' };
  });
  const lead = { kind: 'seat' as const, name: 'lead', pane: 'fixture-lead', session: 'fixture' };
  const reserved = await at.run(['set', 'seats.lead.version=6', 'seats.lead.display=GPT Sol 6'], lead);
  expect(reserved.code).toBe(1);
  expect(at.text()).toBe(before);
  expect((await at.run(['set', ...assignments], lead)).code).toBe(0);
});

test('ambiguous duplicate, cross-seat and unrelated assignments are refused atomically', async () => {
  const at = scene(), before = at.text();
  for (const words of [
    [...assignments, 'seats.reviewer.version=7'],
    [assignments[0]!, 'seats.lead.display=GPT Sol 6'],
    [...assignments, 'seats.reviewer.human=true'],
  ]) {
    expect((await at.run(['set', ...words])).code).not.toBe(0);
    expect(at.text()).toBe(before);
  }
});

test('numeric-looking versions retain every digit in assignments and YAML', async () => {
  for (const yaml of [false, true]) {
    const at = scene();
    const from = join(at.home, 'precise-version.yaml');
    writeFileSync(from, 'seats.reviewer.version: 4.10\nseats.reviewer.display: GPT Astra 4.10\n');
    const args = ['set', ...(yaml ? ['--from', from] : ['seats.reviewer.version=4.10', 'seats.reviewer.display=GPT Astra 4.10'])];
    const ran = await at.run(args);
    expect(ran.code, ran.err).toBe(0);
    const loaded = readTeamConfig(at.root, { home: at.home, env: at.env });
    expect(loaded.ok && loaded.team.seats.find(s => s.name === 'reviewer')?.version).toBe('4.10');
  }
});

// Independent security-surface cases for a retired model's successor.
// OD-20261215-01 / 2accab6c8f (seat-limits.ts:123-134) permits any
// model under the unset wildcard; separate migration and predicate bounds remain.
// This file does not change src.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runConfig } from '../src/commands/config.ts';
import { runSwap } from '../src/commands/swap.ts';
import type { RestartSources } from '../src/commands/restart.ts';
import { isRetiredModelSuccessor } from '../src/config/seat-limits.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T01:10:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const dirs: string[] = [];
const CATALOGUE = [
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-hydrogen-medium',
  'gemini-4-carbon-medium',
];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function yamlOf(root: string): string {
  return readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
}

function makeScene(extra = '') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-successor-ind-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const yaml = `format: 1
project: acme
entity: acme-ent
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
${extra}`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  writeFileSync(join(root, '.agents', 'team.state.json'), `${JSON.stringify({
    format: 1,
    sessions: { acme: { seats: { lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' } }, worktrees: {} } },
  }, null, 2)}\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  const addSources: AddSources = {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => [{ name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: root }],
    workspaces: () => [{ id: 'w1', label: 'lead' }],
    machine: () => ({ loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 }),
    doctor: {
      version: () => '2.1.288',
      onPath: () => true,
      loggedIn: () => true,
      herdrVersion: () => '0.7.1',
      sessionRunning: () => false,
      now: () => NOW,
      home,
    },
    launch: {} as AddSources['launch'],
  };
  const configOpts = { home, now: () => NOW, agents: () => [] as [], modelCatalogue: () => CATALOGUE };
  return { root, home, addSources, configOpts };
}

const ARGON = `  - role: builder
    name: argon
    cli: antigravity
    vendor: google
    model: Gemini Argon
    version: "4"
    launch: zsh ./account.sh agy --model gemini-4-argon-high
    cwd: .
`;

function expectSavedModel(root: string, before: string, code: number, out: string, err: string, model: string): void {
  expect(code, out + err).toBe(0);
  expect(err).not.toContain('allowed-models');
  expect(yamlOf(root)).not.toBe(before);
  expect(yamlOf(root)).toContain(model);
}

test('migration, config set, add and swap admit the same-class successor of an in-use retired model', async () => {
  const migrated = makeScene(ARGON);
  const before = yamlOf(migrated.root);
  const move = testIo(migrated.root, LEAD);
  const moveCode = await runConfig(['set', 'seats.argon.model=Gemini 4 Neon', '.version=4'], move, migrated.configOpts);
  expect(moveCode, move.out + move.err).toBe(0);
  expect(yamlOf(migrated.root)).toContain('gemini-4-neon-medium');
  expect(yamlOf(migrated.root)).not.toBe(before);

  const configured = makeScene(ARGON);
  const configBefore = yamlOf(configured.root);
  const row = {
    name: 'neon-2', role: 'builder', cli: 'antigravity', vendor: 'google',
    model: 'Gemini Neon', version: '4', effort: 'medium', launch: 'zsh ./account.sh agy --model gemini-4-neon-medium', cwd: '.',
  };
  const set = testIo(configured.root, LEAD);
  const setCode = await runConfig(['set', 'seats.neon-2', JSON.stringify(row)], set, configured.configOpts);
  expect(setCode, set.out + set.err).toBe(0);
  expect(yamlOf(configured.root)).toContain('name: neon-2');
  expect(yamlOf(configured.root)).not.toBe(configBefore);

  const added = makeScene(ARGON);
  const addBefore = yamlOf(added.root);
  const add = testIo(added.root, LEAD);
  const addCode = await runAdd(['nova', '--like', 'argon', '--model', 'gemini-4-neon-medium', '--dry-run'], add, added.addSources);
  expect(addCode, add.out + add.err).toBe(0);
  expect(add.err).not.toContain('allowed-models');
  expect(yamlOf(added.root)).toBe(addBefore);

  const swapped = makeScene(ARGON);
  const swapBefore = yamlOf(swapped.root);
  const swap = testIo(swapped.root, LEAD);
  const swapCode = await runSwap(['argon', 'antigravity', '--model', 'gemini-4-neon-medium', '--dry-run'], swap, {
    home: swapped.home,
    now: () => NOW,
    sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
  });
  expect(swapCode, swap.out + swap.err).toBe(0);
  expect(swap.err).not.toContain('allowed-models');
  expect(yamlOf(swapped.root)).toBe(swapBefore);
});

test('a whole-seat write admits an unused model, while migration still refuses a higher cost class', async () => {
  const scene = makeScene(ARGON);
  const before = yamlOf(scene.root);
  const row = {
    name: 'carbon-1', role: 'builder', cli: 'antigravity', vendor: 'google',
    model: 'Gemini Carbon', version: '4', effort: 'medium', launch: 'zsh ./account.sh agy --model gemini-4-carbon-medium', cwd: '.',
  };
  const set = testIo(scene.root, LEAD);
  expectSavedModel(scene.root, before, await runConfig(['set', 'seats.carbon-1', JSON.stringify(row)], set, scene.configOpts), set.out, set.err, 'Gemini Carbon');
  // Isolate migration from the admitted whole-seat write above.
  const migration = makeScene(ARGON);
  const migrationBefore = yamlOf(migration.root);
  const move = testIo(migration.root, LEAD);
  const moveCode = await runConfig(['set', 'seats.argon.model=Gemini 4 Carbon', '.version=4'], move, migration.configOpts);
  expect(moveCode, move.out + move.err).not.toBe(0);
  expect(yamlOf(migration.root)).toBe(migrationBefore);
  expect(move.out).not.toContain('saved ');
  expect(isRetiredModelSuccessor({
    seat: { cli: 'antigravity', vendor: 'google', model: 'Gemini Carbon', version: '4' },
    modelId: 'gemini-4-carbon-medium',
    inUseSeats: [{ cli: 'antigravity', vendor: 'google', modelId: 'gemini-4-argon-high' }],
    lookupReplacement: () => 'gemini-4-carbon',
  })).toBe(false);
});

test('a successor recorded at another vendor does not count as in use', async () => {
  expect(isRetiredModelSuccessor({
    seat: { cli: 'antigravity', vendor: 'openai', model: 'Gemini Neon', version: '4' },
    modelId: 'gemini-4-neon-medium',
    inUseSeats: [{ cli: 'antigravity', vendor: 'google', modelId: 'gemini-4-argon-high' }],
  })).toBe(false);
  const scene = makeScene(ARGON);
  const before = yamlOf(scene.root);
  const row = {
    name: 'cross', role: 'builder', cli: 'antigravity', vendor: 'openai',
    model: 'Gemini Neon', version: '4', launch: 'agy --model gemini-4-neon-medium', cwd: '.',
  };
  const io = testIo(scene.root, LEAD);
  const code = await runConfig(['set', 'seats.cross', JSON.stringify(row)], io, scene.configOpts);
  expect(code, io.out + io.err).not.toBe(0);
  expect(yamlOf(scene.root)).toBe(before);
  expect(yamlOf(scene.root)).not.toContain('name: cross');
});

test('the unset wildcard permits a lower model without needing a chained successor exception', async () => {
  const scene = makeScene(ARGON);
  const first = testIo(scene.root, LEAD);
  const admitted = await runConfig(['set', 'seats.argon.model=Gemini 4 Neon', '.version=4'], first, scene.configOpts);
  expect(admitted, first.out + first.err).toBe(0);
  const after = yamlOf(scene.root);
  expect(after).toContain('gemini-4-neon-medium');
  const second = testIo(scene.root, LEAD);
  const hopped = await runConfig(['set', 'seats.argon.model=Gemini 4 Hydrogen', '.version=4'], second, scene.configOpts);
  expect(hopped, second.out + second.err).toBe(0);
  expect(second.err).not.toContain('allowed-models');
  expect(yamlOf(scene.root)).not.toBe(after);
  expect(yamlOf(scene.root)).toContain('gemini-4-hydrogen-medium');
  expect(isRetiredModelSuccessor({
    seat: { cli: 'antigravity', vendor: 'google', model: 'Gemini Hydrogen', version: '4' },
    modelId: 'gemini-4-hydrogen-medium',
    inUseSeats: [{ cli: 'antigravity', vendor: 'google', modelId: 'gemini-4-argon-high' }],
    lookupReplacement: (cli, id) => id.includes('argon') ? 'gemini-4-neon' : id.includes('neon') ? 'gemini-4-hydrogen' : null,
  })).toBe(false);
});

test('an unused model may be recorded without any seat declaring its predecessor', async () => {
  const scene = makeScene();
  const before = yamlOf(scene.root);
  const row = {
    name: 'neon-2', role: 'builder', cli: 'antigravity', vendor: 'google',
    model: 'Gemini Neon', version: '4', effort: 'medium', launch: 'zsh ./account.sh agy --model gemini-4-neon-medium', cwd: '.',
  };
  const io = testIo(scene.root, LEAD);
  expectSavedModel(scene.root, before, await runConfig(['set', 'seats.neon-2', JSON.stringify(row)], io, scene.configOpts), io.out, io.err, 'Gemini Neon');
});

test('an ordinary model write needs no verified successor class under the unset wildcard', async () => {
  expect(isRetiredModelSuccessor({
    seat: { cli: 'claude-code', vendor: 'anthropic', model: 'Claude Sonnet', version: '5.5' },
    modelId: 'claude-sonnet-5-5',
    inUseSeats: [{ cli: 'claude-code', vendor: 'anthropic', modelId: 'claude-opus-5-5' }],
    lookupReplacement: () => 'claude-sonnet-5-5',
  })).toBe(false);
  const scene = makeScene();
  const before = yamlOf(scene.root);
  const io = testIo(scene.root, LEAD);
  expectSavedModel(scene.root, before, await runConfig(['set', 'seats.worker.model', 'Claude Sonnet'], io, scene.configOpts), io.out, io.err, 'Claude Sonnet');
});

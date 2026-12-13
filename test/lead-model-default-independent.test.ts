// Independent security-surface cases for a placed lead when allowed-models is unset.
// A lead may only use (cli, vendor, model, version) tuples the entity's seats already
// declare, across its teams. The owner is unaffected. This file does not change src.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runConfig } from '../src/commands/config.ts';
import { runSwap } from '../src/commands/swap.ts';
import type { RestartSources } from '../src/commands/restart.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T00:20:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const OWNER = { kind: 'owner' as const };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function yamlOf(root: string): string {
  return readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
}

function makeScene(opts: { peer?: 'same' | 'other'; argon?: boolean; neonAlso?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-model-ind-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const argon = opts.argon === true ? `
  - role: builder
    name: argon
    cli: antigravity
    vendor: google
    account: google
    model: Gemini Argon
    version: "4"
    launch: zsh ./account.sh agy --model gemini-4-argon-medium
    cwd: .
` : '';
  const neon = opts.neonAlso === true ? `
  - role: builder
    name: neon
    cli: antigravity
    vendor: google
    account: google
    model: Gemini Neon
    version: "4"
    launch: zsh ./account.sh agy --model gemini-4-neon-medium
    cwd: .
` : '';
  const budgets = opts.argon === true || opts.neonAlso === true ? `
budgets:
  accounts:
    google: { kind: subscription, reserve: 10% }
` : '';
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
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
    cwd: .
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
    cwd: .
${argon}${neon}${budgets}`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  writeFileSync(join(root, '.agents', 'team.state.json'), `${JSON.stringify({
    format: 1,
    sessions: { acme: { seats: { lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' }, worker: { stage: 'ready', pane: 'pane-2', workspace: 'w2' } }, worktrees: {} } },
  }, null, 2)}\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));

  if (opts.peer !== undefined) {
    const peerRoot = join(base, 'beta');
    mkdirSync(join(peerRoot, '.agents'), { recursive: true });
    const same = opts.peer === 'same';
    const peerYaml = `format: 1
project: beta
entity: ${same ? 'acme-ent' : 'other-ent'}
session: beta
coordinator: beta-lead
operator: beta-lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${peerRoot}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: beta-lead
    cli: ${same ? 'codex' : 'claude-code'}
    vendor: ${same ? 'openai' : 'anthropic'}
    model: ${same ? 'GPT Sol' : 'Claude Opus'}
    version: ${same ? '"6.1"' : '"5.5"'}
    launch: ${same ? 'codex -m gpt-6.1-sol' : 'claude --model claude-opus-5-5'}
    cwd: .
`;
    writeFileSync(join(peerRoot, '.agents', 'team.yaml'), peerYaml);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: peerRoot, env: gitEnv(), stdio: 'ignore' });
    const peerParsed = validateTeamFile(peerYaml, { home, root: peerRoot });
    if (!peerParsed.ok) throw new Error(peerParsed.errors.map((e) => e.message).join('; '));
    upsertTeam(home, teamIdOf(peerRoot), {
      root: peerRoot,
      project: 'beta',
      entity: same ? 'acme-ent' : 'other-ent',
      session: 'beta',
      roster: [{ seat: 'beta-lead', agent: 'a-beta', role: 'coordinator', leads: true }],
    });
  }

  const addSources: AddSources = {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => [
      { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: root },
      { name: 'worker', agent: 'claude', pane: 'pane-2', workspace: 'w2', status: 'idle', cwd: root },
    ],
    workspaces: () => [{ id: 'w1', label: 'lead' }, { id: 'w2', label: 'worker' }],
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
  const configOpts = {
    home,
    now: () => NOW,
    agents: () => [],
  };
  return { root, home, addSources, configOpts };
}

function expectKeptOut(root: string, before: string, code: number, out: string, err: string): void {
  expect(code, out + err).not.toBe(0);
  expect(err).toContain('is outside entity limit allowed-models (in use:');
  expect(err).toContain('claude-code/anthropic/Claude Sonnet@5.5');
  expect(err).toContain('owner widens: team policy set --entity acme-ent allowed-models');
  expect(yamlOf(root)).toBe(before);
}

test('add --model on a new preset seat cannot introduce an unused pricier tuple', async () => {
  const { root, addSources } = makeScene();
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runAdd(['nova', '--preset', 'claude-code', '--model', 'claude-opus-5-5', '--dry-run'], io, addSources);
  expectKeptOut(root, before, code, io.out, io.err);
});

test('add --like --model cannot introduce an unused pricier tuple, and --like of an in-use seat can', async () => {
  const { root, addSources } = makeScene();
  const before = yamlOf(root);
  const bad = testIo(root, LEAD);
  const code = await runAdd(['helper', '--like', 'worker', '--model', 'claude-opus-5-5', '--dry-run'], bad, addSources);
  expectKeptOut(root, before, code, bad.out, bad.err);
  const ok = testIo(root, LEAD);
  const copied = await runAdd(['helper', '--like', 'worker', '--dry-run'], ok, addSources);
  expect(copied, ok.out + ok.err).toBe(0);
  expect(ok.err).not.toContain('allowed-models');
  expect(yamlOf(root)).toBe(before);
});

test('add --model of a declared in-use id is allowed and an unused id on that seat is not', async () => {
  const { root, addSources } = makeScene();
  const quiet = { ...addSources, agents: () => [{ name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: root }] };
  const before = yamlOf(root);
  const ok = testIo(root, LEAD);
  const kept = await runAdd(['worker', '--model', 'claude-sonnet-5-5', '--dry-run'], ok, quiet);
  expect(kept, ok.out + ok.err).toBe(0);
  expect(yamlOf(root)).toBe(before);
  const bad = testIo(root, LEAD);
  const code = await runAdd(['worker', '--model', 'claude-opus-5-5', '--dry-run'], bad, quiet);
  expectKeptOut(root, before, code, bad.out, bad.err);
});

test('temporary --model cannot introduce an unused tuple, and temporary --like of an in-use seat can', async () => {
  const { root, addSources } = makeScene();
  const before = yamlOf(root);
  const ok = testIo(root, LEAD);
  const copied = await runAdd(['--temporary', '--like', 'worker', '--until', 'result:done.txt', '--dry-run'], ok, addSources);
  expect(copied, ok.out + ok.err).toBe(0);
  const bad = testIo(root, LEAD);
  const code = await runAdd(['--temporary', '--like', 'worker', '--model', 'claude-opus-5-5', '--until', 'result:done.txt', '--dry-run'], bad, addSources);
  expectKeptOut(root, before, code, bad.out, bad.err);
});

test('swap --model cannot introduce an unused pricier tuple', async () => {
  const { root, home } = makeScene();
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runSwap(['worker', 'claude-code', '--model', 'claude-opus-5-5', '--dry-run'], io, {
    home,
    now: () => NOW,
    sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
  });
  expectKeptOut(root, before, code, io.out, io.err);
});

test('config set of model, vendor, version, whole-seat, launch line, and seats.<index> cannot introduce an unused tuple', async () => {
  const { root, configOpts } = makeScene();
  const before = yamlOf(root);
  const model = testIo(root, LEAD);
  expectKeptOut(root, before, await runConfig(['set', 'seats.worker.model', 'Claude Opus'], model, configOpts), model.out, model.err);
  const vendor = testIo(root, LEAD);
  expectKeptOut(root, before, await runConfig(['set', 'seats.worker.vendor', 'openrouter'], vendor, configOpts), vendor.out, vendor.err);
  const version = testIo(root, LEAD);
  expectKeptOut(root, before, await runConfig(['set', 'seats.worker.version', '"5.6"'], version, configOpts), version.out, version.err);
  const whole = testIo(root, LEAD);
  const block = '{role: builder, name: worker, cli: claude-code, vendor: anthropic, model: "Claude Opus", version: "5.5", launch: "claude --model claude-opus-5-5", cwd: "."}';
  expectKeptOut(root, before, await runConfig(['set', 'seats.worker', block], whole, configOpts), whole.out, whole.err);
  const launch = testIo(root, LEAD);
  expectKeptOut(root, before, await runConfig(['set', 'seats.worker.launch', 'claude --model claude-opus-5-5'], launch, configOpts), launch.out, launch.err);
  const byIndex = testIo(root, LEAD);
  expectKeptOut(root, before, await runConfig(['set', 'seats.1.model', 'Claude Haiku'], byIndex, configOpts), byIndex.out, byIndex.err);
  const wholeIndex = testIo(root, LEAD);
  expectKeptOut(root, before, await runConfig(['set', 'seats.1', block], wholeIndex, configOpts), wholeIndex.out, wholeIndex.err);
});

test('an in-use tuple stays settable by name and by index, including one declared on another team of the entity', async () => {
  const same = makeScene();
  const keep = testIo(same.root, LEAD);
  expect(await runConfig(['set', 'seats.worker.model', 'Claude Sonnet'], keep, same.configOpts), keep.out + keep.err).toBe(0);
  expect(yamlOf(same.root)).toContain('Claude Sonnet');
  const label = testIo(same.root, LEAD);
  expect(await runConfig(['set', 'seats.worker.label', 'kept-label'], label, same.configOpts), label.out + label.err).toBe(0);
  const indexed = testIo(same.root, LEAD);
  expect(await runConfig(['set', 'seats.1.model', 'Claude Sonnet'], indexed, same.configOpts), indexed.out + indexed.err).toBe(0);
  expect(yamlOf(same.root)).not.toContain('Claude Opus');
  expect(yamlOf(same.root)).not.toContain('Claude Haiku');

  const peer = makeScene({ peer: 'same' });
  const peerBefore = yamlOf(peer.root);
  const moved = testIo(peer.root, LEAD);
  const peerBlock = '{role: builder, name: worker, cli: codex, vendor: openai, model: "GPT Sol", version: "6.1", launch: "codex -m gpt-6.1-sol", cwd: "."}';
  const peerCode = await runConfig(['set', 'seats.worker', peerBlock], moved, peer.configOpts);
  expect(peerCode, moved.out + moved.err).toBe(0);
  expect(yamlOf(peer.root)).toContain('GPT Sol');
  expect(yamlOf(peer.root)).not.toBe(peerBefore);

  const foreign = makeScene({ peer: 'other' });
  const foreignBefore = yamlOf(foreign.root);
  const stolen = testIo(foreign.root, LEAD);
  const stolenCode = await runConfig(['set', 'seats.worker.model', 'Claude Opus'], stolen, foreign.configOpts);
  expectKeptOut(foreign.root, foreignBefore, stolenCode, stolen.out, stolen.err);
});

test('the owner can set an unused pricier model when no allowed-models policy is set', async () => {
  const { root, configOpts } = makeScene();
  const before = yamlOf(root);
  const io = testIo(root, OWNER);
  const code = await runConfig(['set', 'seats.worker.model', 'Claude Opus'], io, configOpts);
  expect(code, io.out + io.err).toBe(0);
  expect(yamlOf(root)).not.toBe(before);
  expect(yamlOf(root)).toContain('Claude Opus');
});

test('retired-model migration admits the named same-class successor', async () => {
  const unused = makeScene({ argon: true });
  const before = yamlOf(unused.root);
  const neon = testIo(unused.root, LEAD);
  const neonCode = await runConfig(['set', 'seats.argon.model=Gemini 4 Neon', '.version=4'], neon, {
    ...unused.configOpts,
    modelCatalogue: () => ['gemini-4-neon-medium'],
  });
  expect(neonCode, neon.out + neon.err).toBe(0);
  expect(yamlOf(unused.root)).toContain('gemini-4-neon-medium');
  expect(yamlOf(unused.root)).not.toBe(before);
});

test('retired-model migration cannot write an unused lower-class model', async () => {
  const unused = makeScene({ argon: true });
  const before = yamlOf(unused.root);
  const lower = testIo(unused.root, LEAD);
  const lowerCode = await runConfig(['set', 'seats.argon.model=Gemini 4 Hydrogen', '.version=4'], lower, {
    ...unused.configOpts,
    modelCatalogue: () => ['gemini-4-hydrogen-medium'],
  });
  expect(lowerCode, lower.out + lower.err).not.toBe(0);
  expect(yamlOf(unused.root)).toBe(before);
  expect(lower.err).toContain('allowed-models');
});

test('retired-model migration cannot write a pricier model', async () => {
  const unused = makeScene({ argon: true });
  const before = yamlOf(unused.root);
  const pricier = testIo(unused.root, LEAD);
  const pricierCode = await runConfig(['set', 'seats.argon.model=Gemini 4 Carbon', '.version=4'], pricier, {
    ...unused.configOpts,
    modelCatalogue: () => ['gemini-4-carbon-medium'],
  });
  expect(pricierCode, pricier.out + pricier.err).not.toBe(0);
  expect(yamlOf(unused.root)).toBe(before);
  expect(pricier.out).not.toContain('saved ');
});

test('config set of model and version together cannot move a claude seat onto an unused pricier id', async () => {
  const unused = makeScene({ argon: true });
  const before = yamlOf(unused.root);
  const claude = testIo(unused.root, LEAD);
  const claudeCode = await runConfig(['set', 'seats.worker.model=Claude Opus', 'seats.worker.version=5.5'], claude, {
    ...unused.configOpts,
    modelCatalogue: () => ['claude-opus-5-5'],
  });
  expect(claudeCode, claude.out + claude.err).not.toBe(0);
  expect(yamlOf(unused.root)).toBe(before);
  expect(claude.out).not.toContain('saved ');
});

test('retired-model migration can rewrite a seat onto a tuple another seat already declares', async () => {
  const declared = makeScene({ argon: true, neonAlso: true });
  const declaredBefore = yamlOf(declared.root);
  const again = testIo(declared.root, LEAD);
  const againCode = await runConfig(['set', 'seats.argon.model=Gemini 4 Neon', '.version=4'], again, {
    ...declared.configOpts,
    modelCatalogue: () => ['gemini-4-neon-medium'],
  });
  expect(againCode, again.out + again.err).toBe(0);
  expect(yamlOf(declared.root)).not.toBe(declaredBefore);
});

test('the owner can migrate a seat onto a pricier model', async () => {
  const unused = makeScene({ argon: true });
  const owner = testIo(unused.root, OWNER);
  const ownerCode = await runConfig(['set', 'seats.argon.model=Gemini 4 Carbon', '.version=4'], owner, {
    ...unused.configOpts,
    modelCatalogue: () => ['gemini-4-carbon-medium'],
  });
  expect(ownerCode, owner.out + owner.err).toBe(0);
  expect(yamlOf(unused.root)).toContain('Gemini Carbon');
});

import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runConfig } from '../src/commands/config.ts';
import { runSwap } from '../src/commands/swap.ts';
import type { RestartSources } from '../src/commands/restart.ts';
import { checkStaffingLimits } from '../src/config/staffing-limits.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T00:10:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const OWNER = { kind: 'owner' as const };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene(opts: { extraTeam?: boolean; omitVersion?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-model-default-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const versionLine = opts.omitVersion ? '' : '    version: "5.5"\n';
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
${versionLine}    launch: claude --model claude-sonnet-5-5
    cwd: .
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
${versionLine}    launch: claude --model claude-sonnet-5-5
    cwd: .
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        acme: {
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
            worker: { stage: 'ready', pane: 'pane-2', workspace: 'w2' },
          },
          worktrees: {},
        },
      },
    }, null, 2)}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);

  if (opts.extraTeam) {
    const peerRoot = join(base, 'beta');
    mkdirSync(join(peerRoot, '.agents'), { recursive: true });
    const peerYaml = `format: 1
project: beta
entity: acme-ent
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
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
    cwd: .
`;
    writeFileSync(join(peerRoot, '.agents', 'team.yaml'), peerYaml);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: peerRoot, env: gitEnv(), stdio: 'ignore' });
    upsertTeam(home, teamIdOf(peerRoot), {
      root: peerRoot,
      project: 'beta',
      entity: 'acme-ent',
      session: 'beta',
      roster: [{ seat: 'beta-lead', agent: 'a-beta', role: 'coordinator', leads: true }],
    });
  }

  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));

  const addSources: AddSources = {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => [
      { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: root },
      { name: 'worker', agent: 'claude', pane: 'pane-2', workspace: 'w2', status: 'idle', cwd: root },
    ],
    workspaces: () => [
      { id: 'w1', label: 'lead' },
      { id: 'w2', label: 'worker' },
    ],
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
  return { root, home, team: parsed.team, addSources };
}

describe('allowed-models default to entity in-use (cli, vendor, model, version) tuples', () => {
  test('lead add --like with unused pricier model is refused naming allowed-models and in-use tuples', async () => {
    const { root, addSources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['builder-2', '--like', 'worker', '--model', 'claude-opus-5-5', '--dry-run'], io, addSources);
    expect(code).toBe(1);
    expect(io.err).toContain('is outside entity limit allowed-models (in use:');
    expect(io.err).toContain('owner widens: team policy set --entity acme-ent allowed-models');
  });

  test('lead add --temporary --like with unused model is refused, while copying in-use seat passes', async () => {
    const { root, addSources } = makeScene();
    const okIo = testIo(root, LEAD);
    const okCode = await runAdd(['--temporary', '--like', 'worker', '--until', 'result:done.txt', '--dry-run'], okIo, addSources);
    expect(okCode, okIo.out + okIo.err).toBe(0);

    const badIo = testIo(root, LEAD);
    const badCode = await runAdd(['--temporary', '--like', 'worker', '--model', 'claude-opus-5-5', '--until', 'result:done.txt', '--dry-run'], badIo, addSources);
    expect(badCode).toBe(1);
    expect(badIo.err).toContain('is outside entity limit allowed-models (in use:');
  });

  test('lead config set changing model or moving an in-use model to a different vendor is refused; keeping current model passes', async () => {
    const { root, home } = makeScene();
    const opts = { home, now: () => NOW, agents: () => [] };

    // Keeping current model (editing label) passes
    const keepIo = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.label', 'worker-renamed'], keepIo, opts), keepIo.err).toBe(0);

    // Changing to unused pricier model refused
    const pricierIo = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.model', 'Claude Opus'], pricierIo, opts)).toBe(2);
    expect(pricierIo.err).toContain('is outside entity limit allowed-models (in use:');

    // Moving in-use model to a different vendor refused
    const vendorIo = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.vendor', 'openrouter'], vendorIo, opts)).toBe(2);
    expect(vendorIo.err).toContain('is outside entity limit allowed-models (in use:');

    // Whole-seat set changing model to unused tuple refused
    const wholeIo = testIo(root, LEAD);
    const wholeBlock = '{role: builder, name: worker, cli: claude-code, vendor: anthropic, model: "Claude Opus", version: "5.5", launch: "claude --model claude-opus-5-5", cwd: "."}';
    expect(await runConfig(['set', 'seats.worker', wholeBlock], wholeIo, opts)).toBe(2);
    expect(wholeIo.err).toContain('is outside entity limit allowed-models (in use:');

    // Smuggling an unused model via launch line alone is also refused
    const launchIo = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.launch', 'claude --model claude-opus-5-5'], launchIo, opts)).toBe(2);
    expect(launchIo.err).toContain('is outside entity limit allowed-models (in use:');

    // Owner is unaffected
    const ownerIo = testIo(root, OWNER);
    expect(await runConfig(['set', 'seats.worker.model', 'Claude Opus'], ownerIo, opts), ownerIo.err).toBe(0);
  });

  test('entity-wide in-use tuples include peer teams of the same entity, and explicit allowed-models policy overrides default', () => {
    const { root, home, team } = makeScene({ extraTeam: true });
    const worker = team.seats.find((s) => s.name === 'worker')!;

    // Peer team "beta" uses codex/openai/GPT Sol/6.1, so that tuple is in-use for acme-ent
    const peerTuple = checkStaffingLimits({
      home, root, team, now: NOW,
      seat: { ...worker, cli: 'codex', vendor: 'openai', model: 'GPT Sol', version: '6.1', launch: 'codex -m gpt-6.1-sol' },
    });
    expect(peerTuple).toBeNull();

    // Unused tuple (Claude Opus 5.5) is refused
    const unused = checkStaffingLimits({
      home, root, team, now: NOW,
      seat: { ...worker, model: 'Claude Opus', version: '5.5', launch: 'claude --model claude-opus-5-5' },
    });
    expect(unused).toContain('is outside entity limit allowed-models (in use:');

    // Explicit owner policy allows claude-opus-5-5
    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-models', value: ['claude-opus-5-5', 'claude-sonnet-5-5'],
    }, { now: NOW }).ok).toBe(true);
    const widened = checkStaffingLimits({
      home, root, team, now: NOW,
      seat: { ...worker, model: 'Claude Opus', version: '5.5', launch: 'claude --model claude-opus-5-5' },
    });
    expect(widened).toBeNull();
  });

  test('omitted version matches omitted version and does not silently match a different version', () => {
    const { root, home, team } = makeScene();
    const noVerTeam = { ...team, seats: team.seats.map((s) => ({ ...s, version: '' })) };
    const worker = noVerTeam.seats.find((s) => s.name === 'worker')!;

    // Same omitted version passes
    expect(checkStaffingLimits({ home, root, team: noVerTeam, now: NOW, seat: worker })).toBeNull();

    // Changing to version "5.5" when in-use tuple has omitted version is refused
    const changedVer = checkStaffingLimits({
      home, root, team: noVerTeam, now: NOW,
      seat: { ...worker, version: '5.5' },
    });
    expect(changedVer).toContain('is outside entity limit allowed-models (in use:');
  });

  test('lead swap to an unused model/vendor tuple is refused naming allowed-models and in-use tuples', async () => {
    const { root, home } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runSwap(['worker', 'claude-code', '--model', 'claude-opus-5-5', '--dry-run'], io, {
      home,
      now: () => NOW,
      sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
    });
    expect(code).toBe(1);
    expect(io.err).toContain('is outside entity limit allowed-models (in use:');
    expect(io.err).toContain('owner widens: team policy set --entity acme-ent allowed-models');
  });

  test('model-migration path (seats.<seat>.model=... .version=...) refuses unused Google model and allows in-use Google model', async () => {
    const { root, home } = makeScene();
    const yamlPath = join(root, '.agents', 'team.yaml');
    const baseYaml = `format: 1
project: acme
entity: acme-ent
session: acme
coordinator: lead
operator: lead
lobby: ${join(home, '.config', 'team', 'lobby')}
trust:
  - ${join(home, '.config', 'team', 'lobby')}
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
    name: neon
    cli: antigravity
    vendor: google
    model: Gemini Neon
    version: "4"
    launch: zsh ./account.sh agy --model=gemini-4-neon-medium
    cwd: .
`;
    writeFileSync(yamlPath, baseYaml);
    const opts = { home, now: () => NOW, modelCatalogue: () => ['gemini-4-hydrogen-medium'] };

    // Unused non-successor Google model (lower cost class, non-retired source) is refused for lead with owner widening command (no invalid --request hint)
    const denied = testIo(root, LEAD);
    const deniedCode = await runConfig(['set', 'seats.neon.model=Gemini 4 Hydrogen', '.version=4'], denied, opts);
    expect(deniedCode).toBe(1);
    expect(denied.err).toContain('is outside entity limit allowed-models (in use:');
    expect(denied.err).toContain('owner widens: team policy set --entity acme-ent allowed-models');
    expect(denied.err).not.toContain('--request');

    // Once another seat uses Gemini Hydrogen 4 (gemini-4-hydrogen-medium), migrating neon passes
    writeFileSync(yamlPath, `${baseYaml}  - role: builder
    name: hydrogen-peer
    cli: antigravity
    vendor: google
    model: Gemini Hydrogen
    version: "4"
    launch: zsh ./account.sh agy --model=gemini-4-hydrogen-medium
    cwd: .
`);
    const allowed = testIo(root, LEAD);
    const allowedCode = await runConfig(['set', 'seats.neon.model=Gemini 4 Hydrogen', '.version=4'], allowed, opts);
    expect(allowedCode, allowed.out + allowed.err).toBe(0);
  });

  test('explicit launch model ID is refused when no in-use seat has a verifiable launch model ID', () => {
    const { root, home, team } = makeScene();
    // All baseline seats use opaque wrapper launches with no verifiable launch model ID
    const opaqueTeam = {
      ...team,
      seats: team.seats.map((s) => ({ ...s, launch: 'zsh ./opaque-wrapper.sh' })),
    };
    const worker = opaqueTeam.seats.find((s) => s.name === 'worker')!;
    const refused = checkStaffingLimits({
      home, root, team: opaqueTeam, baselineTeam: opaqueTeam, now: NOW,
      seat: { ...worker, launch: 'claude --model claude-opus-5-5' },
    });
    expect(refused).not.toBeNull();
    expect(refused!).toContain('is outside entity limit allowed-models (in use:');
    expect(refused!).toContain('owner widens: team policy set --entity acme-ent allowed-models claude-opus-5-5');
  });

  test('unparseable pre-edit team record fails closed on lead config set (never falls back to edited team)', async () => {
    const { root, home } = makeScene();
    const yamlPath = join(root, '.agents', 'team.yaml');
    // Pre-edit file has an invalid field on worker (validateTeamFile fails), which setting seats.worker would clear
    const broken = `format: 1
project: acme
entity: acme-ent
session: acme
coordinator: lead
operator: lead
lobby: ${join(home, '.config', 'team', 'lobby')}
trust:
  - ${join(home, '.config', 'team', 'lobby')}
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
    bogus_field: true
`;
    writeFileSync(yamlPath, broken);
    const io = testIo(root, LEAD);
    const code = await runConfig(['unset', 'seats.worker.bogus_field'], io, { home, now: () => NOW, agents: () => [] });
    expect(code).not.toBe(0);
    expect(io.err).not.toContain('validated');
  });
});

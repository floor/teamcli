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

// OD-20261215-01 / 2accab6c8f removed the in-use-only default
// (seat-limits.ts:123-134). Only an explicit owner list restricts model IDs.
describe('unset allowed-models permits any model; explicit lists still bind', () => {
  test('lead add --like may introduce an unused model when allowed-models is unset', async () => {
    const { root, addSources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['builder-2', '--like', 'worker', '--model', 'claude-opus-5-5', '--dry-run'], io, addSources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.err).not.toContain('allowed-models');
  });

  test('temporary add permits both unused and already-declared models when allowed-models is unset', async () => {
    const { root, addSources } = makeScene();
    const okIo = testIo(root, LEAD);
    const okCode = await runAdd(['--temporary', '--like', 'worker', '--until', 'result:done.txt', '--dry-run'], okIo, addSources);
    expect(okCode, okIo.out + okIo.err).toBe(0);

    const unusedIo = testIo(root, LEAD);
    const unusedCode = await runAdd(['--temporary', '--like', 'worker', '--model', 'claude-opus-5-5', '--until', 'result:done.txt', '--dry-run'], unusedIo, addSources);
    expect(unusedCode, unusedIo.out + unusedIo.err).toBe(0);
    expect(unusedIo.err).not.toContain('allowed-models');
  });

  test('lead config may change model, vendor, declaration and launch when allowed-models is unset', async () => {
    const { root, home } = makeScene();
    const opts = { home, now: () => NOW, agents: () => [] };

    // Keeping current model (editing label) passes
    const keepIo = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.label', 'worker-renamed'], keepIo, opts), keepIo.err).toBe(0);

    // An unused model needs no owner card under the unset wildcard.
    const pricierIo = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.model', 'Claude Opus'], pricierIo, opts), pricierIo.out + pricierIo.err).toBe(0);
    expect(pricierIo.err).not.toContain('allowed-models');

    // Vendor changes remain subject to any explicit vendor cap, not in-use tuples.
    const vendorIo = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.vendor', 'openrouter'], vendorIo, opts), vendorIo.out + vendorIo.err).toBe(0);
    expect(vendorIo.err).not.toContain('allowed-models');

    // Whole-seat writes follow the same unset wildcard.
    const wholeIo = testIo(root, LEAD);
    const wholeBlock = '{role: builder, name: worker, cli: claude-code, vendor: anthropic, model: "Claude Opus", version: "5.5", launch: "claude --model claude-opus-5-5", cwd: "."}';
    expect(await runConfig(['set', 'seats.worker', wholeBlock], wholeIo, opts), wholeIo.out + wholeIo.err).toBe(0);
    expect(wholeIo.err).not.toContain('allowed-models');

    // An explicit launch model is not restricted to an already-declared ID.
    const launchIo = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.launch', 'claude --model claude-opus-5-5'], launchIo, opts), launchIo.out + launchIo.err).toBe(0);
    expect(launchIo.err).not.toContain('allowed-models');

    // Owner is unaffected
    const ownerIo = testIo(root, OWNER);
    expect(await runConfig(['set', 'seats.worker.model', 'Claude Opus'], ownerIo, opts), ownerIo.err).toBe(0);
  });

  test('unused and peer-team models pass by default, while an explicit allowed-models list binds', () => {
    const { root, home, team } = makeScene({ extraTeam: true });
    const worker = team.seats.find((s) => s.name === 'worker')!;

    // Peer team "beta" uses codex/openai/GPT Sol/6.1, so that tuple is in-use for acme-ent
    const peerTuple = checkStaffingLimits({
      home, root, team, now: NOW,
      seat: { ...worker, cli: 'codex', vendor: 'openai', model: 'GPT Sol', version: '6.1', launch: 'codex -m gpt-6.1-sol' },
    });
    expect(peerTuple).toBeNull();

    // An unused tuple (Claude Opus 5.5) also passes before a list is set.
    const unused = checkStaffingLimits({
      home, root, team, now: NOW,
      seat: { ...worker, model: 'Claude Opus', version: '5.5', launch: 'claude --model claude-opus-5-5' },
    });
    expect(unused).toBeNull();

    // Explicit owner policy allows claude-opus-5-5
    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-models', value: ['claude-opus-5-5', 'claude-sonnet-5-5'],
    }, { now: NOW }).ok).toBe(true);
    const widened = checkStaffingLimits({
      home, root, team, now: NOW,
      seat: { ...worker, model: 'Claude Opus', version: '5.5', launch: 'claude --model claude-opus-5-5' },
    });
    expect(widened).toBeNull();
    const excluded = checkStaffingLimits({
      home, root, team, now: NOW,
      seat: { ...worker, cli: 'codex', vendor: 'openai', model: 'GPT Sol', version: '6.1', launch: 'codex -m gpt-6.1-sol' },
    });
    expect(excluded).toContain('allowed-models');
    expect(excluded).toContain('owner widens: team policy set entity allowed-models gpt-6.1-sol --entity acme-ent');
  });

  test('unset allowed-models does not restrict a model by an already-declared version', () => {
    const { root, home, team } = makeScene();
    const noVerTeam = { ...team, seats: team.seats.map((s) => ({ ...s, version: '' })) };
    const worker = noVerTeam.seats.find((s) => s.name === 'worker')!;

    // Same omitted version passes
    expect(checkStaffingLimits({ home, root, team: noVerTeam, now: NOW, seat: worker })).toBeNull();

    // An explicit version needs no matching in-use tuple under the unset wildcard.
    const changedVer = checkStaffingLimits({
      home, root, team: noVerTeam, now: NOW,
      seat: { ...worker, version: '5.5' },
    });
    expect(changedVer).toBeNull();
  });

  test('lead swap may introduce an unused model when allowed-models is unset', async () => {
    const { root, home } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runSwap(['worker', 'claude-code', '--model', 'claude-opus-5-5', '--dry-run'], io, {
      home,
      now: () => NOW,
      sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
    });
    expect(code, io.out + io.err).toBe(0);
    expect(io.err).not.toContain('allowed-models');
  });

  test('model migration permits unused and already-declared models when allowed-models is unset', async () => {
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

    // An unused lower-class model is permitted without an in-use tuple.
    const unusedIo = testIo(root, LEAD);
    const unusedCode = await runConfig(['set', 'seats.neon.model=Gemini 4 Hydrogen', '.version=4'], unusedIo, opts);
    expect(unusedCode, unusedIo.out + unusedIo.err).toBe(0);
    expect(unusedIo.err).not.toContain('allowed-models');

    // Declaring the same model on a peer does not change the default decision.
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

  test('unset allowed-models needs no verifiable baseline launch, but an explicit list needs a verifiable target', () => {
    const { root, home, team } = makeScene();
    // All baseline seats use opaque wrapper launches with no verifiable launch model ID
    const opaqueTeam = {
      ...team,
      seats: team.seats.map((s) => ({ ...s, launch: 'zsh ./opaque-wrapper.sh' })),
    };
    const worker = opaqueTeam.seats.find((s) => s.name === 'worker')!;
    const permitted = checkStaffingLimits({
      home, root, team: opaqueTeam, baselineTeam: opaqueTeam, now: NOW,
      seat: { ...worker, launch: 'claude --model claude-opus-5-5' },
    });
    expect(permitted).toBeNull();
    expect(checkStaffingLimits({ home, root, team: opaqueTeam, now: NOW, seat: worker })).toBeNull();
    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-models', value: ['claude-sonnet-5-5'],
    }, { now: NOW }).ok).toBe(true);
    const unverifiable = checkStaffingLimits({ home, root, team: opaqueTeam, now: NOW, seat: worker });
    expect(unverifiable).toContain('allowed-models in force requires a verifiable launch model ID');
    expect(unverifiable).toContain('owner widens: team policy set entity allowed-models "*" --entity acme-ent');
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

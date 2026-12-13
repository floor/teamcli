import { execFileSync } from 'node:child_process';
import { intoRegistry, underRegistry } from './helpers/registry-team.ts';
import { teamConfigRecordPath } from '../src/registry/team-config-store.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T10:00:00Z');
const SESSION = 'add-model-vendor';
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureWorld(seatsYaml: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'add-model-vendor-')));
  created.push(base);
  const home = join(base, 'home');
  const root = join(base, 'proj');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  chmodSync(join(home, '.config'), 0o700);
  chmodSync(join(home, '.config', 'team'), 0o700);
  chmodSync(lobby, 0o700);

  const yaml = [
    'format: 1',
    'project: synth-proj',
    'visibility: private',
    `session: ${SESSION}`,
    'coordinator: orchestrator',
    'operator: orchestrator',
    `lobby: ${lobby}`,
    'trust:',
    `  - ${root}`,
    `  - ${lobby}`,
    'limits:',
    '  seats: 8',
    '  temporary: 2',
    'workspace:',
    '  mode: shared',
    'seats:',
    seatsYaml,
    '',
  ].join('\n');

  const teamPath = join(root, '.agents', 'team.yaml');
  writeFileSync(teamPath, yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  writeApproval(storePath('synth-proj', root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);
  upsertTeam(home, teamIdOf(root), {
    root,
    project: 'synth-proj',
    session: SESSION,
    entity: null,
    visibility: 'private',
    sessions: [SESSION],
    lobbies: { [SESSION]: lobby },
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  } as never);
  updateState(join(root, '.agents'), (state) => {
    state.sessions[SESSION] = {
      seats: {
        orchestrator: { pane: 'pane-lead', cli: 'claude-code', stage: 'ready', launched: { pid: 1001, at: NOW.toISOString() } },
      },
    } as never;
  });

  const sources = {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => [{ name: 'orchestrator', pane: 'pane-lead', status: 'idle' }],
    workspaces: () => [{ id: 'w1', title: 'orchestrator', panes: ['pane-lead'] }],
    launch: {
      createWorkspace: () => ({ pane: 'pane-new', workspace: 'w2' }),
      sendKeys: () => true,
      paneScreen: () => '',
      paneAlive: () => true,
      paneShellBack: () => false,
      paneForeground: () => [],
      paneProcesses: () => null,
      paneCwd: () => null,
      workspacePanes: () => [],
      workspaceClose: () => true,
      sleep: async () => {},
      now: () => NOW,
      secretStore: {
        read: async () => ({ ok: true, value: 'synthetic-key' }),
        lookupCommand: (name: string | { keychain: string }) => ({
          ok: true,
          command: `printf synthetic-${typeof name === 'string' ? name : name.keychain}`,
        }),
      },
    },
    doctor: {
      home,
      now: () => NOW,
      herdrVersion: () => '0.5.0',
      sessionRunning: () => true,
      agentList: () => [],
      version: () => '2.1.322',
      onPath: () => true,
      loggedIn: () => true,
    } satisfies DoctorSources,
  } as unknown as AddSources;

  return { home, root, sources };
}

const ANTHROPIC_AND_KIMI_SEATS = [
  '  - role: lead',
  '    name: orchestrator',
  '    cli: claude-code',
  '    vendor: anthropic',
  '    model: Claude Opus',
  '    version: "5.5"',
  '    display: Claude Opus 5.5',
  '    cwd: .',
  '    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions',
  '  - role: builder',
  '    name: worker-claude',
  '    cli: claude-code',
  '    vendor: anthropic',
  '    model: Claude Opus',
  '    version: "5.5"',
  '    display: Claude Opus 5.5',
  '    cwd: .',
  '    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions',
  '  - role: reviewer',
  '    name: reviewer-kimi',
  '    cli: claude-code',
  '    vendor: moonshot',
  '    model: Kimi K2.5',
  '    version: "2.5"',
  '    display: Kimi K2.5 2.5',
  '    cwd: .',
  '    launch: "ANTHROPIC_BASE_URL=https://api.kimi.ai/coding/ ANTHROPIC_AUTH_TOKEN={secret:kimi-api-key} ANTHROPIC_MODEL=kimi-k2.5 claude --dangerously-skip-permissions --model kimi-k2.5"',
].join('\n');

const ORCHESTRATOR_ONLY_SEATS = [
  '  - role: lead',
  '    name: orchestrator',
  '    cli: claude-code',
  '    vendor: anthropic',
  '    model: Claude Opus',
  '    version: "5.5"',
  '    display: Claude Opus 5.5',
  '    cwd: .',
  '    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions',
].join('\n');

describe('team add --like --model across profile vendors and native Claude models', () => {
  test.each([
    ['deepseek-flash', 'deepseek', 'DeepSeek Flash', '4.0', 'DeepSeek Flash 4.0', 'https://api.deepseek.com/anthropic', 'deepseek-api-key', 'deepseek-flash'],
    ['DeepSeek Flash 4.0', 'deepseek', 'DeepSeek Flash', '4.0', 'DeepSeek Flash 4.0', 'https://api.deepseek.com/anthropic', 'deepseek-api-key', 'deepseek-flash'],
    ['DeepSeek Flash V4.1', 'deepseek', 'DeepSeek Flash', '4.0', 'DeepSeek Flash 4.0', 'https://api.deepseek.com/anthropic', 'deepseek-api-key', 'deepseek-flash'],
    ['glm-5.3', 'zai', 'GLM', '5.3', 'GLM 5.3', 'https://api.z.ai/api/anthropic', 'glm-api-key', 'glm-5.3'],
    ['kimi-k2.5', 'moonshot', 'Kimi K2.5', '2.5', 'Kimi K2.5 2.5', 'https://api.kimi.ai/coding/', 'kimi-api-key', 'kimi-k2.5'],
  ])('--like worker-claude --model %s builds %s seat with profile vendor env', async (rawModel, _vendor, _model, _version, display, baseUrl, cred, modelId) => {
    const { root, sources } = fixtureWorld(ANTHROPIC_AND_KIMI_SEATS);
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['reviewer-new', '--like', 'worker-claude', '--model', rawModel, '--role', 'reviewer', '--dry-run'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('reviewer-new');
    expect(io.out).toContain(display);
    expect(io.out).toContain(`ANTHROPIC_BASE_URL=${baseUrl}`);
    expect(io.out).toContain('ANTHROPIC_AUTH_TOKEN=');
    expect(io.out).toContain(`printf synthetic-${cred}`);
    expect(io.out).not.toContain('/usr/bin/security');
    expect(io.out).toContain(`ANTHROPIC_MODEL=${modelId}`);
    expect(io.out).not.toMatch(/claude-deepseek\.sh|claude-glm\.sh|claude-kimi\.sh|team-deepseek/);
  });

  test('--like reviewer-kimi --model claude-opus-5-5 switches back to Anthropic Claude without vendor env', async () => {
    const { root, sources } = fixtureWorld(ANTHROPIC_AND_KIMI_SEATS);
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['reviewer-claude', '--like', 'reviewer-kimi', '--model', 'claude-opus-5-5', '--role', 'reviewer', '--dry-run'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('reviewer-claude');
    expect(io.out.toLowerCase()).toContain('claude opus 5.5');
    expect(io.out).toContain('--model claude-opus-5-5');
    expect(io.out).not.toContain('ANTHROPIC_BASE_URL=');
    expect(io.out).not.toContain('ANTHROPIC_AUTH_TOKEN=');
    expect(io.out).not.toContain('ANTHROPIC_MODEL=');
  });

  test('--like worker-claude --model no-such-model is still refused', async () => {
    const { root, sources } = fixtureWorld(ANTHROPIC_AND_KIMI_SEATS);
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['reviewer-bad', '--like', 'worker-claude', '--model', 'no-such-model', '--dry-run'], io, sources);
    expect(code).toBe(2);
    expect(io.err).toContain('unknown model');
  });
});

describe('team add --cli builds from profile default launch when no seat of that CLI exists to copy', () => {
  test.each([2, 4])('--cli inserts inside seats before later owner sections (indent=%s)', async indent => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const path = join(root, '.agents', 'team.yaml');
    const before = readFileSync(path, 'utf8').replace(ORCHESTRATOR_ONLY_SEATS,
      ORCHESTRATOR_ONLY_SEATS.split('\n').map(line => ' '.repeat(indent - 2) + line).join('\n'))
      + `# owner sections stay after seats\ngrant:\n  session: ${SESSION}\n  seat: orchestrator\n  scope: [up, down]\npolicies:\n  synthetic-word: {value: on, setter: owner, date: \"2026-12-13T10:00:00Z\", kind: advised, generation: 1, signature: fixture}\n`;
    writeFileSync(path, before);
    const io = testIo(root, { kind: 'owner' });
    expect(await runAdd(['architect', '--cli', 'codex', '--model', 'gpt-6.3-astra', '--dry-run'], io, sources), io.out + io.err).toBe(0);
    expect(io.out).toContain('gpt-6.3-astra');
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  test.each([{ registry: false, named: false }, { registry: true, named: false }, { registry: true, named: true }].flatMap(scene => [false, true].map(json => ({ ...scene, json }))))('--cli validation names the source path and YAML line (json=$json, registry=$registry, named=$named)', async ({ json, registry, named }) => {
    const { home, root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    if (registry) { execFileSync('git', ['init', '-q'], { cwd: root }); intoRegistry(root, home); }
    const io = testIo(root, { kind: 'owner' });
    const run = () => runAdd(['bad name', '--cli', 'codex', '--model', 'gpt-6.3-astra', '--dry-run', ...(json ? ['--json'] : []), ...(named ? ['--file', join(root, '.agents', 'team.yaml')] : [])], io, sources);
    expect(await (registry ? underRegistry(run) : run())).toBe(1);
    const message = json ? JSON.parse(io.out).error.message : io.err;
    expect(message).toContain(registry && !named ? teamConfigRecordPath(home, teamIdOf(root)) : join(root, '.agents', 'team.yaml'));
    if (registry && !named) expect(message).toContain('(team YAML)');
    expect(message).toMatch(/(?:line |:)\d+/);
  });

  test('--cli appends a map inside a flow seats sequence without swallowing its trailing section', async () => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const path = join(root, '.agents', 'team.yaml');
    const flow = JSON.stringify([{ name: 'orchestrator', role: 'lead', cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', launch: 'claude --model claude-opus-5-5' }]);
    writeFileSync(path, readFileSync(path, 'utf8').replace('seats:\n' + ORCHESTRATOR_ONLY_SEATS, 'seats: ' + flow) + '\nmachine:\n  swap_free_min: 500MB\n');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAdd(['architect', '--cli', 'codex', '--model', 'gpt-6.3-astra', '--dry-run'], io, sources), io.out + io.err).toBe(0);
  });

  test('--cli names an unreadable input YAML source and line before building a seat', async () => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const path = join(root, '.agents', 'team.yaml');
    writeFileSync(path, readFileSync(path, 'utf8') + '\nlimits:\n  - bad\n  seats: 2\n');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAdd(['architect', '--cli', 'codex', '--model', 'gpt-6.3-astra', '--dry-run'], io, sources)).toBe(2);
    expect(io.err).toContain(path);
    expect(io.err).toMatch(/(?:line |:)\d+/);
  });

  test('--cli claude-code --model deepseek-flash --role reviewer works on an orchestrator-only team', async () => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['reviewer-ds', '--cli', 'claude-code', '--model', 'deepseek-flash', '--role', 'reviewer', '--dry-run'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('reviewer-ds');
    expect(io.out).toContain('DeepSeek Flash 4.0');
    expect(io.out).toContain('ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic');
    expect(io.out).toContain('ANTHROPIC_AUTH_TOKEN=');
    expect(io.out).toContain('printf synthetic-deepseek-api-key');
    expect(io.out).not.toContain('/usr/bin/security');
    expect(io.out).toContain('ANTHROPIC_MODEL=deepseek-flash');
  });

  test('--cli claude-code --model claude-opus-5-5 --role reviewer works on an orchestrator-only team', async () => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['reviewer-opus', '--cli', 'claude-code', '--model', 'claude-opus-5-5', '--role', 'reviewer', '--dry-run'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('reviewer-opus');
    expect(io.out).toContain('Claude Opus 5.5');
    expect(io.out).toContain('--model claude-opus-5-5');
    expect(io.out).not.toContain('ANTHROPIC_BASE_URL=');
  });

  test('--cli claude-code --model no-such-model is refused', async () => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['reviewer-bad', '--cli', 'claude-code', '--model', 'no-such-model', '--role', 'reviewer', '--dry-run'], io, sources);
    expect(code).not.toBe(0);
    expect(io.err).toContain('unknown model');
  });

  test('admission is unchanged: unplaced caller running --cli is refused', async () => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const io = testIo(root, { kind: 'unplaced', reason: 'not inside a seat pane' });
    const code = await runAdd(['reviewer-unplaced', '--cli', 'claude-code', '--model', 'deepseek-flash', '--role', 'reviewer', '--dry-run'], io, sources);
    expect(code).toBe(1);
    expect(io.out + io.err).toContain('unplaced');
  });
});

describe('explicit vendor constraints on --cli', () => {
  test.each([
    ['deepseek-flash', 'not-a-vendor', false],
    ['deepseek-flash', 'anthropic', false],
    ['claude-opus-5-5', 'not-a-vendor', false],
    ['claude-opus-5-5', 'deepseek', false],
    ['deepseek-flash', 'moonshot', false],
    ['deepseek-flash', 'not-a-vendor', true],
    ['deepseek-flash', 'anthropic', true],
  ] as const)('refuses model %s with vendor %s (json=%s) without edits or launch preflight', async (model, vendor, json) => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const file = join(root, '.agents', 'team.yaml');
    const before = readFileSync(file, 'utf8');
    let preflights = 0;
    sources.doctor = {
      ...sources.doctor,
      loggedIn() { preflights++; return true; },
    };
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd([
      'review-seat', '--cli', 'claude-code', '--model', model, '--vendor', vendor,
      '--role', 'reviewer', '--dry-run', ...(json ? ['--json'] : []),
    ], io, sources);
    expect(code).toBe(1);
    if (json) expect(JSON.parse(io.out).error.message).toContain('--vendor');
    else expect(io.err).toContain('--vendor');
    expect(preflights).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  test.each([
    ['claude-opus-5-5', 'anthropic', 'Claude Opus 5.5'],
    ['deepseek-flash', 'deepseek', 'DeepSeek Flash 4.0'],
    ['deepseek-flash', 'DEEPSEEK', 'DeepSeek Flash 4.0'],
  ])('accepts model %s with compatible vendor %s', async (model, vendor, display) => {
    const { root, sources } = fixtureWorld(ORCHESTRATOR_ONLY_SEATS);
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd([
      'review-seat', '--cli', 'claude-code', '--model', model, '--vendor', vendor,
      '--role', 'reviewer', '--dry-run',
    ], io, sources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).toContain(display);
    if (vendor === 'anthropic') expect(io.out).not.toContain('ANTHROPIC_AUTH_TOKEN=');
    else {
      expect(io.out).toContain('printf synthetic-deepseek-api-key');
      expect(io.out).not.toContain('/usr/bin/security');
    }
  });
});

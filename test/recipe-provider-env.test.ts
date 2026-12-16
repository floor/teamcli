// Recipe provider environment preservation and startup model-provenance refusal
// across add, swap, and restart. Synthetic homes, accounts, recipes, and screens only.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import { runSwap, type SwapCommandOptions } from '../src/commands/swap.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import type { Launch } from '../src/commands/up.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { cliHookSettingsPath } from '../src/launch/cli-hook.ts';
import { launchProgram } from '../src/launch/line.ts';
import { upPlan } from '../src/launch/plan.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { readState, updateState, emptySession } from '../src/state.ts';
import { modelDiffers, signedSeatModel } from '../src/status/statusline.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { stopIoFor } from './helpers/stop-io.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-16T19:00:00Z');
const SESSION = 'recipe-env-test';
const STOCK_OPUS_SCREEN = readFileSync(
  new URL('./fixtures/claude-code/2.1.302/idle.txt', import.meta.url),
  'utf8',
);
const DEEPSEEK_BANNER_SCREEN = ` ▐▛███▛█   Claude Code v2.1.302
▝▜██████▀  deepseek-flash · API Usage Billing
 ▝▝   ▝▝   /synthetic/project

─────────────────────────────────────────────────────
❯\u00a0Try "write a test"
─────────────────────────────────────────────────────

  ⏵⏵ bypass permissions on (shift+tab to cycle)
`;
const WRONG_DEEPSEEK_BANNER_SCREEN = DEEPSEEK_BANNER_SCREEN.replace(
  'deepseek-flash · API Usage Billing',
  'deepseek-chat · API Usage Billing',
);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const syntheticSecretStore = {
  read: async () => ({ ok: true as const, value: 'synthetic-token' }),
  lookupCommand: (name: string | { keychain: string; secret?: string }) => ({
    ok: true as const,
    command: `printf synthetic-${typeof name === 'string' ? name : name.keychain}`,
  }),
};

function makeWorld(opts: {
  donorWithLauncher?: boolean;
  includeWorker?: 'anthropic' | 'deepseek-launcher' | 'none';
  withAccounts?: boolean;
} = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'recipe-provider-env-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const donorRoot = join(base, 'donor');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(donorRoot, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, '.config', 'team', 'entities', 'demo'), { recursive: true, mode: 0o700 });
  keyOf(home);
  expect(writePolicySet(home, { level: 'entity', target: 'demo', name: 'allowed-models', value: '*' }, { now: NOW }).ok).toBe(true);

  if (opts.withAccounts !== false) {
    writeFileSync(
      join(home, '.config', 'team', 'entities', 'demo', 'accounts.yaml'),
      `format: 1
accounts:
  deepseek:
    provider: deepseek
    endpoint: https://api.deepseek.com/anthropic
    keychain: deepseek-api-key
    default_model: deepseek-flash
    effort_default: high
`,
      { mode: 0o600 },
    );
  }

  const workerStanza = opts.includeWorker === 'deepseek-launcher'
    ? `  - name: worker
    role: builder
    cli: claude-code
    vendor: deepseek
    launcher: claude-code
    model: DeepSeek Flash
    version: "4.0"
    display: DeepSeek Flash 4.0
    cwd: .
    launch: claude
`
    : opts.includeWorker === 'anthropic'
      ? `  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    display: Claude Opus 5.5
    cwd: .
    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions
`
      : '';

  const yaml = `format: 1
project: ${SESSION}
entity: demo
session: ${SESSION}
visibility: public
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
${workerStanza}`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  writeApproval(storePath(SESSION, root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);

  updateState(join(root, '.agents'), (file) => {
    const sess = (file.sessions[SESSION] = emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'fixture-pane-lead', workspace: 'fixture-ws-lead' };
    if (opts.includeWorker && opts.includeWorker !== 'none') {
      sess.seats.worker = {
        stage: 'ready',
        pane: 'fixture-pane-worker-old',
        workspace: 'fixture-ws-worker-old',
        launched: { shell: 100, cli: [101] },
      };
    }
  });

  upsertTeam(home, teamIdOf(root), {
    root,
    project: SESSION,
    session: SESSION,
    entity: 'demo',
    lobby,
    lifecycle: 'running',
    roster: [],
  });

  if (opts.donorWithLauncher !== false) {
    const donorYaml = `format: 1
project: donor-team
entity: demo
session: donor-team
visibility: public
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${donorRoot}
  - ${lobby}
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
  - name: donor-deepseek
    role: reviewer
    cli: claude-code
    vendor: deepseek
    launcher: claude-code
    model: DeepSeek Flash
    version: "4.0"
    display: DeepSeek Flash 4.0
    cwd: .
    launch: claude
`;
    writeFileSync(join(donorRoot, '.agents', 'team.yaml'), donorYaml);
    upsertTeam(home, teamIdOf(donorRoot), {
      root: donorRoot,
      project: 'donor-team',
      session: 'donor-team',
      entity: 'demo',
      lobby,
      lifecycle: 'running',
      roster: [],
    });
  }

  return { home, root, donorRoot, lobby, team: parsed.team };
}

function makeAddHarness(home: string, newScreen: string) {
  const ran: string[] = [];
  const closed: string[] = [];
  const renamed: string[] = [];
  let createdCount = 0;
  let newPaneLive = false;
  let newPaneName: string | null = null;
  let now = NOW.getTime();
  const sources: AddSources = {
    home,
    now: () => new Date(now),
    sessionState: () => 'running',
    workspaces: () => [
      { id: 'fixture-ws-lead', title: 'lead' },
      ...(newPaneLive ? [{ id: `fixture-ws-new-${createdCount}`, title: newPaneName ?? '' }] : []),
    ],
    agents: () => [
      { name: 'lead', agent: 'claude-code', pane: 'fixture-pane-lead', workspace: 'fixture-ws-lead', status: 'idle', cwd: '.' },
      ...(newPaneLive
        ? [{ name: newPaneName, agent: 'claude', pane: `fixture-pane-new-${createdCount}`, workspace: `fixture-ws-new-${createdCount}`, status: 'idle', cwd: '.' }]
        : []),
    ],
    machine: () => ({ load: 0.1, cores: 4, loadPerCore: 0.025, memoryFree: 8e9, diskFree: 50e9, swapTotal: 0, swapFree: 0, swapUsed: 0 }),
    launch: {
      sessionState: () => 'running',
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace: () => {
        createdCount += 1;
        newPaneLive = true;
        newPaneName = null;
        return { workspace: `fixture-ws-new-${createdCount}`, pane: `fixture-pane-new-${createdCount}` };
      },
      paneRun: (_session, _pane, command) => {
        ran.push(command);
        return true;
      },
      renameAgent: (_session, _pane, name) => {
        renamed.push(name);
        newPaneName = name;
        return true;
      },
      closeWorkspace: (_session, workspace) => {
        closed.push(workspace);
        if (workspace === `fixture-ws-new-${createdCount}`) newPaneLive = false;
        return true;
      },
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [
        'fixture-pane-lead',
        ...(newPaneLive ? [`fixture-pane-new-${createdCount}`] : []),
      ],
      agents: () => [
        { name: 'lead', agent: 'claude-code', pane: 'fixture-pane-lead', workspace: 'fixture-ws-lead', status: 'idle', cwd: '.' },
        ...(newPaneLive
          ? [{ name: newPaneName, agent: 'claude', pane: `fixture-pane-new-${createdCount}`, workspace: `fixture-ws-new-${createdCount}`, status: 'idle', cwd: '.' }]
          : []),
      ],
      pressEnter: () => true,
      paneText: () => newScreen,
      shellBack: () => false,
      foreground: () => ['claude'],
      processInfo: () => ({ shell: 200, foreground: [201] }),
      paneCwd: () => null,
      workspacePanes: (_session, workspace) => (newPaneLive && workspace === `fixture-ws-new-${createdCount}` ? [`fixture-pane-new-${createdCount}`] : []),
      sleep: async (ms) => { now += ms; },
      now: () => new Date(now),
      secretStore: syntheticSecretStore,
    },
    doctor: {
      home,
      herdrVersion: () => '0.7.1',
      sessionRunning: () => true,
      version: () => '2.1.302',
      onPath: () => true,
      loggedIn: () => true,
      now: () => new Date(now),
    },
  };
  return { sources, ran, closed, renamed };
}

function makeRestartHarness(home: string, oldScreen: string, newScreen: string) {
  const ran: string[] = [];
  const closed: string[] = [];
  const renamed: string[] = [];
  let now = NOW.getTime();
  let oldOpen = true;
  let oldShelled = false;
  let createdCount = 0;
  const newPanes = new Map<string, { workspace: string; name: string | null; text: string }>();

  const agents = (): HerdrAgent[] => [
    { name: 'lead', agent: 'claude', pane: 'fixture-pane-lead', workspace: 'fixture-ws-lead', status: 'idle', cwd: '.' },
    ...(oldOpen && !oldShelled
      ? [{ name: 'worker', agent: 'claude', pane: 'fixture-pane-worker-old', workspace: 'fixture-ws-worker-old', status: 'idle', cwd: '.' }]
      : []),
    ...[...newPanes.entries()].map(([pane, info]) => ({
      name: info.name,
      agent: 'claude',
      pane,
      workspace: info.workspace,
      status: 'idle',
      cwd: '.',
    })),
  ];

  const closeWorkspace = (_session: string, workspace: string): boolean => {
    closed.push(workspace);
    if (workspace === 'fixture-ws-worker-old') oldOpen = false;
    for (const [pane, info] of newPanes) {
      if (info.workspace === workspace) newPanes.delete(pane);
    }
    return true;
  };

  const downLaunch: DownLaunch = {
    paneText: (_session, pane) => (pane === 'fixture-pane-worker-old' ? oldScreen : newPanes.get(pane)?.text ?? newScreen),
    typeText: () => true,
    pressEnter: () => true,
    pressKey: () => true,
    shellBack: () => oldShelled,
    closeWorkspace,
    stopSession: () => true,
    sessionUp: () => true,
    kill: () => true,
    sleep: async (ms) => { now += ms; },
    stopIo: (_session, pane) => stopIoFor({
      processes: () => (pane === 'fixture-pane-worker-old'
        ? (oldShelled ? { shell: 100, foreground: [100] } : { shell: 100, foreground: [101] })
        : { shell: 200, foreground: [201] }),
      screen: () => (pane === 'fixture-pane-worker-old' ? (oldShelled ? 'user@host project % ' : oldScreen) : newPanes.get(pane)?.text ?? newScreen),
      signal: () => {
        if (pane === 'fixture-pane-worker-old') oldShelled = true;
        return 'sent';
      },
      panesOf: (workspace) => (workspace === 'fixture-ws-worker-old' ? ['fixture-pane-worker-old'] : []),
    }),
  };

  const upLaunch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => {
      createdCount += 1;
      const pane = `fixture-pane-new-${createdCount}`;
      const workspace = `fixture-ws-new-${createdCount}`;
      newPanes.set(pane, { workspace, name: null, text: newScreen });
      return { pane, workspace };
    },
    paneRun: (_session, _pane, command) => {
      ran.push(command);
      return true;
    },
    renameAgent: (_session, pane, name) => {
      renamed.push(name);
      const slot = newPanes.get(pane);
      if (slot) slot.name = name;
      return true;
    },
    closeWorkspace,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => agents().map((a) => a.pane),
    agents,
    pressEnter: () => true,
    paneText: (_session, pane) => (pane === 'fixture-pane-worker-old' ? oldScreen : newPanes.get(pane)?.text ?? newScreen),
    shellBack: () => false,
    foreground: () => ['claude'],
    processInfo: (_session, pane) => (pane === 'fixture-pane-worker-old'
      ? (oldShelled ? { shell: 100, foreground: [100] } : { shell: 100, foreground: [101] })
      : { shell: 200, foreground: [201] }),
    paneCwd: () => null,
    workspacePanes: (_session, workspace) => [...newPanes.entries()].filter(([, info]) => info.workspace === workspace).map(([p]) => p),
    sleep: async (ms) => { now += ms; },
    now: () => new Date(now),
    secretStore: syntheticSecretStore,
  };

  const doctor: DoctorSources = {
    home,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    version: () => '2.1.302',
    onPath: () => true,
    loggedIn: () => true,
    now: () => new Date(now),
  };

  const sources: RestartSources = {
    home,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents,
    workspaces: () => [
      { id: 'fixture-ws-lead', label: 'lead' },
      ...(oldOpen ? [{ id: 'fixture-ws-worker-old', label: 'worker' }] : []),
      ...[...newPanes.values()].map((info) => ({ id: info.workspace, label: info.name ?? '' })),
    ],
    alive: () => true,
    screen: () => ({ kind: 'idle' }),
    screenText: (_session, pane) => (pane === 'fixture-pane-worker-old' ? oldScreen : newPanes.get(pane)?.text ?? newScreen),
    status: () => 'idle',
    foreground: (_session, pane) => (pane === 'fixture-pane-worker-old' && oldShelled ? ['zsh'] : ['claude']),
    now: () => new Date(now),
    sleep: async (ms) => { now += ms; },
    launch: downLaunch,
    upLaunch,
    doctor,
  };

  return { sources, ran, closed, renamed };
}

describe('part 1: recipe and swap preserve provider environment', () => {
  test('add --recipe copies a shipped-launcher entity donor without dropping launcher or provider env', async () => {
    const { home, root } = makeWorld({ donorWithLauncher: true });
    const harness = makeAddHarness(home, DEEPSEEK_BANNER_SCREEN);
    const io = testIo(root, { kind: 'owner' });

    const code = await runAdd(
      ['builder-deepseek', '--recipe', 'claude-code:deepseek-flash', '--role', 'builder'],
      io,
      harness.sources,
    );

    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const yaml = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
    const stanza = yaml.slice(yaml.indexOf('name: builder-deepseek'));
    expect(stanza).toContain('launcher: claude-code');
    expect(harness.ran).toHaveLength(1);
    expect(harness.ran[0]).toContain('ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic');
    expect(harness.ran[0]).toContain('ANTHROPIC_MODEL=deepseek-flash');

    const settings = JSON.parse(readFileSync(cliHookSettingsPath(join(root, '.agents'), SESSION, 'builder-deepseek'), 'utf8')) as {
      env?: Record<string, string>;
    };
    expect(settings.env?.ANTHROPIC_BASE_URL).toBe('https://api.deepseek.com/anthropic');
    expect(settings.env?.ANTHROPIC_MODEL).toBe('deepseek-flash');
  });

  test('swap queue --to copies a shipped-launcher entity donor without dropping launcher or provider env', async () => {
    const { home, root } = makeWorld({ donorWithLauncher: true, includeWorker: 'anthropic' });
    expect(writePolicySet(home, { level: 'entity', target: 'demo', name: 'models', value: '*=!anthropic' }, { now: NOW }).ok).toBe(true);
    const harness = makeRestartHarness(home, STOCK_OPUS_SCREEN, DEEPSEEK_BANNER_SCREEN);
    const opts: SwapCommandOptions = { home, now: NOW, sources: harness.sources, secretStore: syntheticSecretStore };

    const qIo = testIo(root, { kind: 'owner' });
    const qCode = await runSwap(['queue', 'worker', '--to', 'claude-code:deepseek-flash'], qIo, opts);
    expect(qCode, `${qIo.out}\n${qIo.err}`).toBe(0);
    expect(readState(join(root, '.agents')).swaps?.worker?.to.launcher).toBe('claude-code');

    const runIo = testIo(root, { kind: 'owner' });
    const runCode = await runSwap(['now', 'worker'], runIo, opts);
    expect(runCode, `${runIo.out}\n${runIo.err}`).toBe(0);
    const yaml = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
    const worker = yaml.slice(yaml.indexOf('name: worker'));
    expect(worker).toContain('launcher: claude-code');
    expect(harness.ran).toHaveLength(1);
    expect(harness.ran[0]).toContain('ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic');
    expect(harness.ran[0]).toContain('ANTHROPIC_MODEL=deepseek-flash');
  });

  test('preset swap from Anthropic to another Claude provider does not keep Anthropic launch or drop launcher', async () => {
    const { home, root } = makeWorld({ donorWithLauncher: false, includeWorker: 'anthropic' });
    const harness = makeRestartHarness(home, STOCK_OPUS_SCREEN, DEEPSEEK_BANNER_SCREEN);
    const io = testIo(root, { kind: 'owner' });

    const code = await runSwap(
      ['worker', 'claude-code', '--vendor', 'deepseek', '--model', 'deepseek-flash', '--dry-run', '--json'],
      io,
      { home, now: NOW, sources: harness.sources, secretStore: syntheticSecretStore },
    );

    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const doc = JSON.parse(io.out) as { changes: { launcher: { to: string | null }; launch: { to: string } } };
    expect(doc.changes.launcher.to).toBe('claude-code');
    expect(doc.changes.launch.to).not.toContain('--model deepseek-flash');
  });

  test('upPlan refuses a non-Anthropic claude-code shipped launcher when home or account is missing', () => {
    const { root, team } = makeWorld({ includeWorker: 'deepseek-launcher', withAccounts: false });
    const worker = team.seats.find((s) => s.name === 'worker')!;
    const stepsNoHome = upPlan({
      root,
      session: SESSION,
      sessionRunning: true,
      watchAlive: true,
      team,
      seats: [{
        name: worker.name,
        cli: worker.cli,
        launch: worker.launch,
        launcher: worker.launcher,
        role: worker.role,
        vendor: worker.vendor,
        cwd: root,
        label: worker.name,
        displayAgent: 'Claude Code',
        model: worker.model,
        version: worker.version,
        repairLine: 'team restart worker',
        stopped: false,
        rules: 'synthetic rules',
        sessionName: worker.name,
      }],
    });
    expect(stepsNoHome.some((step) => step.do?.do === 'refuse')).toBe(true);
    expect(stepsNoHome.some((step) => step.do?.do === 'launch')).toBe(false);
  });
});

describe('part 2: startup model provenance refuses wrong model and leaves seat stopped', () => {
  test('launchProgram parses quoted env lookups with spaces and signedSeatModel catches stock native Opus banner', () => {
    const providerCmd =
      'ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic ANTHROPIC_MODEL=deepseek-flash ' +
      'ANTHROPIC_AUTH_TOKEN="$(printf synthetic-deepseek-api-key)" claude --dangerously-skip-permissions';
    expect(launchProgram(providerCmd)).toBe('claude');

    const seat = { cli: 'claude-code', model: 'DeepSeek Flash', version: '4.0', launch: providerCmd };
    const nativeFallback = signedSeatModel(seat, STOCK_OPUS_SCREEN);
    expect(nativeFallback).toEqual({ model: 'Claude Opus', version: '5.5' });
    expect(modelDiffers(nativeFallback, seat)).toBe(true);

    const bareSeat = { cli: 'claude-code', model: 'DeepSeek Flash', version: '4.0', launch: 'claude --dangerously-skip-permissions' };
    expect(signedSeatModel(bareSeat, STOCK_OPUS_SCREEN)).toEqual({ model: 'Claude Opus', version: '5.5' });

    const matched = signedSeatModel(seat, DEEPSEEK_BANNER_SCREEN);
    expect(matched).toEqual({ model: 'DeepSeek Flash', version: '4.0' });
    expect(modelDiffers(matched, seat)).toBe(false);

    const wrongProvider = signedSeatModel(seat, WRONG_DEEPSEEK_BANNER_SCREEN);
    expect(wrongProvider).not.toBeNull();
    expect(modelDiffers(wrongProvider, seat)).toBe(true);
  });

  test('add refuses when launched screen shows native Claude Opus instead of declared DeepSeek, leaves seat stopped, and names both models', async () => {
    for (const jsonFlag of [false, true]) {
      const { home, root } = makeWorld({ donorWithLauncher: true });
      const harness = makeAddHarness(home, STOCK_OPUS_SCREEN);
      const io = testIo(root, { kind: 'owner' });

      const code = await runAdd(
        ['builder-deepseek', '--recipe', 'claude-code:deepseek-flash', '--role', 'builder', ...(jsonFlag ? ['--json'] : [])],
        io,
        harness.sources,
      );

      expect(code, `json=${jsonFlag}\n${io.out}\n${io.err}`).toBe(1);
      expect(harness.renamed).toEqual([]);
      expect(harness.closed).toContain('fixture-ws-new-1');
      expect(readState(join(root, '.agents')).sessions[SESSION]?.seats['builder-deepseek']).toBeUndefined();
      const combined = `${io.out}\n${io.err}`;
      expect(combined).toContain('Claude Opus 5.5');
      expect(combined).toContain('DeepSeek Flash 4.0');
    }
  });

  test('restart refuses when launched screen shows native Claude Opus instead of declared DeepSeek, leaves seat stopped, and names both models', async () => {
    const { home, root } = makeWorld({ donorWithLauncher: false, includeWorker: 'deepseek-launcher' });
    const harness = makeRestartHarness(home, DEEPSEEK_BANNER_SCREEN, STOCK_OPUS_SCREEN);
    const io = testIo(root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, harness.sources);

    expect(code, `${io.out}\n${io.err}`).toBe(1);
    expect(harness.renamed).toEqual([]);
    expect(harness.closed).toContain('fixture-ws-new-1');
    expect(readState(join(root, '.agents')).sessions[SESSION]?.seats.worker).toBeUndefined();
    const combined = `${io.out}\n${io.err}`;
    expect(combined).toContain('Claude Opus 5.5');
    expect(combined).toContain('DeepSeek Flash 4.0');
  });

  test('swap refuses when launched screen shows native Claude Opus instead of declared DeepSeek, leaves seat stopped, and names both models', async () => {
    const { home, root } = makeWorld({ donorWithLauncher: true, includeWorker: 'anthropic' });
    const harness = makeRestartHarness(home, STOCK_OPUS_SCREEN, STOCK_OPUS_SCREEN);
    const io = testIo(root, { kind: 'owner' });

    const code = await runSwap(
      ['worker', 'claude-code', '--vendor', 'deepseek', '--model', 'deepseek-flash'],
      io,
      { home, now: NOW, sources: harness.sources, secretStore: syntheticSecretStore },
    );

    expect(code, `${io.out}\n${io.err}`).toBe(1);
    expect(harness.renamed).toEqual([]);
    // Only the mismatched launch ran: the seat is left stopped rather than relaunching the old model.
    expect(harness.ran).toHaveLength(1);
    expect(harness.closed).toContain('fixture-ws-new-1');
    expect(readState(join(root, '.agents')).sessions[SESSION]?.seats.worker).toBeUndefined();
    const combined = `${io.out}\n${io.err}`;
    expect(combined).toContain('Claude Opus 5.5');
    expect(combined).toContain('DeepSeek Flash 4.0');
  });
});

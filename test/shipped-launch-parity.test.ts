import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprints } from '../src/approve/fingerprint.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { installCliHooks } from '../src/launch/cli-hook.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { upPlan } from '../src/launch/plan.ts';
import { launcherFieldsOf } from '../src/launchers/shipped.ts';
import { shellQuote } from '../src/profiles/profile.ts';
import type { SecretStore } from '../src/secrets/store.ts';
import { discardFixtures } from './fixture-cleanup.ts';

const fixtures: string[] = [];
afterEach(() => discardFixtures(fixtures));

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'shipped-parity-'));
  fixtures.push(base);
  // The account home sits beside the checkout, as on a machine: a seat's scratch folder under the
  // home is refused inside its checkout (74ed10d1e). Explicit modes keep the scene umask-free.
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const cwd = join(root, 'work');
  const bin = join(root, 'bin');
  const identity = join(home, '.config', 'team', 'entities', 'example');
  mkdirSync(identity, { recursive: true, mode: 0o700 });
  for (const dir of [cwd, bin]) mkdirSync(dir, { recursive: true, mode: 0o755 });
  writeFileSync(join(identity, 'identity.yaml'), [
    'github:', '  account: example', '  author_name: Example Seat', '  author_email: seat@example.test',
    '  keychain: example-github', '  secret: EXAMPLE_GITHUB',
  ].join('\n'), { mode: 0o600 });
  const probe = join(root, 'argv.js');
  writeFileSync(probe, [
    'console.log(JSON.stringify({',
    '  argv: process.argv.slice(2), cwd: process.cwd(),',
    '  names: Object.keys(process.env).filter((key) => /^(?:GH_|GITHUB_|GIT_|CLAUDE_CODE_ENABLE_PROMPT_|POWERLEVEL9K_|AGENT_UNATTENDED|FIXTURE_DEFAULT)/.test(key)).sort(),',
    '  bound: process.env.GH_TOKEN === "github_pat_fixture",',
    '}));',
  ].join('\n'));
  for (const executable of ['codex', 'claude', 'muse']) {
    writeFileSync(join(bin, executable), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(probe)} "$@"\n`, { mode: 0o700 });
  }
  const legacy = join(root, 'legacy.sh');
  writeFileSync(legacy, [
    'unset GITHUB_TOKEN',
    'export GH_TOKEN=github_pat_fixture GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture',
    'export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture',
    'export GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=fixture GIT_CONFIG_VALUE_0=',
    'export GIT_CONFIG_KEY_1=fixture GIT_CONFIG_VALUE_1=fixture GIT_CONFIG_KEY_2=fixture GIT_CONFIG_VALUE_2=fixture',
    'export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false POWERLEVEL9K_DISABLE_GITSTATUS=true',
    'exec "$@"',
  ].join('\n'));
  const lookups: unknown[] = [];
  const store: SecretStore = {
    read: async () => { throw new Error('a dry run must not read the store'); },
    lookupCommand: (entry) => {
      lookups.push(entry);
      return { ok: true, command: 'printf %s github_pat_fixture' };
    },
  };
  // Use only the synthetic parent environment. The probe returns names and one boolean.
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, FIXTURE_DEFAULT: 'present', GH_TOKEN: 'inherited', GITHUB_TOKEN: 'inherited' };
  return { root, home, cwd, legacy, store, lookups, env };
}

type Fixture = ReturnType<typeof fixture>;
type Probe = { argv: string[]; cwd: string; names: string[]; bound: boolean };
type SeatWords = {
  launcher: string; vendor: string; model: string; version: string;
  old: string; direct: string; role?: string; effort?: string; mode?: 'default' | 'bypass';
};

function definition(f: Fixture, words: SeatWords, shipped: boolean) {
  const text = [
    'format: 1', 'project: sample', 'entity: example', 'session: sample', 'operator: worker',
    'workspace: {mode: shared}', 'seats:',
    `  - role: ${words.role ?? 'implementer'}`, '    name: worker',
    `    cli: ${words.launcher}`, `    vendor: ${words.vendor}`, `    model: ${words.model}`, `    version: "${words.version}"`,
    '    cwd: work', '    inbound: accept',
    `    launch: ${JSON.stringify(shipped ? words.direct : `/bin/sh ${f.legacy} ${words.old}`)}`,
    ...(shipped ? [
      `    launcher: ${words.launcher}`, '    git_identity: entity',
      ...(words.mode === undefined ? [] : [`    permission_mode: ${words.mode}`]),
      ...(words.effort === undefined ? [] : [`    effort: ${words.effort}`]),
    ] : []),
    ...(words.role === 'orchestrator' ? ['    leads: true'] : [
      '  - role: orchestrator', '    name: coordinator', '    leads: true', '    cli: codex',
      '    vendor: openai', '    model: GPT Sol', '    version: "6.1"', '    launch: codex',
    ]),
  ].join('\n');
  const made = validateTeamFile(text, { root: f.root, home: f.home });
  if (!made.ok) throw new Error(made.errors.map((error) => error.message).join('\n'));
  return made.team;
}

function plan(f: Fixture, words: SeatWords, shipped: boolean, store: SecretStore | null = f.store) {
  const team = definition(f, words, shipped);
  const seat = team.seats[0]!;
  const dir = join(f.root, '.agents');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return upPlan({
    root: f.root, home: f.home, team, session: 'sample', sessionRunning: true, watchAlive: true, watchLabel: 'watch',
    cliHooks: installCliHooks(dir, 'sample', [seat], undefined, f.root, 'team'),
    secretStore: store,
    seats: [{ ...seat, ...launcherFieldsOf(seat), rules: 'fixture rules', cwd: f.cwd, label: 'worker', repairLine: 'fixture repair' }],
  });
}

function run(f: Fixture, words: SeatWords, shipped: boolean) {
  const steps = plan(f, words, shipped);
  const step = steps.find((one) => one.do?.do === 'launch');
  if (step?.kind !== 'run' || step.do?.do !== 'launch') throw new Error(JSON.stringify(steps.filter((one) => one.do?.do === 'refuse')));
  const line = step.argv.at(-1)!;
  const child = Bun.spawnSync(['/bin/sh', '-c', line], { cwd: step.do.cwd!, env: f.env, stderr: 'pipe' });
  if (child.exitCode !== 0) throw new Error(`fixture launch failed with ${child.exitCode}`);
  const result = JSON.parse(child.stdout.toString()) as Probe;
  const at = result.argv.indexOf('--settings');
  const settings = at === -1 ? undefined : readFileSync(result.argv[at + 1]!, 'utf8');
  return { launch: step.do, result, settings };
}

const muse: SeatWords = {
  launcher: 'muse', vendor: 'meta', model: 'Muse Wonder', version: '1.0',
  old: 'muse --yolo --model muse-wonder-1.0', direct: 'muse', mode: 'bypass',
};
const codex: SeatWords = {
  launcher: 'codex', vendor: 'openai', model: 'GPT Sol', version: '6.1',
  old: 'codex', direct: 'codex', mode: 'bypass',
};
const claude: SeatWords = {
  launcher: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5',
  old: 'claude --model opus --resume 00000000-0000-4000-8000-000000000001 --dangerously-skip-permissions --dangerously-load-development-channels server:team-inbox',
  direct: 'claude --resume 00000000-0000-4000-8000-000000000001',
  role: 'orchestrator', mode: 'bypass',
};

const extraEnvironmentNames = [
  'GH_CONFIG_DIR', 'GIT_CONFIG_KEY_3', 'GIT_CONFIG_KEY_4', 'GIT_CONFIG_VALUE_3', 'GIT_CONFIG_VALUE_4', 'GIT_TERMINAL_PROMPT',
];

test.each([muse, { ...muse, role: 'tester' }, { ...codex, role: 'reviewer' }, claude])('the shipped $launcher preserves the launch contract up to named differences', (words) => {
  const f = fixture();
  const { result: before, settings: oldSettings } = run(f, words, false);
  const { result: after, launch, settings } = run(f, words, true);
  expect(after.cwd).toBe(before.cwd);
  expect(before.bound && after.bound).toBe(true);
  expect(after.names).toEqual([...before.names, ...extraEnvironmentNames].sort());
  expect(f.lookups).toEqual([{ secret: 'EXAMPLE_GITHUB', keychain: 'example-github', prefix: 'github_pat_' }]);
  // Pin the only intended CLI argument differences before comparing all decoded words.
  const argv = [...after.argv];
  if (words.launcher === 'codex') {
    expect(argv.splice(0, 2)).toEqual(['-m', 'gpt-6.1-sol']);
    expect(argv.splice(argv.indexOf('--no-daemon'), 1)).toEqual(['--no-daemon']);
    expect(launch.codexEndpoint).toBeUndefined();
  }
  if (words.launcher === 'claude-code') {
    const at = argv.indexOf('--model');
    expect(argv[at + 1]).toBe('claude-opus-5-5');
    argv[at + 1] = 'opus';
    expect(settings).toBeDefined();
    expect(settings).toBe(oldSettings);
    expect(settings).toContain('"hooks"');
    expect(argv[argv.indexOf('--dangerously-load-development-channels') + 1]).toBe('server:team-inbox');
    expect(argv[argv.indexOf('--resume') + 1]).toBe('00000000-0000-4000-8000-000000000001');
    const bypass = '--dangerously-skip-permissions';
    expect(argv.splice(argv.indexOf(bypass), 1)).toEqual([bypass]);
    expect(before.argv.splice(before.argv.indexOf(bypass), 1)).toEqual([bypass]);
  }
  expect(argv).toEqual(before.argv);
});

test('model, effort and explicit permission mode are applied through the planner', () => {
  const f = fixture();
  const result = run(f, { ...muse, model: 'Muse Spark', version: '1.3', effort: 'low', mode: 'default' }, true).result;
  expect(result.argv.slice(0, 4)).toEqual(['--model', 'muse-spark-1.3', '--effort', 'low']);
  expect(result.argv).not.toContain('--yolo');
  const planned = run(f, { ...codex, effort: 'high', mode: 'default' }, true).result.argv;
  expect(planned).toContain('model_reasoning_effort=high');
  expect(planned).not.toContain('-a');
  expect(planned).not.toContain('-s');
  const claudeDefault = run(f, { ...claude, effort: 'medium', mode: 'default' }, true).result.argv;
  expect(claudeDefault).not.toContain('--dangerously-skip-permissions');
  expect(claudeDefault).toContain('--settings');
});

test('binding failure refuses before any workspace and a wrong token cannot start the CLI', () => {
  const f = fixture();
  const refused = plan(f, muse, true, null);
  expect(refused.some((step) => step.do?.do === 'create')).toBe(false);
  expect(refused.some((step) => step.do?.do === 'refuse' && step.do.why.includes('GitHub identity'))).toBe(true);
  const bad = plan(f, muse, true, { ...f.store, lookupCommand: () => ({ ok: true, command: 'printf %s wrong-fixture-token' }) });
  const step = bad.find((one) => one.kind === 'run' && one.do?.do === 'launch');
  if (step?.kind !== 'run') throw new Error('the lookup should happen only at launch');
  const child = Bun.spawnSync(['/bin/sh', '-c', step.argv.at(-1)!], { cwd: f.cwd, env: f.env, stderr: 'pipe' });
  expect(child.exitCode).toBe(1);
  expect(child.stdout.toString()).toBe('');
  expect(child.stderr.toString()).toBe('team launch: entity GitHub identity unavailable\n');
});

test('the executor submits the bound command and keeps the unwrapped CLI recipe in session history', async () => {
  const f = fixture();
  const steps = plan(f, claude, true).filter((step) => step.do?.do === 'create' || step.do?.do === 'launch');
  let written = '';
  let recorded = '';
  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => ({ pane: 'sample-pane', workspace: 'sample-workspace' }),
    paneRun: (_session, _pane, command) => { written = command; return true; },
    typeLine: () => true,
    deliverRules: async () => true,
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => [],
    foreground: () => ['claude'],
    classify: () => 'idle',
    sleep: async () => {},
    now: () => 0,
    allow: () => null,
    record: () => {},
    sessionStarted: (_seat, session) => { recorded = session.command; },
    running: () => {},
    drop: () => {},
    say: () => {},
    log: () => {},
    progress: () => {},
    final: () => {},
    detail: () => {},
  };
  await executePlan(steps, 'sample', host, { concurrency: 1 });
  expect(written.startsWith('/bin/sh -c ')).toBe(true);
  // The seat's own TMPDIR (74ed10d1e) rides inside the wrapper, on the CLI's own exec.
  const launch = steps.find((step) => step.do?.do === 'launch')?.do;
  const scratch = launch?.do === 'launch' ? launch.seatTemp?.path : undefined;
  expect(scratch).toStartWith(join(realpathSync(f.home), '.config', 'team', 'seat-tmp') + '/');
  expect(written).toContain(`; TMPDIR=${shellQuote(scratch!)} AGENT_UNATTENDED=1 exec claude `);
  expect(recorded).toContain('--resume 00000000-0000-4000-8000-000000000001');
  expect(recorded).not.toContain('GH_TOKEN');
  const child = Bun.spawnSync(['/bin/sh', '-c', written], { cwd: f.cwd, env: f.env, stderr: 'pipe' });
  expect(child.exitCode).toBe(0);
  const reading = JSON.parse(child.stdout.toString()) as Probe;
  expect(reading.bound).toBe(true);
});

test('moving an approved seat onto a shipped launcher still changes the signed seat digest', () => {
  const f = fixture();
  const before = fingerprints(definition(f, muse, false));
  const after = fingerprints(definition(f, muse, true));
  expect(after.seats.worker).not.toEqual(before.seats.worker);
  expect(after.sections).toEqual(before.sections);
});

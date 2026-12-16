import { launchAccountsPath } from '../src/launchers/accounts.ts';
// A Claude Code seat on Anthropic signs in from the machine's secret store: when the entity's store
// holds CLAUDE_CODE_OAUTH_TOKEN and `claude-auth` is `store` (the default), its launch line takes
// the entry's secret word, filled with the store's lookup, so only the seat's own shell reads the
// value. Every store here is a fake or an adapter with an injected probe: no scene runs a store
// command, reads a real store, or holds a real token.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { claudeNoLoginFindings, type DoctorSources } from '../src/commands/doctor.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import type { TeamFile } from '../src/file/types.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { formatPlan, upPlan, type UpSeat } from '../src/launch/plan.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { systemSecretStore, type SecretStore } from '../src/secrets/store.ts';
import { claudeAuthInForce, claudeTokenLine, claudeTokenSeats, managedClaudeSettings, managedClaudeSettingsPaths, routedSettingsFile, withClaudeToken } from '../src/settings/claude-auth-policy.ts';
import { installCliHooks, refreshCliHooks } from '../src/launch/cli-hook.ts';
import { CLAUDE_TOKEN_ENTRY, claudeRouteEnv, claudeRouteWords, parseClaudeAuth } from '../src/settings/claude-auth.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { discardFixtures } from './fixture-cleanup.ts';
import { fixtureBase, gitEnv } from './helpers.ts';

const made: string[] = [];
afterEach(() => { const held = made.splice(0); discardFixtures(held, { roots: held.map(dirname) }); });
const NOW = new Date('2026-11-22T09:00:00Z');

/** A made-up value no seat line, record or plan may ever carry: the fake store never hands it out
 *  in a plan, because a plan never reads a value. */
const FAKE_VALUE = 'fake-oauth-value-7d1c';
const LOOKUP = `fake-store-lookup ${CLAUDE_TOKEN_ENTRY}`;
const WORD = `${CLAUDE_TOKEN_ENTRY}="$(${LOOKUP})"`;
const ROUTE = claudeRouteWords().join(' ');

/** A fake store that holds the entries named, answers a lookup command, and fails the test if any
 *  value is read. `asked` counts the presence questions. */
function fakeStore(held: string[]): SecretStore & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    read: async () => { throw new Error(`a launch never reads a value (${FAKE_VALUE})`); },
    lookupCommand: (name) => ({ ok: true, command: `fake-store-lookup ${typeof name === 'string' ? name : name.secret}` }),
    holds: (name) => { const key = typeof name === 'string' ? name : name.secret; asked.push(key); return held.includes(key); },
  };
}

const SEATS = `seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: provider
    role: implementer
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.0"
    launch: ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic ANTHROPIC_AUTH_TOKEN={secret:DEEPSEEK_API_KEY} claude --model deepseek-flash
  - name: wrapped
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: env ANTHROPIC_BASE_URL=https://provider.example claude --model claude-opus-5-5
  - name: scripted
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: "bash -c 'ANTHROPIC_BASE_URL=https://provider.example claude --model claude-opus-5-5'"
  - name: worker
    role: implementer
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
`;

/** A signed team in a scratch home, with `claude-auth` declared at team level when asked. */
function world(auth?: 'store' | 'login'): { home: string; root: string; team: TeamFile } {
  const base = fixtureBase('claude-auth-'); made.push(base);
  const home = join(base, 'home'), root = join(base, 'project');
  mkdirSync(home); mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  const text = `format: 1\nproject: acme\nsession: morning\ncoordinator: lead\noperator: lead\nworkspace:\n  mode: shared\n${SEATS}`;
  writeFileSync(join(root, '.agents', 'team.yaml'), text);
  const checked = validateTeamFile(text, { home, root });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  writeApproval(storePath('acme', root, home), { approval: approvalOf(checked.team, root, NOW), file: text }, checked.team.seats, home, NOW);
  if (auth !== undefined) {
    const wrote = writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'claude-auth', value: auth, kind: 'advised' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);
  }
  const loaded = readTeamConfig(root, { home, source: 'file' });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return { home, root, team: loaded.team };
}

function seat(name: string, cli: string, launch: string): UpSeat {
  return { name, cli, launch, cwd: '.', label: name, stopped: false, rules: 'Rules.', repairLine: 'repair' };
}

/** A settings file at `path`, with the direct route when `routed` (what the hook install writes
 *  for a seat `claudeTokenSeats` names). */
function settingsFile(path: string, routed = true): string {
  writeFileSync(path, `${JSON.stringify(routed ? { env: claudeRouteEnv() } : {})}\n`);
  return path;
}

function plan(w: ReturnType<typeof world>, store: SecretStore, routed = true) {
  const seats = [
    seat('lead', 'claude-code', 'claude --model claude-opus-5-5'),
    seat('provider', 'claude-code', 'ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic ANTHROPIC_AUTH_TOKEN={secret:DEEPSEEK_API_KEY} claude --model deepseek-flash'),
    seat('wrapped', 'claude-code', 'env ANTHROPIC_BASE_URL=https://provider.example claude --model claude-opus-5-5'),
    seat('scripted', 'claude-code', "bash -c 'ANTHROPIC_BASE_URL=https://provider.example claude --model claude-opus-5-5'"),
    seat('worker', 'codex', 'codex -m gpt-6.1-sol'),
  ];
  const steps = upPlan({
    root: w.root, home: w.home, team: w.team, session: 'morning', sessionRunning: true, watchAlive: true, watchLabel: 'Watch', managedClaudeSettings: null,
    cliHooks: Object.fromEntries(['lead', 'provider', 'wrapped', 'scripted'].map((name) => [name, settingsFile(join(w.root, `${name}.json`), routed)])), seats, secretStore: store,
  });
  const launches = new Map<string, { command: string; recordLine: string | undefined }>();
  for (const step of steps) if (step.do?.do === 'launch') launches.set(step.do.seat, { command: step.do.command, recordLine: step.do.recordLine });
  return { steps, launches, text: formatPlan(steps) };
}

describe('the line rule', () => {
  const on = { cli: 'claude-code', vendor: 'anthropic', auth: 'store' as const, held: true };
  test('a Claude Code seat on Anthropic takes the word only when the store holds the entry and the setting is store', () => {
    expect(withClaudeToken('claude --model x', on)).toBe(`${CLAUDE_TOKEN_ENTRY}={secret:${CLAUDE_TOKEN_ENTRY}} claude --model x`);
    expect(withClaudeToken('claude', { ...on, held: false })).toBe('claude');
    expect(withClaudeToken('claude', { ...on, held: null })).toBe('claude');
    expect(withClaudeToken('claude', { ...on, auth: 'login' })).toBe('claude');
    expect(withClaudeToken('claude', { ...on, vendor: 'deepseek' })).toBe('claude');
    expect(withClaudeToken('claude', { ...on, vendor: undefined })).toBe('claude');
    expect(withClaudeToken('codex', { ...on, cli: 'codex' })).toBe('codex');
  });
  test('a line with a credential or endpoint of its own, or one whose words do not read, is left as it is', () => {
    for (const line of [
      'ANTHROPIC_BASE_URL=https://example.test claude', 'ANTHROPIC_AUTH_TOKEN=x claude', 'ANTHROPIC_API_KEY=x claude',
      `${CLAUDE_TOKEN_ENTRY}=x claude`, "claude 'unclosed", 'CLAUDE_CODE_USE_BEDROCK=1 claude',
    ]) expect(withClaudeToken(line, on)).toBe(line);
  });
  test('a line through env, a shell, a wrapper or a launcher script gets nothing, whatever it sets inside (fail closed)', () => {
    for (const line of [
      // env with an endpoint after its first word
      'env ANTHROPIC_BASE_URL=https://provider.example claude',
      'env claude --model x',
      // a quoted shell script that routes the CLI
      "bash -c 'ANTHROPIC_BASE_URL=https://provider.example claude'",
      "zsh -c 'export ANTHROPIC_AUTH_TOKEN=x; claude'",
      // a wrapper or launcher script, even one that sets nothing visible
      'zsh ./as-acme.sh claude --model x',
      './launch-claude.sh',
      'team-deepseek',
      // compound lines and run-time words
      'export ANTHROPIC_BASE_URL=https://provider.example; claude',
      'claude && true', 'X=$(cat endpoint) claude', 'claude --model "$MODEL"',
      // a word that names a routing variable anywhere after the program, or a settings file of its own
      'claude --append-system-prompt ANTHROPIC_BASE_URL=https://provider.example',
      'claude --settings ./routes.json', 'claude --settings=./routes.json',
      // another program whose name merely contains it
      'claude-wrapper', 'notclaude',
    ]) {
      expect(claudeTokenLine(line), line).toBe(false);
      expect(withClaudeToken(line, on), line).toBe(line);
    }
    for (const line of ['claude', '/usr/local/bin/claude --model claude-opus-5-5', 'AGENT_UNATTENDED=1 claude --model x']) {
      expect(claudeTokenLine(line), line).toBe(true);
    }
  });
  test('the setting reads store or login, nothing else', () => {
    expect(parseClaudeAuth('store')).toBe('store');
    expect(parseClaudeAuth('login')).toBe('login');
    expect(parseClaudeAuth('on')).toBeNull();
  });
});

describe('the launch plan', () => {
  test.each(['missing', 'without a wire model', 'configured', 'without any model', 'account default only'] as const)('a shipped Claude seat uses its declaration or the account default when its account is %s', (scenario) => {
    const w = world('login');
    if (scenario !== 'missing') {
      const file = launchAccountsPath(w.home, 'acme');
      mkdirSync(dirname(file), { recursive: true });
      const model = scenario === 'configured' || scenario === 'account default only' ? '    default_model: deepseek-flash\n' : '';
      writeFileSync(file, 'accounts:\n  deepseek:\n    provider: deepseek\n    endpoint: https://api.deepseek.com/anthropic\n    keychain: synthetic-entry\n' + model, { mode: 0o600 });
    }
    const steps = upPlan({
      root: w.root, home: w.home, team: { ...w.team, entity: 'acme' }, session: 'morning',
      sessionRunning: true, watchAlive: true, watchLabel: 'Watch', secretStore: fakeStore([]),
      seats: [{ ...seat('provider', 'claude-code', 'claude'), launcher: 'claude-code', vendor: 'deepseek', model: scenario === 'without any model' || scenario === 'account default only' ? undefined : 'DeepSeek Flash' }],
    });
    if (scenario === 'configured' || scenario === 'without a wire model' || scenario === 'account default only') {
      const launch = steps.find((step) => step.do?.do === 'launch')?.do;
      if (launch?.do !== 'launch') throw new Error('the configured provider did not launch');
      expect(launch.command).toContain('ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic');
      expect(launch.command).toContain('ANTHROPIC_MODEL=deepseek-flash');
      expect(launch.command).toContain('ANTHROPIC_AUTH_TOKEN="$(fake-store-lookup DEEPSEEK_API_KEY)"');
      expect(launch.command).not.toContain(FAKE_VALUE);
      return;
    }
    expect(steps.some((step) => step.do?.do === 'launch' || step.do?.do === 'create')).toBe(false);
    expect(steps.find((step) => step.do?.do === 'refuse')?.do).toMatchObject({
      seat: 'provider', why: expect.stringContaining(scenario === 'missing'
        ? 'provider launch account "deepseek" is missing' : 'provider launch account "deepseek" has no usable wire model'),
    });
  });

  test('only the Anthropic Claude seat gets the lookup; no value is read, recorded or printed', () => {
    const w = world('store');
    expect(claudeAuthInForce({ home: w.home, root: w.root, team: w.team })).toBe('store');
    const store = fakeStore([CLAUDE_TOKEN_ENTRY, 'DEEPSEEK_API_KEY']);
    const { launches, steps, text } = plan(w, store);
    expect(launches.get('lead')?.command).toContain(`${WORD} claude --model claude-opus-5-5`);
    // The direct route is enforced on the line: the endpoint named, every switch and other
    // credential emptied, in front of the whole line.
    expect(launches.get('lead')?.command.startsWith(`${ROUTE} `)).toBe(true);
    expect(ROUTE).toContain('ANTHROPIC_BASE_URL=https://api.anthropic.com ANTHROPIC_AUTH_TOKEN= ANTHROPIC_API_KEY= CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST= CLAUDE_CODE_USE_BEDROCK= CLAUDE_CODE_USE_VERTEX=');
    // The seat's record keeps the file's recipe: neither the word, the lookup nor the route is in it.
    expect(launches.get('lead')?.recordLine).toBe('claude --model claude-opus-5-5');
    expect(launches.get('provider')?.command).not.toContain(CLAUDE_TOKEN_ENTRY);
    expect(launches.get('provider')?.command).not.toContain('api.anthropic.com');
    expect(launches.get('provider')?.command).toContain('ANTHROPIC_AUTH_TOKEN="$(fake-store-lookup DEEPSEEK_API_KEY)"');
    expect(launches.get('worker')?.command).not.toContain(CLAUDE_TOKEN_ENTRY);
    // Declared on Anthropic, but routed through env or a quoted script to another endpoint: nothing.
    for (const name of ['wrapped', 'scripted']) {
      const op = steps.map((step) => step.do).find((one) => (one?.do === 'launch' || one?.do === 'refuse') && one.seat === name);
      expect(op, name).toBeDefined();
      expect(JSON.stringify(op), name).not.toContain(CLAUDE_TOKEN_ENTRY);
    }
    expect(JSON.stringify(steps)).not.toContain(FAKE_VALUE);
    expect(text).not.toContain(FAKE_VALUE);
    expect(text).not.toContain('{secret:');
    // Presence was asked for the Anthropic Claude seats alone (the wrapped ones are then refused by the gate).
    expect(store.asked.every((name) => name === CLAUDE_TOKEN_ENTRY)).toBe(true);
  });

  test('a seat on the shipped claude-code launcher, on Anthropic, takes it on its resolved line', () => {
    const w = world('store');
    const steps = upPlan({
      root: w.root, home: w.home, team: w.team, session: 'morning', sessionRunning: true, watchAlive: true, watchLabel: 'Watch', managedClaudeSettings: null,
      cliHooks: { lead: settingsFile(join(w.root, 'lead.json')) }, secretStore: fakeStore([CLAUDE_TOKEN_ENTRY]),
      seats: [{ ...seat('lead', 'claude-code', 'claude'), launcher: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5' }],
    });
    const op = steps.map((step) => step.do).find((one) => one?.do === 'launch');
    const command = op?.do === 'launch' ? op.command : '';
    expect(command.startsWith(`${ROUTE} `)).toBe(true);
    // The resolved launch's record is reusable (a repair, a restore): it keeps no lookup, no token
    // word and no route, so a reuse goes through the planner again.
    const record = op?.do === 'launch' ? op.recordLine ?? '' : '';
    expect(record).toContain('claude --model claude-opus-5-5');
    expect(record).not.toContain('--settings');
    for (const word of [CLAUDE_TOKEN_ENTRY, 'fake-store-lookup', '{secret:', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_']) expect(record).not.toContain(word);
    expect(command).toContain(`${WORD} GH_TOKEN=`);
    expect(command).toContain(' claude --model claude-opus-5-5');
  });

  test('a seat whose settings file holds no direct route, or that has none, gets nothing (fail closed)', () => {
    const w = world('store');
    expect(plan(w, fakeStore([CLAUDE_TOKEN_ENTRY, 'DEEPSEEK_API_KEY']), false).launches.get('lead')?.command).not.toContain(CLAUDE_TOKEN_ENTRY);
    const steps = upPlan({
      root: w.root, home: w.home, team: w.team, session: 'morning', sessionRunning: true, watchAlive: true, watchLabel: 'Watch', managedClaudeSettings: null,
      cliHooks: { lead: join(w.root, 'absent.json') }, secretStore: fakeStore([CLAUDE_TOKEN_ENTRY]),
      seats: [seat('lead', 'claude-code', 'claude --model claude-opus-5-5')],
    });
    expect(JSON.stringify(steps)).not.toContain(CLAUDE_TOKEN_ENTRY);
  });

  test('managed Claude settings on the machine withhold the token from every seat', () => {
    const w = world('store');
    const steps = upPlan({
      root: w.root, home: w.home, team: w.team, session: 'morning', sessionRunning: true, watchAlive: true, watchLabel: 'Watch',
      managedClaudeSettings: '/etc/claude-code/managed-settings.json',
      cliHooks: { lead: settingsFile(join(w.root, 'lead.json')) }, secretStore: fakeStore([CLAUDE_TOKEN_ENTRY]),
      seats: [seat('lead', 'claude-code', 'claude --model claude-opus-5-5')],
    });
    expect(JSON.stringify(steps)).not.toContain(CLAUDE_TOKEN_ENTRY);
    expect(claudeTokenSeats({ home: w.home, root: w.root, team: w.team, store: fakeStore([CLAUDE_TOKEN_ENTRY]), managed: '/etc/claude-code/managed-settings.json' })).toEqual(new Set());
  });

  test('the managed settings places are the documented ones, looked for by existence only; an unknown platform fails closed', () => {
    const seen: string[] = [];
    expect(managedClaudeSettings('linux', (path) => { seen.push(path); return false; }, 'owner')).toBeNull();
    expect(seen).toEqual(['/etc/claude-code/managed-settings.json', '/etc/claude-code/managed-settings.d']);
    expect(managedClaudeSettings('linux', (path) => path.endsWith('.d'), 'owner')).toBe('/etc/claude-code/managed-settings.d');
    expect(managedClaudeSettingsPaths('darwin', 'owner')).toEqual([
      '/Library/Application Support/ClaudeCode/managed-settings.json', '/Library/Application Support/ClaudeCode/managed-settings.d',
      '/Library/Managed Preferences/com.anthropic.claudecode.plist', '/Library/Managed Preferences/owner/com.anthropic.claudecode.plist',
    ]);
    expect(managedClaudeSettings('win32', () => false, 'owner')).not.toBeNull();
  });

  test('a store that holds no entry launches the seat as before', () => {
    const w = world('store');
    const { launches } = plan(w, fakeStore(['DEEPSEEK_API_KEY']));
    expect(launches.get('lead')?.command).not.toContain(CLAUDE_TOKEN_ENTRY);
  });

  test('claude-auth login keeps the session login: the store is not even asked', () => {
    const w = world('login');
    expect(claudeAuthInForce({ home: w.home, root: w.root, team: w.team })).toBe('login');
    const store = fakeStore([CLAUDE_TOKEN_ENTRY, 'DEEPSEEK_API_KEY']);
    const { launches } = plan(w, store);
    expect(launches.get('lead')?.command).not.toContain(CLAUDE_TOKEN_ENTRY);
    expect(store.asked).toEqual([]);
  });

  test('the default is login: with nothing declared, no seat is handed the token and the store is not asked', () => {
    const w = world();
    expect(claudeAuthInForce({ home: w.home, root: w.root, team: w.team })).toBe('login');
    const store = fakeStore([CLAUDE_TOKEN_ENTRY, 'DEEPSEEK_API_KEY']);
    const { launches } = plan(w, store);
    expect(launches.get('lead')?.command).not.toContain(CLAUDE_TOKEN_ENTRY);
    expect(store.asked).toEqual([]);
    expect(claudeTokenSeats({ home: w.home, root: w.root, team: w.team, store, managed: null })).toEqual(new Set());
  });

  test('round trip: a fresh launch records a tokenless recipe, and a relaunch from that record is decided afresh', () => {
    const w = world('store');
    const run = (launchSeat: UpSeat) => upPlan({
      root: w.root, home: w.home, team: w.team, session: 'morning', sessionRunning: true, watchAlive: true, watchLabel: 'Watch', managedClaudeSettings: null,
      cliHooks: { lead: settingsFile(join(w.root, 'lead.json')) }, secretStore: fakeStore([CLAUDE_TOKEN_ENTRY]), seats: [launchSeat],
    }).map((step) => step.do).find((one) => one?.do === 'launch' || one?.do === 'refuse');
    const fresh = run({ ...seat('lead', 'claude-code', 'claude'), launcher: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5' });
    if (fresh?.do !== 'launch') throw new Error('the fresh launch was refused');
    const recorded = fresh.recordLine ?? '';
    // The recipe from before the token and the profile's generated words: no lookup, no route, no --settings.
    for (const word of [CLAUDE_TOKEN_ENTRY, 'fake-store-lookup', 'ANTHROPIC_BASE_URL', '--settings', '--append-system-prompt']) expect(recorded).not.toContain(word);
    expect(claudeTokenLine(recorded)).toBe(true);
    // A channel repair or restore launches the recorded line itself (src/commands/up.ts): the planner
    // takes it as the seat's line and hands the token again, with the route in front.
    const again = run(seat('lead', 'claude-code', recorded));
    if (again?.do !== 'launch') throw new Error('the relaunch was refused');
    expect(again.command.startsWith(`${ROUTE} `)).toBe(true);
    expect(again.command).toContain(WORD);
    // The same record under claude-auth login: the relaunch carries no token at all.
    const v = world('login');
    const plain = upPlan({
      root: v.root, home: v.home, team: v.team, session: 'morning', sessionRunning: true, watchAlive: true, watchLabel: 'Watch', managedClaudeSettings: null,
      cliHooks: { lead: settingsFile(join(v.root, 'lead.json')) }, secretStore: fakeStore([CLAUDE_TOKEN_ENTRY]), seats: [seat('lead', 'claude-code', recorded)],
    });
    expect(JSON.stringify(plain)).not.toContain(CLAUDE_TOKEN_ENTRY);
  });
});

describe('the seat\'s own settings file holds the route', () => {
  test('a shipped DeepSeek seat pins its account endpoint and wire model in the generated settings', () => {
    const w = world('login');
    const dir = join(w.root, '.agents');
    const path = launchAccountsPath(w.home, 'acme');
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, [
      'accounts:', '  deepseek:', '    provider: deepseek',
      '    endpoint: https://api.deepseek.com/anthropic', '    keychain: synthetic-entry',
      '    default_model: deepseek-flash', '',
    ].join('\n'), { mode: 0o600 });
    const provider = { name: 'provider', cli: 'claude-code', launch: 'claude', launcher: 'claude-code', vendor: 'deepseek', model: 'DeepSeek Flash' };
    const context = { project: 'acme', root: w.root, home: w.home, entity: 'acme' };
    const landed = installCliHooks(dir, 'morning', [provider], context);
    const settings = () => JSON.parse(readFileSync(landed.provider!, 'utf8')) as { env?: Record<string, string>; hooks?: unknown };
    expect(settings().env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_MODEL: 'deepseek-flash',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-flash',
      CLAUDE_CODE_USE_BEDROCK: '',
      ANTHROPIC_API_KEY: '',
    });
    expect(settings().env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(settings().hooks).toBeDefined();
    refreshCliHooks(dir, 'morning', [{ name: 'provider', cli: 'claude-code', launch: 'claude' }]);
    expect(settings().env?.ANTHROPIC_MODEL).toBe('deepseek-flash');
  });

  test('the install writes the direct route only for a seat handed the token, and a refresh keeps it', () => {
    const w = world('store');
    const dir = join(w.root, '.agents');
    expect(claudeTokenSeats({ home: w.home, root: w.root, team: w.team, store: fakeStore([CLAUDE_TOKEN_ENTRY]), managed: null })).toEqual(new Set(['lead']));
    expect(claudeTokenSeats({ home: w.home, root: w.root, team: w.team, store: fakeStore([]), managed: null })).toEqual(new Set());
    expect(claudeTokenSeats({ home: w.home, root: w.root, team: w.team, store: null, managed: null })).toEqual(new Set());
    const landed = installCliHooks(dir, 'morning', [
      { name: 'lead', cli: 'claude-code', launch: 'claude', claudeRoute: true },
      { name: 'provider', cli: 'claude-code', launch: 'claude' },
    ]);
    const env = (name: string) => (JSON.parse(readFileSync(landed[name]!, 'utf8')) as { env?: Record<string, string> }).env;
    expect(env('lead')).toEqual(claudeRouteEnv());
    expect(env('lead')?.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
    expect(env('lead')?.CLAUDE_CODE_USE_BEDROCK).toBe('');
    expect(env('provider')).toBeUndefined();
    expect(routedSettingsFile(landed.lead)).toBe(true);
    expect(routedSettingsFile(landed.provider)).toBe(false);
    refreshCliHooks(dir, 'morning', [{ name: 'lead', cli: 'claude-code', launch: 'claude' }]);
    expect(env('lead')).toEqual(claudeRouteEnv());
  });
});

describe('presence is read by name, never by value', () => {
  test('the Keychain probe runs the lookup without -w and reads only its exit status', () => {
    const calls: string[][] = [];
    const store = (status: number | null) => systemSecretStore({
      platform: 'darwin', runner: async () => { throw new Error('no value is read'); },
      probe: (command, args) => { calls.push([command, ...args]); return status; },
    })!;
    expect(store(0).holds?.(CLAUDE_TOKEN_ENTRY)).toBe(true);
    expect(store(44).holds?.(CLAUDE_TOKEN_ENTRY)).toBe(false);
    expect(store(1).holds?.(CLAUDE_TOKEN_ENTRY)).toBeNull();
    expect(calls.every((argv) => !argv.includes('-w'))).toBe(true);
    expect(calls[0]).toEqual(['/usr/bin/security', 'find-generic-password', '-s', CLAUDE_TOKEN_ENTRY]);
  });

  test('the encrypted file is read for its entry names, never decrypted', () => {
    const HOME = '/home/owner';
    const store = (text: string | null, file = true) => systemSecretStore({
      platform: 'linux', home: HOME, entity: 'acme', env: { HOME, PATH: '/usr/bin' },
      runner: async () => { throw new Error('nothing is decrypted'); },
      isFile: (path) => file || !path.endsWith('.env.sops'), isExecutable: (path) => path === '/usr/bin/sops',
      readText: () => text,
    })!;
    expect(store(`${CLAUDE_TOKEN_ENTRY}=ENC[AES256_GCM,data:abc,type:str]\nsops_version=3.9.0\n`).holds?.(CLAUDE_TOKEN_ENTRY)).toBe(true);
    expect(store('GITHUB_SEAT_TOKEN=ENC[AES256_GCM,data:abc,type:str]\n').holds?.(CLAUDE_TOKEN_ENTRY)).toBe(false);
    expect(store(null).holds?.(CLAUDE_TOKEN_ENTRY)).toBeNull();
    expect(store('', false).holds?.(CLAUDE_TOKEN_ENTRY)).toBe(false);
  });

  test('the suite never probes the machine\'s own store', () => {
    expect(process.env.TEAM_NO_SYSTEM_SECRETS).toBe('1');
    expect(systemSecretStore({ platform: 'darwin' })?.holds?.(CLAUDE_TOKEN_ENTRY)).toBeNull();
    expect(systemSecretStore({ platform: 'linux', entity: 'acme' })?.holds?.(CLAUDE_TOKEN_ENTRY)).toBeNull();
  });
});

describe('team doctor', () => {
  const sources = (w: ReturnType<typeof world>, store: SecretStore | null): DoctorSources => ({
    version: () => null, onPath: () => false, loggedIn: () => false, herdrVersion: () => null, sessionRunning: () => null,
    now: () => NOW, home: w.home, secretStore: () => store,
  });
  const HINT = 'claude auth login';
  const only = (w: ReturnType<typeof world>, names: string[]) => w.team.seats.filter((one) => names.includes(one.name));

  test('no session login and no entry: the miss names claude setup-token and the entry', () => {
    const w = world('store');
    const findings = claudeNoLoginFindings(w.team, w.root, w.team.seats, sources(w, fakeStore([])), HINT);
    expect(findings?.map((one) => one.level)).toEqual(['miss']);
    expect(findings?.[0]?.text).toContain('claude setup-token');
    expect(findings?.[0]?.text).toContain(`as ${CLAUDE_TOKEN_ENTRY}`);
    expect(claudeNoLoginFindings(w.team, w.root, w.team.seats, sources(w, null), HINT)?.[0]?.level).toBe('miss');
  });

  test('a team with no entity on a per-entity store: the miss names the entity, not only the login', () => {
    const w = world('store');
    const perEntity = systemSecretStore({ platform: 'linux', home: w.home, env: { HOME: w.home }, isFile: () => false, isExecutable: () => false, readText: () => null })!;
    expect(perEntity.needsEntity?.()).toBe(true);
    const findings = claudeNoLoginFindings(w.team, w.root, w.team.seats, sources(w, perEntity), HINT);
    expect(findings?.map((one) => one.level)).toEqual(['miss']);
    expect(findings?.[0]?.text).toContain('this team names no entity');
    expect(findings?.[0]?.text).toContain(CLAUDE_TOKEN_ENTRY);
    // Named, or pointed at a file by the override, the store has its file and the plain line stands.
    expect(systemSecretStore({ platform: 'linux', entity: 'acme', home: w.home, env: { HOME: w.home }, isFile: () => false })?.needsEntity?.()).toBe(false);
    expect(systemSecretStore({ platform: 'linux', home: w.home, env: { HOME: w.home, TEAMCLI_SECRETS_FILE: '/x/acme.env.sops' }, isFile: () => true })?.needsEntity?.()).toBe(false);
  });

  test('the entry held: ok names only the seats the launch hands it, and a seat that takes none still needs the login', () => {
    const w = world('store');
    const findings = claudeNoLoginFindings(w.team, w.root, w.team.seats, sources(w, fakeStore([CLAUDE_TOKEN_ENTRY])), HINT) ?? [];
    expect(findings[0]?.level).toBe('ok');
    expect(findings[0]?.text).toStartWith(`claude-code: no session login; lead sign in with the secret store's ${CLAUDE_TOKEN_ENTRY} (claude-auth store), held to Anthropic's endpoint`);
    expect(findings[0]?.text).toContain('claude-auth store');
    expect(findings[0]?.text).toContain('only for a personal subscription that receives no organization-managed settings');
    expect(findings[1]?.level).toBe('miss');
    expect(findings[1]?.text).toContain('wrapped, scripted take no stored token');
    expect(claudeNoLoginFindings(w.team, w.root, only(w, ['lead']), sources(w, fakeStore([CLAUDE_TOKEN_ENTRY])), HINT)?.map((one) => one.level)).toEqual(['ok']);
  });

  test('a team whose Claude seats would take no token gets no ok from the store: the plain login line stands', () => {
    const w = world('store');
    expect(claudeNoLoginFindings(w.team, w.root, only(w, ['wrapped', 'scripted', 'provider']), sources(w, fakeStore([CLAUDE_TOKEN_ENTRY])), HINT)).toBeNull();
  });

  test('managed Claude settings on the machine: a miss that names the managed file as the reason', () => {
    const w = world('store');
    const managed = '/Library/Application Support/ClaudeCode/managed-settings.json';
    const findings = claudeNoLoginFindings(w.team, w.root, w.team.seats, { ...sources(w, fakeStore([CLAUDE_TOKEN_ENTRY])), managedClaudeSettings: () => managed }, HINT);
    expect(findings?.map((one) => one.level)).toEqual(['miss']);
    expect(findings?.[0]?.text).toContain(`managed Claude settings (${managed})`);
    expect(findings?.[0]?.text).toContain('withheld');
  });

  test('with the default (login), doctor makes no token claim at all', () => {
    const w = world();
    expect(claudeNoLoginFindings(w.team, w.root, w.team.seats, sources(w, fakeStore([CLAUDE_TOKEN_ENTRY])), HINT)).toBeNull();
    expect(claudeNoLoginFindings(w.team, w.root, w.team.seats, sources(w, fakeStore([])), HINT)).toBeNull();
  });

  test('claude-auth login keeps the plain login line', () => {
    const w = world('login');
    expect(claudeNoLoginFindings(w.team, w.root, w.team.seats, sources(w, fakeStore([CLAUDE_TOKEN_ENTRY])), HINT)).toBeNull();
  });
});


test('a resolved subscription-token launch never carries an API-key conversation',()=>{
 const w=world('store');
 registerAgent(w.home,{name:'lead',signing:{model:'Claude Opus',version:'5.5',role:'coordinator'},lab:'anthropic',cli:'claude-code',launcher:null,launch:'claude',reach:{team:teamIdOf(w.root),seat:'lead',session:'morning',pane:'fixture-pane',address:null,agent_session:'conversation'},mcp:[],skills:[],lifecycle:'running',by:'synthetic',conversation_launch:{id:'conversation',provider:'anthropic',auth_kind:'api-key'}});
 const steps=upPlan({root:w.root,home:w.home,team:w.team,session:'morning',sessionRunning:true,watchAlive:true,watchLabel:'Watch',managedClaudeSettings:null,
 cliHooks:{lead:settingsFile(join(w.root,'lead-auth.json'))},secretStore:fakeStore([CLAUDE_TOKEN_ENTRY]),seats:[{...seat('lead','claude-code','claude'),vendor:'anthropic',resume:'conversation'}]});
 const launch=steps.map(step=>step.do).find(op=>op?.do==='launch');
 expect(launch?.do).toBe('launch');if(launch?.do!=='launch')throw new Error(JSON.stringify(steps));
 expect(launch.command).not.toContain('--resume');expect(launch.authKind).toBe('subscription');
 expect(JSON.stringify(steps)).toContain('auth kind');
});

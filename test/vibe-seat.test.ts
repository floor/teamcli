// A Mistral Vibe seat: its screens as captured on 3.1.4, its resume words, and the shipped launcher
// with the line a seat runs. No CLI runs here.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Seat } from '../src/file/types.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { formatPlan, upPlan, type UpSeat } from '../src/launch/plan.ts';
import { checkSandbox } from '../src/launchers/sandbox.ts';
import { isShippedLauncher, shippedEnv, shippedLauncher, vibeRulesGrant } from '../src/launchers/shipped.ts';
import { shellWords } from '../src/launch/shell-words.ts';
import { namedResumeTarget, profileFor, resumeCarry, statusOnLine, supportsSessionId, withoutResume, withResume } from '../src/profiles/profile.ts';
import { shippedRecipe } from '../src/swap/preset.ts';
import { classify, classifyComposer, readBox } from '../src/watch/screen.ts';
import { discardFixtures } from './fixture-cleanup.ts';

const capture = (name: string): string => readFileSync(join(import.meta.dir, 'fixtures', 'vibe', '3.1.4', `${name}.txt`), 'utf8');
const kindOf = (name: string): string => classify('vibe', capture(name).split('\n')).kind;

describe('the 3.1.4 screens', () => {
  test.each([
    ['idle', 'idle'], ['idle-narrow', 'idle'], ['resumed-idle', 'idle'],
    ['unsent', 'unsent'], ['unsent-narrow', 'unsent'], ['unsent-wrapped', 'unsent'],
    ['working', 'working'], ['working-command', 'working'],
    ['permission', 'permission'], ['question', 'question'], ['trust', 'trust'], ['exit', 'unknown'],
  ])('%s reads %s', (name, kind) => {
    expect(kindOf(name)).toBe(kind);
  });

  test.each([
    ['idle', 'idle'], ['idle-narrow', 'idle'], ['resumed-idle', 'idle'],
    ['unsent', 'unsent'], ['unsent-narrow', 'unsent'], ['unsent-wrapped', 'unsent'],
    ['working', 'idle'], ['working-command', 'idle'],
    ['permission', 'unknown'], ['question', 'unknown'], ['trust', 'unknown'], ['exit', 'unknown'],
  ])('the composer of %s reads %s', (name, kind) => {
    const read: string = classifyComposer('vibe', capture(name).split('\n')).kind;
    expect(read).toBe(kind);
  });

  test('the start banner\'s braille is not a running turn', () => {
    expect(capture('idle-narrow')).toContain('⠉⠒⠣⠤⠵⠤⠬⠮⠆');
    expect(kindOf('idle-narrow')).toBe('idle');
  });

  test('the box reads back a draft, wrapped rows included', () => {
    expect(readBox('vibe', capture('unsent'))?.first).toBe('draft text not sent');
    expect(readBox('vibe', capture('unsent-wrapped'))?.first).toStartWith('long line word');
  });

  test('the model is the opening rule\'s label', () => {
    const rule = capture('idle').split('\n').find((line) => line.includes('smart approve')) ?? '';
    expect(statusOnLine('vibe', rule)).toEqual({ model: 'Mistral Large', version: '4' });
    const narrow = capture('idle-narrow').split('\n').find((line) => line.includes('smart approve')) ?? '';
    expect(statusOnLine('vibe', narrow)).toEqual({ model: 'Mistral Medium', version: '3.5' });
  });

  test('the wake is typed, and only on the screen rules', () => {
    const profile = profileFor('vibe');
    expect(profile?.typedWake).toBe('screen');
    expect(profile?.processNames).toContain('vibe-rs');
    expect(profile?.unattended).not.toContain('--auto-approve');
  });
});

describe('the resume words', () => {
  const line = 'vibe --trust --approval-policy smart-approve';

  test('a recorded id goes on the line as --resume, and comes off it', () => {
    const resumed = withResume('vibe', line, '0c396611');
    expect(resumed).toBe(`${line} --resume 0c396611`);
    expect(namedResumeTarget('vibe', resumed!)).toBe('0c396611');
    expect(withoutResume('vibe', resumed!)).toBe(line);
    expect(resumeCarry('vibe', resumed!, '0c396611')).toEqual({ kind: 'line', line: resumed! });
  });

  test('a line that continues without an id is not given a second selection', () => {
    expect(withResume('vibe', `${line} --continue`, '0c396611')).toBeNull();
    expect(namedResumeTarget('vibe', `${line} --continue`)).toBe('');
  });

  test('TeamCLI mints no id: the CLI has no flag for one', () => {
    expect(supportsSessionId('vibe')).toBe(false);
  });
});

describe('the shipped launcher', () => {
  const made: string[] = [];
  afterEach(() => discardFixtures(made.splice(0)));

  test('unattended seats avoid compound-command prompts and explicit restrictions keep their policy', () => {
    expect(isShippedLauncher('vibe')).toBe(true);
    const argv = shippedLauncher('vibe', { role: 'builder', model: 'Mistral Large', version: '4' })?.argv;
    expect(argv).toEqual(['vibe', '--trust', '--auto-approve']);
    expect(shippedLauncher('vibe', { role: 'tester' })?.argv).toContain('--auto-approve');
    expect(shippedLauncher('vibe', { role: 'reviewer', access: 'read' })?.argv).toContain('smart-approve');
    expect(shippedLauncher('vibe', { role: 'builder', permissionMode: 'default' })?.argv).toContain('smart-approve');
  });

  test('a builder is refused outside its folder, with the web, subagents and telemetry off', () => {
    const env = shippedEnv('vibe', { role: 'builder', model: 'Mistral Large', version: '4' });
    expect(env).toEqual([
      'VIBE_ACTIVE_MODEL=mistral-large-4-0',
      'VIBE_OUTSIDE_WORKDIR=deny',
      'VIBE_TOOLS__BASH__PERMISSION=always',
      'VIBE_TOOLS__WEB_FETCH__PERMISSION=never',
      'VIBE_TOOLS__WEB_SEARCH__PERMISSION=never',
      'VIBE_ENABLE_SUBAGENTS=false',
      'VIBE_ENABLE_AUTO_UPDATE=false',
      'VIBE_ENABLE_UPDATE_CHECKS=false',
      'VIBE_ENABLE_TELEMETRY=false',
    ]);
  });

  test('a reader also loses the write and edit tools', () => {
    const env = shippedEnv('vibe', { role: 'reviewer' });
    expect(env).toContain('VIBE_TOOLS__WRITE_FILE__PERMISSION=never');
    expect(env).toContain('VIBE_TOOLS__EDIT__PERMISSION=never');
    expect(shippedEnv('vibe', { role: 'builder' })).not.toContain('VIBE_TOOLS__EDIT__PERMISSION=never');
  });

  test('its rules file outside the folder is the one path its read tool is granted', () => {
    const path = '/home/owner/.config/team/acme-0123/rules/builder-vibe.md';
    const env = shippedEnv('vibe', { role: 'builder', rulesFile: path });
    expect(env).toContain('VIBE_OUTSIDE_WORKDIR=deny');
    const grants = env.filter((word) => word.includes('ALLOWLIST'));
    expect(grants).toEqual([`VIBE_TOOLS__READ_FILE__ALLOWLIST='["vibe-path:exact:${path}"]'`]);
    // The name and its `=` stand unquoted, so the shell reads an assignment, not a command name.
    expect(grants[0]).toMatch(/^VIBE_TOOLS__READ_FILE__ALLOWLIST='/);
    // A path the word could not hold safely gets no grant, and no seat without a file gets one.
    expect(vibeRulesGrant("/home/o'wner/rules/x.md")).toBeNull();
    expect(vibeRulesGrant('/home/owner/../rules/x.md')).toBeNull();
    expect(vibeRulesGrant('rules/x.md')).toBeNull();
    expect(shippedEnv('vibe', { role: 'builder' }).some((word) => word.includes('ALLOWLIST'))).toBe(false);
  });

  test('no key, and no model word it cannot name', () => {
    const env = shippedEnv('vibe', { role: 'builder', model: 'Mistral Tiny', version: '1' });
    expect(env.some((word) => word.startsWith('VIBE_ACTIVE_MODEL='))).toBe(false);
    expect(env.join(' ')).not.toMatch(/KEY|TOKEN|SECRET/);
  });

  test('its sandbox row claims no enforced folder', () => {
    const ctx = { cwd: '/work/seat', teamRoot: '/work/seat', harness: 'vibe' };
    expect(checkSandbox({ ...ctx, folders: [] }).map((d) => d.code)).toEqual(['W_SANDBOX_UNENFORCED']);
    expect(checkSandbox({ ...ctx, folders: ['/work/other'] }).map((d) => d.severity)).toContain('error');
  });

  test('team swap takes it, on Mistral only', () => {
    const seat = { name: 'worker', role: 'builder', cli: 'codex', vendor: 'openai', model: 'GPT Sol', version: '6.1', display: 'GPT Sol 6.1', launch: 'codex', cwd: '.', mode: 'shared', label: 'worker', effort: 'high' } as unknown as Seat;
    const recipe = shippedRecipe('vibe', {}, seat);
    expect(recipe).toMatchObject({ cli: 'vibe', vendor: 'mistral', model: 'Mistral Large', version: '4', display: 'Mistral Large 4', launch: 'vibe', launcher: 'vibe' });
    expect('effort' in recipe).toBe(false);
    expect(shippedRecipe('vibe', { model: 'Mistral Medium', version: '3.5' }, seat)).toMatchObject({ display: 'Mistral Medium 3.5' });
    expect('why' in shippedRecipe('vibe', { vendor: 'openai' }, seat)).toBe(true);
    expect(shippedRecipe('vibe', { effort: 'high' }, seat)).toMatchObject({ cli: 'vibe', effort: 'high' });
  });

  test('the line a seat runs compiles from the launcher, with no GitHub login of the owner\'s', () => {
    const home = mkdtempSync(join(tmpdir(), 'vibe-plan-'));
    made.push(home);
    const entity = join(home, '.config', 'team', 'entities', 'acme');
    mkdirSync(entity, { recursive: true });
    writeFileSync(join(entity, 'identity.yaml'), 'github: acme-bot\nauthor_name: acme-bot\nauthor_email: bot@example.invalid\n', { mode: 0o600 });
    const checked = validateTeamFile(`format: 1
project: acme
entity: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - role: builder
    name: builder-vibe
    cli: vibe
    vendor: mistral
    model: Mistral Large
    version: "4"
    launch: vibe
    launcher: vibe
`);
    if (!checked.ok) throw new Error(`refused: ${JSON.stringify(checked.errors)}`);
    const seat: UpSeat = {
      name: 'builder-vibe', cli: 'vibe', launch: 'vibe', launcher: 'vibe', vendor: 'mistral', role: 'builder', model: 'Mistral Large', version: '4', cwd: 'builder-vibe',
      label: 'builder-vibe · builder', displayAgent: 'Mistral Large 4', repairLine: '`team down` then `team up` (to restart the whole team)', stopped: false, rules: 'Rules line.',
    };
    const plan = formatPlan(upPlan({ root: '/work/acme', session: 'acme', sessionRunning: true, seats: [seat], watchAlive: true, watchLabel: 'Watch · acme', home, team: checked.team }));
    const line = plan.split('\n').find((row) => row.includes('vibe --trust')) ?? '';
    expect(line).toContain('VIBE_OUTSIDE_WORKDIR=deny');
    expect(line).toContain('vibe --trust --auto-approve');
    expect(line).toContain('GH_TOKEN= GITHUB_TOKEN=');
    expect(line).toContain('GIT_CONFIG_KEY_1=core.sshCommand');
    expect(line).not.toContain('MISTRAL_API_KEY');
    expect(line).not.toContain('as-floor');
  });

  test('the launch of a seat whose rules lie outside its folder lets it read exactly that file', () => {
    const home = mkdtempSync(join(tmpdir(), 'vibe-rules-'));
    made.push(home);
    const checked = validateTeamFile(`format: 1
project: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - role: builder
    name: builder-vibe
    cli: vibe
    vendor: mistral
    model: Mistral Large
    version: "4"
    launch: vibe
    launcher: vibe
`);
    if (!checked.ok) throw new Error(`refused: ${JSON.stringify(checked.errors)}`);
    const rulesPath = join(home, '.config', 'team', 'acme-0123', 'rules', 'builder-vibe.md');
    const seat: UpSeat = {
      name: 'builder-vibe', cli: 'vibe', launch: 'vibe', launcher: 'vibe', vendor: 'mistral', role: 'builder', model: 'Mistral Large', version: '4', cwd: 'builder-vibe',
      label: 'builder-vibe · builder', displayAgent: 'Mistral Large 4', repairLine: '`team down` then `team up` (to restart the whole team)', stopped: false, rules: 'Rules line.',
      rulesFile: { path: rulesPath, line: `Read ${rulesPath} (sha256 0123456789ab): your standing rules for this session; reply ready and wait for your brief.` },
    };
    const plan = upPlan({ root: '/work/acme', session: 'acme', sessionRunning: true, seats: [seat], watchAlive: true, watchLabel: 'Watch · acme', home, team: checked.team });
    const launch = plan.find((step) => step.kind === 'run' && step.argv.join(' ').includes('vibe --trust'));
    const command = launch?.kind === 'run' ? launch.argv.find((word) => word.includes('vibe --trust')) ?? '' : '';
    const words = (shellWords(command) ?? []).map((word) => word.text);
    expect(words).toContain('VIBE_OUTSIDE_WORKDIR=deny');
    const grants = words.filter((word) => word.includes('ALLOWLIST'));
    expect(grants).toEqual([`VIBE_TOOLS__READ_FILE__ALLOWLIST=["vibe-path:exact:${rulesPath}"]`]);
    expect(words.some((word) => /VIBE_TOOLS__(BASH|WRITE_FILE|EDIT)__ALLOWLIST/.test(word))).toBe(false);
  });
});

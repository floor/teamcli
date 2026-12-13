import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifiedOf } from '../src/approve/approval.ts';
import { runStatus } from '../src/commands/status.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { emptySession, updateState } from '../src/state.ts';
import { compare, type Live } from '../src/status/compare.ts';
import { launchPermissionMode, runningPermissionMode } from '../src/status/permission-mode.ts';
import { testIo } from './helpers.ts';

const example = readFileSync(new URL('./fixtures/example.yaml', import.meta.url), 'utf8');
const now = new Date('2026-10-03T14:10:00Z');
const name = 'claude-coordinator-acme';
const pane = 'synthetic-mode-pane';
const workspace = 'synthetic-mode-workspace';
const launch = 'claude --model claude-opus-5-5 --dangerously-skip-permissions';
const text = example.replace('launch: claude --model claude-opus-5-5', `launch: ${launch}`);
const checked = validateTeamFile(text);
if (!checked.ok) throw new Error('invalid fixture');
const team = checked.team;
const screen = (mode: string) => `❯ \n${'─'.repeat(50)}\n  main · …/acme · Opus 5.5 · S: - · W: 12%\n  ${mode}\n`;
const world = (shown = screen('⏸ manual mode (shift+tab to cycle)')): Live => ({
  running: true,
  agents: [{ name, agent: 'claude', pane, workspace, status: 'idle', cwd: null }],
  workspaces: [{ id: workspace, label: 'claude opus 5.5' }],
  screens: { [pane]: shown },
});
function modeDifferences(shown: string, recordedLaunch = launch) {
  const state = emptySession();
  state.seats[name] = { stage: 'ready', pane, launch_line: recordedLaunch };
  return compare(team, team.session, state, world(shown), now, team.watch, []).differences
    .filter((d) => d.what.includes('permission mode'));
}

test('manual mode contradicts the recorded bypass launch', () => {
  expect(modeDifferences(screen('⏸ manual mode (shift+tab to cycle)'))).toMatchObject([
    { what: `${name}: permission mode manual; recorded launch says bypass` },
  ]);
});

test('matching, unread and transcript modes do not invent a drift', () => {
  expect(modeDifferences(screen('⏵⏵ bypass permissions on (shift+tab to cycle)'))).toEqual([]);
  expect(modeDifferences(screen('? for shortcuts'))).toEqual([]);
  expect(modeDifferences(`  ⏸ manual mode\n${screen('? for shortcuts')}`)).toEqual([]);
  expect(modeDifferences('  ⏸ manual mode')).toEqual([]);
  expect(modeDifferences(screen('⏸ manual mode'), 'claude --model claude-opus-5-5')).toEqual([]);
  expect(modeDifferences(screen('⏸ manual mode'), 'wrapper --dangerously-skip-permissions')).toEqual([]);
});

test('the recorded launch wins over a different team declaration', () => {
  expect(modeDifferences(screen('⏸ manual mode'), 'claude --permission-mode default')).toEqual([]);
  expect(modeDifferences(screen('⏵⏵ bypass permissions on'), 'claude --permission-mode=default')).toMatchObject([
    { what: `${name}: permission mode bypass; recorded launch says manual` },
  ]);
});

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'team-mode-drift-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
test('status and JSON expose the difference without changing the launch or pane', async () => {
  mkdirSync(join(dir, '.agents'));
  const file = join(dir, '.agents/team.yaml');
  writeFileSync(file, text);
  const home = join(dir, 'home');
  mkdirSync(home);
  updateState(join(dir, '.agents'), (s) => {
    s.sessions[team.session] = { ...emptySession(), seats: {
      [name]: { stage: 'ready', pane, launch_line: launch },
    }, watch: { pid: 1, heartbeat: '2026-10-03T14:09:00Z' } };
  });
  const sources = { home, live: () => world(), branch: () => 'main',
    standing: () => verifiedOf(team, text, dir, now), now: () => now };
  const plain = testIo(dir, { kind: 'owner' });
  expect(await runStatus(['--file', file], plain, sources)).toBe(1);
  expect(plain.out).toContain(`difference: ${name}: permission mode manual; recorded launch says bypass`);
  const json = testIo(dir, { kind: 'owner' });
  expect(await runStatus(['--file', file, '--json'], json, sources)).toBe(1);
  expect(JSON.parse(json.out).differences).toContainEqual(expect.objectContaining({
    what: `${name}: permission mode manual; recorded launch says bypass`,
  }));
  expect(readFileSync(file, 'utf8')).toBe(text);
});

const capture = (name: string) => readFileSync(new URL(`./fixtures/claude-code/2.1.346/permission-${name}.txt`, import.meta.url), 'utf8');
test('captured footer modes read independently of a model status row', () => {
  for (const mode of ['manual', 'bypass', 'auto'] as const) {
    expect(runningPermissionMode('claude-code', capture(mode))).toBe(mode);
    expect(runningPermissionMode('codex', capture(mode))).toBeNull();
  }
  expect(runningPermissionMode('claude-code', capture('manual') + '  ⏵⏵ bypass permissions on\n')).toBeNull();
  expect(runningPermissionMode('claude-code', `❯ ⏸ manual mode\n${'─'.repeat(50)}\n  ? for shortcuts\n`)).toBeNull();
});

test('only explicit CLI options before the delimiter prove a launch mode', () => {
  for (const line of [
    'claude --dangerously-skip-permissions',
    'env FOO=bar /opt/bin/claude "--permission-mode" "bypassPermissions"',
    "sh -c 'claude --permission-mode=bypassPermissions'",
  ]) expect(launchPermissionMode('claude-code', line)).toBe('bypass');
  expect(launchPermissionMode('claude-code', 'claude --permission-mode=auto')).toBe('auto');
  for (const line of [
    'claude', 'wrapper --dangerously-skip-permissions',
    'claude -- --dangerously-skip-permissions',
    'claude --system-prompt "--dangerously-skip-permissions"',
    'claude --dangerously-skip-permissions --permission-mode default',
    'claude --permission-mode auto --permission-mode default',
    'claude --permission-mode unknown', 'claude --permission-mode "$MODE"',
  ]) expect(launchPermissionMode('claude-code', line)).toBeNull();
  expect(launchPermissionMode('codex', launch)).toBeNull();
});

test('registry launch and CLI win; team declaration alone and an unrelated pane prove no drift', () => {
  const state = emptySession();
  state.seats[name] = { stage: 'ready', pane, launch_line: launch };
  const signing = new Map([[name, { model: 'Claude Opus', version: '5.5', cli: 'claude-code', launch: 'claude --permission-mode default' }]]);
  const compareModes = (state: ReturnType<typeof emptySession>, live: Live, records = signing) =>
    compare(team, team.session, state, live, now, team.watch, [], false, records).differences.filter((d) => d.what.includes('permission mode'));
  expect(compareModes(state, world())).toEqual([]);
  signing.get(name)!.cli = 'codex';
  expect(compareModes(state, world())).toEqual([]);
  expect(compareModes(emptySession(), world(), new Map())).toEqual([]);
  state.seats[name]!.agent_session = 'recorded-conversation';
  const other = world();
  other.agents[0]!.session = 'other-conversation';
  expect(compareModes(state, other, new Map())).toEqual([]);
});

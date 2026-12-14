// Full command dry-runs with a disposable team and synthetic host readings only.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { verifiedOf } from '../src/approve/approval.ts';
import { runUp, type UpSources } from '../src/commands/up.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { channelLaunchFallback, planChannelPair, publishChannelPair } from '../src/mcp/launch-config.ts';
import { seatStart } from '../src/worktree/place.ts';
import { upPlan, type UpSeat } from '../src/launch/plan.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { foreignChannelPairProblem, prepareChannelConfig } from '../src/mcp/launch-config.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { CLAUDE_IDLE, gitEnv, testIo } from './helpers.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const NOW = new Date('2026-12-14T06:20:00Z');

function scene(operator: boolean, explicitLobby = false, explicitRoot = false, twinInbound?: 'accept' | 'unset') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'channel-folder-proof-')));
  roots.push(base);
  const home = join(base, 'home'), root = join(base, 'project'), lobby = join(home, 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  const tools = twinInbound === undefined ? join(home, 'tools') : join(home, '.config/team/floor/tools');
  mkdirSync(tools, { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  const outer = join(tools, 'as-account.sh'), provider = join(tools, 'claude-deepseek.sh');
  writeFileSync(outer, '#!/bin/zsh\nexec "$@"\n', { mode: 0o600 });
  writeFileSync(provider, '#!/bin/zsh\nexec claude "$@"\n', { mode: 0o600 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Initial'], { cwd: root, env: gitEnv() });
  const text = `format: 1
project: synthetic
session: synthetic
coordinator: lead
operator: ${operator ? 'worker' : 'lead'}
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude
  - name: worker
    role: ${twinInbound === undefined ? 'builder' : 'implementer'}
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "${twinInbound === undefined ? '4.0' : 'V4.1'}"
    model_from: launcher
${twinInbound === undefined ? '' : '    nickname: synthetic-helper\n'}${twinInbound === 'accept' ? '    inbound: accept\n' : ''}${explicitLobby ? `    cwd: ${relative(root, lobby)}\n` : explicitRoot ? '    cwd: .\n' : ''}    launch: ${twinInbound === undefined ? `zsh ${outer} zsh ${provider}` : 'zsh ~/.config/team/floor/tools/as-account.sh zsh ~/.config/team/floor/tools/claude-deepseek.sh'}
`;
  writeFileSync(join(root, '.agents/team.yaml'), text);
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const pair = publishChannelPair(planChannelPair({ home, root, cwd: root, seat: 'lead', session: 'synthetic' }, false), () => {});
  if (!pair.ok) throw new Error(pair.reason);
  pair.lease.release();
  const standing = verifiedOf(loaded.team, text, root, NOW);
  const doctor: DoctorSources = { home, version: () => '2.1.346', onPath: () => true, loggedIn: () => true,
    herdrVersion: () => '0.7.1', sessionRunning: () => false, now: () => NOW };
  const sources: UpSources = { home, sessionRunning: () => false, agents: () => [], workspaces: () => [],
    standing: () => standing, doctor, now: () => NOW, alive: () => false, sockets: join(base, 'sockets') };
  return { home, root, lobby, team: loaded.team, sources, doctor };
}

test('a proven account/provider wrapper does not change ordinary seat placement', async () => {
  const s = scene(false);
  const worker = s.team.seats.find(seat => seat.name === 'worker')!;
  expect(channelLaunchFallback(s.team, worker, s.root, s.home)).toBeUndefined();
  expect(seatStart(s.team, worker, s.root, s.home)).toEqual({ cwd: join(s.lobby, 'worker'), lobby: true });
  const io = testIo(s.root, { kind: 'owner' });
  expect(await runUp(['worker', '--dry-run'], io, s.sources), io.out + io.err).toBe(0);
  expect(io.out).toContain(`--cwd ${join(s.lobby, 'worker')}`);
  expect(io.out).toContain('--dangerously-load-development-channels server:team-inbox');
});

test.each(['unset', 'accept'] as const)('an implementer twin with inbound %s selects its own lobby channel', async inbound => {
  const s = scene(false, false, false, inbound);
  const worker = s.team.seats.find(seat => seat.name === 'worker')!;
  expect(channelLaunchFallback(s.team, worker, s.root, s.home)).toBeUndefined();
  expect(seatStart(s.team, worker, s.root, s.home)).toEqual({ cwd: join(s.lobby, 'worker'), lobby: true });
  const io = testIo(s.root, { kind: 'owner' });
  expect(await runUp(['worker', '--dry-run'], io, s.sources), io.out + io.err).toBe(0);
  expect(io.out).toContain(`--cwd ${join(s.lobby, 'worker')}`);
  expect(io.out).toContain(`--mcp-config ${join(s.lobby, 'worker/.mcp.json')}`);
  if (process.env.TEAMCLI_CHANNEL_EVIDENCE === '1') console.log(`Twin inbound ${inbound}:\n${io.out.replaceAll(s.home, '<synthetic-home>').replaceAll(s.root, '<synthetic-project>')}`);
});

test.each([[false, 'unset'], [false, 'accept'], [true, 'unset'], [true, 'accept']] as const)
('the guarded provider wrapper keeps the channel for member/operator and either inbound (operator=%s,inbound=%s)', async (operator, inbound) => {
  const s = scene(operator, false, false, inbound);
  const provider = join(s.home, '.config/team/floor/tools/claude-deepseek.sh');
  writeFileSync(provider, readFileSync(new URL('./fixtures/mcp-guarded-provider-wrapper.txt', import.meta.url), 'utf8'));
  const io = testIo(s.root, { kind: 'owner' });
  expect(await runUp(['worker', '--dry-run'], io, s.sources), io.out + io.err).toBe(0);
  expect(io.out).toContain(`--cwd ${join(s.lobby, 'worker')}`);
  expect(io.out).toContain('--dangerously-load-development-channels server:team-inbox');
  expect(io.out).toContain(`--mcp-config ${join(s.lobby, 'worker/.mcp.json')}`);
  expect(io.out).not.toContain('Launching without the channel');
  if (process.env.TEAMCLI_CHANNEL_EVIDENCE === '1') console.log(`Guarded provider operator=${operator}, inbound=${inbound}:\n${io.out.replaceAll(s.home, '<synthetic-home>').replaceAll(s.root, '<synthetic-project>')}`);
});

test('an operator without cwd now gets its own lobby channel instead of inheriting the root', async () => {
  const s = scene(true);
  const worker = s.team.seats.find(seat => seat.name === 'worker')!;
  expect(seatStart(s.team, worker, s.root, s.home)).toEqual({ cwd: join(s.lobby, 'worker'), lobby: true });
  expect(channelLaunchFallback(s.team, worker, s.root, s.home)).toBeUndefined();
  const io = testIo(s.root, { kind: 'owner' });
  expect(await runUp(['worker', '--dry-run'], io, s.sources), io.out + io.err).toBe(0);
  expect(io.out).toContain(`--cwd ${join(s.lobby, 'worker')}`);
  expect(io.out).not.toContain('Launching without the channel');
});

test.each([true, false])('up refuses an explicitly selected root holding another channel before any launch (dry=%s)', async dry => {
  const s = scene(true, false, true);
  const before = readFileSync(join(s.root, '.mcp.json'), 'utf8');
  let touched = 0;
  s.sources.launch = {
    startServer: () => true, sessionUp: () => true, sessionState: () => 'running',
    createWorkspace: () => { touched++; return null; }, paneRun: () => { touched++; return false; },
    renameAgent: () => false, closeWorkspace: () => { touched++; return false; },
    agentPanes: () => [], agents: () => [], paneText: () => CLAUDE_IDLE,
    foreground: () => ['claude'], sleep: async () => {}, now: () => NOW,
  };
  const io = testIo(s.root, { kind: 'owner' });
  expect(await runUp(['worker', ...(dry ? ['--dry-run'] : [])], io, s.sources), io.out + io.err).toBe(1);
  expect(io.out + io.err).toContain(`the start folder ${s.root} has a team-inbox channel for lead`);
  expect(touched).toBe(0);
  expect(readFileSync(join(s.root, '.mcp.json'), 'utf8')).toBe(before);
});

test.each([true, false])('restart refuses the same foreign root pair before stopping anything (dry=%s)', async dry => {
  const s = scene(true, false, true);
  updateState(join(s.root, '.agents'), state => {
    const session = state.sessions.synthetic ??= emptySession();
    session.seats.worker = { stage: 'ready', pane: 'old-pane', workspace: 'old-space', cli: 'claude-code', start_cwd: s.root,
      launched: { shell: 111, cli: [222] } };
  });
  let touched = 0;
  const sources: RestartSources = { home: s.home, now: () => NOW, standing: s.sources.standing,
    sessionRunning: () => true, sessionState: () => 'running', alive: () => true,
    status: () => 'idle', screen: () => ({ kind: 'idle' }), screenText: () => CLAUDE_IDLE,
    foreground: () => ['claude'], agents: () => [{ name: 'worker', agent: 'claude', pane: 'old-pane', workspace: 'old-space', cwd: s.root, status: 'idle' }],
    workspaces: () => [{ id: 'old-space', label: 'worker · builder' }], doctor: s.doctor,
    upLaunch: { startServer: () => true, sessionUp: () => true, sessionState: () => 'running',
      createWorkspace: () => { touched++; return null; }, paneRun: () => { touched++; return false; },
      renameAgent: () => false, closeWorkspace: () => { touched++; return false; },
      stopSession: () => { touched++; return false; }, kill: () => { touched++; return false; },
      agentPanes: () => ['old-pane'], agents: () => [], paneText: () => CLAUDE_IDLE,
      foreground: () => ['claude'], processInfo: () => ({ shell: 111, foreground: [222] }), sleep: async () => {}, now: () => NOW },
  };
  const io = testIo(s.root, { kind: 'owner' });
  expect(await runRestart(['worker', '--fresh', ...(dry ? ['--dry-run'] : [])], io, sources), io.out + io.err).toBe(1);
  expect(io.out + io.err).toContain(`the start folder ${s.root} has a team-inbox channel for lead`);
  expect(touched).toBe(0);
});

test('a reused pane is checked in its recorded start folder, not the new lobby placement', () => {
  const s = scene(false);
  const declared = s.team.seats.find(seat => seat.name === 'worker')!;
  const planned: UpSeat = { ...declared, cwd: join(s.lobby, 'worker'), lobby: true, stage: 'launched',
    pane: 'old-pane', startCwd: s.root, agentLive: false, rules: '', repairLine: '' };
  const plan = upPlan({ root: s.root, home: s.home, team: s.team, session: 'synthetic', sessionRunning: true,
    seats: [planned], watchLabel: 'Watch', startWatch: false });
  expect(plan.some(step => step.do?.do === 'launch')).toBe(false);
  expect(plan.flatMap(step => 'text' in step ? [step.text] : []).join('\n')).toContain(`the start folder ${s.root} has a team-inbox channel for lead`);
});

test('the default private folder is admitted and receives the requested pair without changing the root pair', () => {
  const s = scene(true);
  const before = readFileSync(join(s.root, '.mcp.json'), 'utf8');
  upsertTeam(s.home, teamIdOf(s.root), { root: s.root, project: 'synthetic', session: 'synthetic', lobby: s.lobby });
  updateState(join(s.root, '.agents'), state => {
    const session = state.sessions.synthetic ??= emptySession();
    session.seats.worker = { stage: 'launched', pane: 'new-pane' };
    session.briefs = { worker: { id: '01234567-0000-4000-8000-000000000001', incarnation: 'inc_0123456789ab',
      epoch: 'run_0123456789ab', at: NOW.toISOString(), sha256: 'a'.repeat(64), stage: 'ready' } };
  });
  const prepared = prepareChannelConfig({ home: s.home, root: s.root, session: 'synthetic', seat: 'worker',
    cwd: join(s.lobby, 'worker'), epoch: 'run_0123456789ab' });
  expect(prepared.ok, prepared.ok ? '' : prepared.reason).toBe(true);
  if (prepared.ok) prepared.lease.release();
  const pair = JSON.parse(readFileSync(join(s.lobby, 'worker/.mcp.json'), 'utf8'));
  const args = pair.mcpServers['team-inbox'].args;
  expect(args[args.indexOf('--seat') + 1]).toBe('worker');
  expect(JSON.parse(readFileSync(join(s.lobby, 'worker/.claude/settings.local.json'), 'utf8')).enabledMcpjsonServers).toEqual(['team-inbox']);
  expect(readFileSync(join(s.root, '.mcp.json'), 'utf8')).toBe(before);
});

test('foreign pairs in an explicit worktree are refused; unrelated servers and the same seat keep their paths', () => {
  const s = scene(false);
  const folder = join(s.home, 'own-worktree');
  mkdirSync(folder);
  writeFileSync(join(folder, '.mcp.json'), readFileSync(join(s.root, '.mcp.json'), 'utf8'));
  expect(foreignChannelPairProblem(folder, 'worker')).toContain(`the start folder ${folder} has a team-inbox channel for lead`);
  expect(foreignChannelPairProblem(folder, 'lead')).toBeNull();
  writeFileSync(join(folder, '.mcp.json'), '{"mcpServers":{"synthetic":{"command":"synthetic-tool"}}}');
  expect(foreignChannelPairProblem(folder, 'worker')).toBeNull();
  writeFileSync(join(folder, '.mcp.json'), '{"mcpServers":{"team-inbox":{"args":["--seat","lead"]}},"mcpServers":{}}');
  expect(foreignChannelPairProblem(folder, 'worker')).toContain('cannot be verified');
});

test('a foreign pair appearing after planning refuses even a channel fallback before workspace creation', async () => {
  const s = scene(false);
  const declared = s.team.seats.find(seat => seat.name === 'worker')!;
  // The missing synthetic script makes this an existing safe fallback, so no channel writer
  // or lease can accidentally provide the refusal for the new general start guard.
  const planned: UpSeat = { ...declared, launch: `zsh ${join(s.home, 'missing/tools/claude-deepseek.sh')}`,
    cwd: join(s.lobby, 'worker'), lobby: true, rules: '', repairLine: '' };
  declared.launch = planned.launch;
  const plan = upPlan({ root: s.root, home: s.home, team: s.team, session: 'synthetic', sessionRunning: true,
    seats: [planned], watchLabel: 'Watch', startWatch: false });
  expect(plan.some(step => step.do?.do === 'launch')).toBe(true);
  expect(plan.some(step => step.do?.do === 'launch' && step.do.channelNotice !== undefined && step.do.channel === undefined)).toBe(true);
  mkdirSync(join(s.lobby, 'worker'), { mode: 0o700 });
  writeFileSync(join(s.lobby, 'worker/.mcp.json'), readFileSync(join(s.root, '.mcp.json'), 'utf8'));
  let created = 0;
  const said: string[] = [];
  const host: Host = { home: s.home, startServer: () => true, sessionUp: () => true,
    createWorkspace: () => { created++; return null; }, paneRun: () => false, typeLine: () => false,
    renameAgent: () => false, closeWorkspace: () => false, stopSession: () => false, kill: () => false,
    agentPanes: () => [], classify: () => 'idle', sleep: async () => {}, now: () => NOW.getTime(),
    allow: () => null, record: () => {}, running: () => {}, drop: () => {}, say: text => said.push(text), log: () => {} };
  const report = await executePlan(plan, 'synthetic', host);
  expect(report.held).toBe(true);
  expect(created).toBe(0);
  expect(said.join('\n')).toContain('has a team-inbox channel for lead');
});

test('an explicit cwd naming the trusted lobby selects its own folder and channel even for an operator', async () => {
  const s = scene(true, true);
  const worker = s.team.seats.find(seat => seat.name === 'worker')!;
  expect(seatStart(s.team, worker, s.root, s.home)).toEqual({ cwd: join(s.lobby, 'worker'), lobby: true });
  const io = testIo(s.root, { kind: 'owner' });
  expect(await runUp(['worker', '--dry-run'], io, s.sources), io.out + io.err).toBe(0);
  expect(io.out).toContain(`--cwd ${join(s.lobby, 'worker')}`);
  expect(io.out).toContain('--dangerously-load-development-channels server:team-inbox');
  if (process.env.TEAMCLI_CHANNEL_EVIDENCE === '1') {
    console.log(io.out.replaceAll(s.home, '<synthetic-home>').replaceAll(s.root, '<synthetic-project>'));
  }
});

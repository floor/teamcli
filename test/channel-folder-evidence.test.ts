// Full command dry-runs with a disposable team and synthetic host readings only.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { verifiedOf } from '../src/approve/approval.ts';
import { runUp, type UpSources } from '../src/commands/up.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { channelLaunchFallback, planChannelPair, publishChannelPair } from '../src/mcp/launch-config.ts';
import { seatStart } from '../src/worktree/place.ts';
import { gitEnv, testIo } from './helpers.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const NOW = new Date('2026-12-14T06:20:00Z');

function scene(operator: boolean, explicitLobby = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'channel-folder-proof-')));
  roots.push(base);
  const home = join(base, 'home'), root = join(base, 'project'), lobby = join(home, 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, 'tools'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  const outer = join(home, 'tools/as-account.sh'), provider = join(home, 'tools/claude-deepseek.sh');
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
    role: builder
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.0"
    model_from: launcher
${explicitLobby ? `    cwd: ${relative(root, lobby)}\n` : ''}    launch: zsh ${outer} zsh ${provider}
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
  return { home, root, lobby, team: loaded.team, sources };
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

test('the operator name retains the project root and drops its channel without its own pair', async () => {
  const s = scene(true);
  const worker = s.team.seats.find(seat => seat.name === 'worker')!;
  expect(seatStart(s.team, worker, s.root, s.home)).toEqual({ cwd: s.root });
  expect(channelLaunchFallback(s.team, worker, s.root, s.home)).toContain('project folder has no channel pair for this seat');
  const io = testIo(s.root, { kind: 'owner' });
  expect(await runUp(['worker', '--dry-run'], io, s.sources), io.out + io.err).toBe(0);
  expect(io.out).toContain(`--cwd ${s.root}`);
  expect(io.out).toContain('Launching without the channel');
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

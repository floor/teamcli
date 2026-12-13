import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { copySeat } from '../src/file/lines.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-12T23:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-limits-like-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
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
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
  - role: builder
    name: worker
    nickname: Spark
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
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

  const sources: AddSources = {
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
  return { root, home, yaml, sources };
}

describe('--like role derivation and nickname stripping', () => {
  test('copySeat rewrites role when provided and strips nickname', () => {
    const { yaml } = makeScene();
    const out = copySeat(yaml, 'worker', 'architect', 'architect');
    expect(out).toContain('name: architect');
    expect(out).toContain('role: architect');
    const archBlock = out.slice(out.indexOf('role: architect'));
    expect(archBlock).not.toContain('Spark');
    expect(archBlock).not.toContain('nickname:');
  });

  test('same-team --like derives role from new seat name instead of template role and strips nickname', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['architect', '--like', 'worker', '--dry-run', '--json'], io, sources);
    expect(code, io.out + io.err).toBe(0);
    const parsed = JSON.parse(io.out) as { plan: Array<{ step: string; detail: string }> };
    const text = parsed.plan.map((p) => p.detail).join('\n');
    expect(text).not.toContain('Spark');
    expect(text).toContain('· architect');
    expect(text).not.toContain('· builder');
  });

  test('same-team --like honours explicit --role', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['specialist', '--like', 'worker', '--role', 'researcher', '--dry-run', '--json'], io, sources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).not.toContain('Spark');
    expect(io.out).toContain('researcher');
  });

  test('temporary --like never copies template nickname', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['--temporary', '--like', 'worker', '--until', 'result:done.txt', '--dry-run', '--json'], io, sources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).not.toContain('Spark');
  });

  test('--role operator is refused', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['helper', '--like', 'worker', '--role', 'operator', '--dry-run'], io, sources);
    expect(code).toBe(2);
    expect(io.err).toContain('operator');
  });

  test('--role orchestrator/coordinator/lead refuses locally and via remote-main, naming the existing lead and team swap path', async () => {
    const { root, home, sources } = makeScene();

    for (const role of ['orchestrator', 'coordinator', 'lead']) {
      const humanIo = testIo(root, LEAD);
      expect(await runAdd(['second-lead', '--like', 'worker', '--role', role, '--dry-run'], humanIo, sources)).toBe(2);
      expect(humanIo.err).toContain('team "acme" already has lead seat "lead"');
      expect(humanIo.err).toContain('team swap lead <preset>');
      expect(humanIo.err).toContain('team swap lead@acme <preset> --machine <machine>');

      const jsonIo = testIo(root, LEAD);
      expect(await runAdd(['second-lead', '--like', 'worker', '--role', role, '--dry-run', '--json'], jsonIo, sources)).toBe(2);
      const doc = JSON.parse(jsonIo.out);
      expect(doc.error.id).toBe('add.invocation');
      expect(doc.error.message).toContain('already has lead seat "lead"');
      expect(doc.error.repair).toBe('team swap lead <preset>');
    }

    // Outside a team directory, still explains the one-lead rule and team swap <lead> <preset>.
    const outsideIo = testIo(home, { kind: 'owner' });
    expect(await runAdd(['second-lead', '--like', 'worker', '--role', 'orchestrator', '--dry-run'], outsideIo, sources)).toBe(2);
    expect(outsideIo.err).toContain('a team has one lead');
    expect(outsideIo.err).toContain('team swap <lead> <preset>');

    // Remote path (remote-main team-add -> runAdd on target team root) returns the exact same clear refusal.
    upsertTeam(home, teamIdOf(root), {
      project: 'acme',
      entity: 'acme-ent',
      session: 'acme',
      root,
      lifecycle: 'running',
      at: NOW.toISOString(),
    });
    const store = seatOwner(home);
    const allowWords = ['allow', '--entity', 'acme-ent', '--seat', 'chief@acme-ent', '--from-machine', 'mac'];
    const asked = testIo(home, { kind: 'owner-no-tty' });
    expect(await runRemoteMain([...allowWords, '--request'], asked, { home, now: () => NOW, ownerSeatStore: { ...store, available: () => false } }), asked.err).toBe(0);
    const approvalId = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
    expect(approveOwnerAction(home, approvalId, 'oui', store, NOW)).toMatchObject({ ok: true });
    const apply = testIo(home, { kind: 'owner-no-tty' });
    expect(await runRemoteMain([...allowWords, '--approval', approvalId], apply, { home, now: () => NOW, ownerSeatStore: store }), apply.err).toBe(0);

    const remoteIo = testIo(home, { kind: 'unplaced', reason: "this machine's owner signs on another machine", pinned: true } as Caller);
    remoteIo.callerSources = (): CallerSources => ({
      ancestors: () => [
        { pid: 40, name: 'zsh' },
        { pid: 39, name: 'sshd' },
        { pid: 38, name: 'sshd' },
        { pid: 1, name: 'systemd' },
      ],
      agents: () => null,
      paneRootPid: () => null,
      env: {},
      stdinIsTTY: false,
    });
    const remoteCode = await runRemoteMain(
      ['team-add', '--entity', 'acme-ent', '--as', 'chief@acme-ent', '--from-machine', 'mac', '--team', 'acme', '--seat', 'second-lead', '--like', 'worker', '--role', 'orchestrator', '--dry-run'],
      remoteIo,
      {
        home,
        now: () => NOW,
        ownerSeatStore: store,
        addRunner: (argv, io) => runAdd(argv, io, sources),
      },
    );
    expect(remoteCode).toBe(2);
    expect(remoteIo.err).toContain('team "acme" already has lead seat "lead"');
    expect(remoteIo.err).toContain('team swap lead <preset>');
  });
});

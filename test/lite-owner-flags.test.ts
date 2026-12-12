import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runAgents } from '../src/commands/agents.ts';
import { runArchive } from '../src/commands/archive.ts';
import { runFallback } from '../src/commands/fallback.ts';
import { runUp } from '../src/commands/up.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T08:40:00Z');
const dirs: string[] = [];
afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeIo(cwd: string, caller: Caller, env: Record<string, string>) {
  const io = testIo(cwd, caller);
  io.env = { ...io.env, ...env };
  return io;
}

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-owner-flags-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const workerCwd = join(base, 'worktrees', 'worker');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(workerCwd, { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
  - ${workerCwd}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: ../worktrees/worker
    launch: claude
`);
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
  });
  return { base, root, workerCwd, home };
}

function addSources(w: ReturnType<typeof makeWorld>): AddSources {
  return {
    home: w.home,
    now: () => NOW,
    launch: {} as never,
    sessionState: () => 'running',
    workspaces: () => [{ id: 'ws-lead', label: 'lead' }],
    agents: () => [{ name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: w.root }],
    standing: () => ({ kind: 'none' }),
    doctor: {
      home: w.home,
      now: () => NOW,
      which: () => '/usr/bin/fake-claude',
      version: () => '2.0.0',
      loggedIn: () => true,
      herdrVersion: () => '0.9.5',
      sessionRunning: () => true,
      sessionState: () => 'running',
      agents: () => [],
    } as never,
  };
}

describe('lite mode admits owner-only flag gates while lite off keeps refusals', () => {
  test('team add <declared-seat> --model/--effort: lite OFF refuses, lite ON admits', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };

    const offIo = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    const offCode = await runAdd(['worker', '--model', 'sonnet', '--effort', 'high', '--dry-run'], offIo, addSources(w));
    expect(offCode).toBe(1);
    expect(offIo.err).toContain("--model and --effort on a declared seat are the owner's");

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const onCode = await runAdd(['worker', '--model', 'sonnet', '--effort', 'high', '--dry-run'], onIo, addSources(w));
    expect(onCode, `${onIo.out}\n${onIo.err}`).toBe(0);
    expect(onIo.err).not.toContain("--model and --effort on a declared seat are the owner's");
  });

  test('team add <declared-seat> --session: lite OFF refuses, lite ON admits', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };

    const offIo = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    const offCode = await runAdd(['worker', '--session', 'acme', '--dry-run'], offIo, addSources(w));
    expect(offCode).toBe(1);
    expect(offIo.err).toContain("--session is the owner's");

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const onCode = await runAdd(['worker', '--session', 'acme', '--dry-run'], onIo, addSources(w));
    expect(onCode, `${onIo.out}\n${onIo.err}`).toBe(0);
    expect(onIo.err).not.toContain("--session is the owner's");
  });

  test('team archive --out: lite OFF refuses, lite ON passes --out owner gate', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const outDir = join(w.base, 'archive-out');

    const offIo = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    const offCode = await runArchive(['--out', outDir, '--dry-run'], offIo, { home: w.home, now: () => NOW } as never);
    expect(offCode).toBe(1);
    expect(offIo.err).toContain("--out is the owner's");

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const archCode = await runArchive(['--out', outDir, '--keep-running', '--dry-run'], onIo, { home: w.home, now: () => NOW } as never);
    expect(archCode, `${onIo.out}\n${onIo.err}`).toBe(0);
    expect(onIo.err).not.toContain("--out is the owner's");
  });

  test('team fallback prune --apply and team agents prune --apply: lite OFF refuses, lite ON admits', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };

    const fbOff = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    expect(await runFallback(['prune', '--apply'], fbOff, { home: w.home, now: () => NOW })).toBe(1);
    expect(fbOff.err).toContain("--apply is the owner's");

    const fbOn = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    await runFallback(['prune', '--apply'], fbOn, { home: w.home, now: () => NOW });
    expect(fbOn.err).not.toContain("--apply is the owner's");

    const agOff = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    expect(await runAgents(['prune', '--apply'], agOff, { home: w.home, now: () => NOW })).toBe(1);
    expect(agOff.err).toContain("--apply is the owner's");

    const agOn = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const agOnCode = await runAgents(['prune', '--apply'], agOn, { home: w.home, now: () => NOW });
    expect(agOnCode, `${agOn.out}\n${agOn.err}`).toBe(0);
    expect(agOn.err).not.toContain("--apply is the owner's");
  });

  test('team up --dry-run under lite silences the no-approval-record notice', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };
    const upSources = {
      home: w.home,
      now: () => NOW,
      sessionRunning: () => false,
      sessionState: () => 'absent' as const,
      agents: () => [],
      standing: () => ({ kind: 'none' as const }),
      doctor: {
        home: w.home,
        now: () => NOW,
        which: () => '/usr/bin/fake-claude',
        version: () => '2.0.0',
        loggedIn: () => true,
        herdrVersion: () => '0.9.5',
        sessionRunning: () => false,
        sessionState: () => 'absent',
        agents: () => [],
      } as never,
      launch: {
        sessionRunning: () => false,
        agentList: () => [],
        workspaceList: () => [],
        workspacePanes: () => [],
        sleep: async () => {},
        now: () => NOW,
      } as never,
    };

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    await runUp(['--dry-run'], onIo, upSources);
    expect(`${onIo.out}\n${onIo.err}`).not.toContain('has no approval record');
  });
});

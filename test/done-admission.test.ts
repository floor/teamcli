// Before/after admission table proof for `team done`.
// Measures every caller class (owner, lead, the seat itself, another seat, another team,
// the daemon, the remote entity main) against `runDone` with synthetic fixtures only.
// The same table tests must pass identically before and after adding COMMAND_GATES.done.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { runDone } from '../src/commands/done.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { COMMAND_GATES } from '../src/permissions/map.ts';
import { resolvePermission } from '../src/permissions/resolve.ts';
import { emptySession, updateState } from '../src/state.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T22:30:00Z');
const SSH_ANCESTORS: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 1, name: 'systemd' }];
const HERDR_ANCESTORS: Process[] = [{ pid: 50, name: 'zsh' }, { pid: 49, name: 'herdr' }, { pid: 1, name: 'launchd' }];
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'done-admission-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'acme');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q'], {
    cwd: root,
    stdio: 'ignore',
    env: gitEnv(),
  });
  const lobby = resolveLobby(home, { entity: 'acme' });
  mkdirSync(lobby, { recursive: true });
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1
project: acme
entity: acme
session: acme
coordinator: chief
operator: chief
workspace:
  mode: shared
trust:
  - ${root}
  - ${lobby}
seats:
  - name: chief
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: helper
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: peer
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`,
  );
  updateState(join(root, '.agents'), (state) => {
    state.sessions.acme = emptySession();
    state.sessions.acme.seats.chief = { stage: 'ready', pane: 'pane-chief' };
    state.sessions.acme.seats.helper = { stage: 'ready', pane: 'pane-helper' };
    state.sessions.acme.seats.peer = { stage: 'ready', pane: 'pane-peer' };
  });
  const sources = { home, now: () => NOW };
  const completionPath = (taskId: string) => join(root, '.agents', 'completions', `${taskId}.json`);
  return { home, root, sources, completionPath };
}

describe('done admission table (must remain identical before and after COMMAND_GATES.done)', () => {
  test('owner: admitted with --seat <declared>, refused (exit 2) without --seat', async () => {
    const w = makeWorld();
    const okIo = testIo(w.root, { kind: 'owner' });
    expect(await runDone(['task-owner-1', '--seat', 'helper'], okIo, w.sources), okIo.err).toBe(0);
    expect(existsSync(w.completionPath('task-owner-1'))).toBe(true);

    const noSeatIo = testIo(w.root, { kind: 'owner' });
    expect(await runDone(['task-owner-2'], noSeatIo, w.sources)).toBe(2);
    expect(noSeatIo.err).toContain('--seat <name> is required');
    expect(existsSync(w.completionPath('task-owner-2'))).toBe(false);
  });

  test('lead: admitted for itself and for another declared seat via --seat', async () => {
    const w = makeWorld();
    const lead: Caller = { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' };

    const selfIo = testIo(w.root, lead);
    expect(await runDone(['task-lead-self'], selfIo, w.sources), selfIo.err).toBe(0);
    expect(existsSync(w.completionPath('task-lead-self'))).toBe(true);

    const otherIo = testIo(w.root, lead);
    expect(await runDone(['task-lead-other', '--seat', 'helper'], otherIo, w.sources), otherIo.err).toBe(0);
    expect(existsSync(w.completionPath('task-lead-other'))).toBe(true);
  });

  test('the seat itself: admitted without --seat and with --seat <self>', async () => {
    const w = makeWorld();
    const selfSeat: Caller = { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' };

    const io1 = testIo(w.root, selfSeat);
    expect(await runDone(['task-self-1'], io1, w.sources), io1.err).toBe(0);
    expect(existsSync(w.completionPath('task-self-1'))).toBe(true);

    const io2 = testIo(w.root, selfSeat);
    expect(await runDone(['task-self-2', '--seat', 'helper'], io2, w.sources), io2.err).toBe(0);
    expect(existsSync(w.completionPath('task-self-2'))).toBe(true);
  });

  test('another seat (non-lead) passing --seat <peer>: refused (exit 1)', async () => {
    const w = makeWorld();
    const helper: Caller = { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' };
    const io = testIo(w.root, helper);
    expect(await runDone(['task-other-seat', '--seat', 'peer'], io, w.sources)).toBe(1);
    expect(io.err).toContain('may only record completion for itself');
    expect(existsSync(w.completionPath('task-other-seat'))).toBe(false);
  });

  test('another team (seat placed in a different session via real placement): refused (exit 1)', async () => {
    const w = makeWorld();
    const io = testIo(w.root);
    delete io.caller;
    io.callerSources = (session) => ({
      ancestors: () => HERDR_ANCESTORS,
      // Only session `other-team` has this pane; `acme` has no pane for it.
      agents: () => (session === 'other-team'
        ? [{ pane: 'pane-outsider', workspace: 'ws-out', name: 'outsider', status: 'idle', agent: 'claude-code', cwd: w.root }]
        : [{ pane: 'pane-helper', workspace: 'ws-helper', name: 'helper', status: 'idle', agent: 'claude-code', cwd: w.root }]),
      paneRootPid: (pane) => (pane === 'pane-outsider' ? 50 : 999),
      env: { HERDR_PANE_ID: 'pane-outsider' },
      stdinIsTTY: false,
    });
    expect(await runDone(['task-other-team', '--seat', 'helper'], io, w.sources)).toBe(1);
    expect(io.err).toContain('only the owner or a placed seat of this team');
    expect(existsSync(w.completionPath('task-other-team'))).toBe(false);
  });

  test('the daemon: refused (exit 1)', async () => {
    const w = makeWorld();
    const daemonIo = testIo(w.root, { kind: 'daemon' });
    expect(await runDone(['task-daemon', '--seat', 'helper'], daemonIo, w.sources)).toBe(1);
    expect(existsSync(w.completionPath('task-daemon'))).toBe(false);
  });

  test('the remote entity main (remote-main caller and unplaced SSH caller): refused (exit 1)', async () => {
    const w = makeWorld();
    const remoteMainIo = testIo(w.root, { kind: 'remote-main', entity: 'acme', seat: 'chief', team: 'acme', machine: 'mac' });
    expect(await runDone(['task-remote-main-1', '--seat', 'helper'], remoteMainIo, w.sources)).toBe(1);
    expect(existsSync(w.completionPath('task-remote-main-1'))).toBe(false);

    const sshIo = testIo(w.root);
    delete ioSafe(sshIo).caller;
    sshIo.callerSources = () => ({
      ancestors: () => SSH_ANCESTORS,
      agents: () => null,
      paneRootPid: () => null,
      env: { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22' },
      stdinIsTTY: false,
    });
    expect(await runDone(['task-remote-main-2', '--seat', 'helper'], sshIo, w.sources)).toBe(1);
    expect(existsSync(w.completionPath('task-remote-main-2'))).toBe(false);
  });
});

function ioSafe<T>(value: T): T {
  return value;
}

describe('COMMAND_GATES.done row matches done admission', () => {
  test('COMMAND_GATES.done is owner-or-own-team with done.ts terminal proof and matches resolvePermission', () => {
    expect(COMMAND_GATES.done).toEqual({
      kind: 'owner-or-own-team',
      why: 'a placed seat of this team records completion for itself, and a lead or the owner may pass --seat for any declared seat of this team',
      terminal: {
        who: 'the owner or a placed seat of this team',
        where: 'a terminal outside the pane host or its own pane',
      },
    });
    const team = { id: 'team-acme' };
    const target = { root: '/tmp/acme' };
    expect(resolvePermission({ kind: 'owner' }, team, 'done', [], target, { terminal: true }).effect).toBe('allow');
    expect(resolvePermission({ kind: 'seat', seat: 'helper', agent: 'agt_1', team: 'team-acme', role: 'implementer', bundle: [], leads: false }, team, 'done', [], target, { terminal: true }).effect).toBe('allow');
    expect(resolvePermission({ kind: 'seat', seat: 'outsider', agent: 'agt_2', team: 'team-other', role: 'implementer', bundle: [], leads: false }, team, 'done', [], target, { terminal: true }).effect).toBe('deny');
    expect(resolvePermission({ kind: 'owner' }, team, 'done', [], target, {}).effect).toBe('deny');
    expect(resolvePermission(null, team, 'done', [], target, { terminal: true }).effect).toBe('deny');
  });
});

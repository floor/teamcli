// Before/after admission table proof for `team daemon restore` (live and `--dry-run`).
// Measures all eight caller classes (owner, lead, the seat itself, another seat, another team,
// the daemon, the remote entity main, an unplaced terminal) against `runDaemon` with synthetic
// HOME only (no live teams, panes, or SSH).
// The same table tests must pass identically before and after adding COMMAND_GATES['daemon:restore'].
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { runDaemon, type DaemonCommandSources } from '../src/commands/daemon.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { COMMAND_GATES } from '../src/permissions/map.ts';
import { resolvePermission } from '../src/permissions/resolve.ts';
import { emptySession, updateState } from '../src/state.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T22:45:00Z');
const SSH_ANCESTORS: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 1, name: 'systemd' }];
const HERDR_ANCESTORS: Process[] = [{ pid: 50, name: 'zsh' }, { pid: 49, name: 'herdr' }, { pid: 1, name: 'launchd' }];
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'daemon-restore-adm-')));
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
  const sources: DaemonCommandSources = {
    home,
    accountHome: home,
    now: () => NOW,
  };
  return { home, root, sources };
}

describe('daemon restore admission table (must remain identical before and after COMMAND_GATES["daemon:restore"])', () => {
  const cases: readonly [string, (root: string) => ReturnType<typeof testIo>, number, number][] = [
    ['owner', (root) => testIo(root, { kind: 'owner' }), 0, 0],
    ['lead', (root) => testIo(root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' }), 1, 0],
    ['the seat itself', (root) => testIo(root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' }), 1, 0],
    ['another seat', (root) => testIo(root, { kind: 'seat', name: 'peer', pane: 'pane-peer', session: 'acme' }), 1, 0],
    [
      'another team',
      (root) => {
        const io = testIo(root);
        delete io.caller;
        io.callerSources = (session) => ({
          ancestors: () => HERDR_ANCESTORS,
          agents: () => (session === 'other-team'
            ? [{ pane: 'pane-outsider', workspace: 'ws-out', name: 'outsider', status: 'idle', agent: 'claude-code', cwd: root }]
            : []),
          paneRootPid: (pane) => (pane === 'pane-outsider' ? 50 : 999),
          env: { HERDR_PANE_ID: 'pane-outsider' },
          stdinIsTTY: false,
        });
        return io;
      },
      1,
      0,
    ],
    ['the daemon', (root) => testIo(root, { kind: 'daemon' }), 1, 0],
    [
      'the remote entity main',
      (root) => {
        const io = testIo(root, { kind: 'remote-main', entity: 'acme', seat: 'chief', team: 'acme', machine: 'mac' });
        io.callerSources = () => ({
          ancestors: () => SSH_ANCESTORS,
          agents: () => null,
          paneRootPid: () => null,
          env: { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22' },
          stdinIsTTY: false,
        });
        return io;
      },
      1,
      0,
    ],
    ['an unplaced terminal', (root) => testIo(root, { kind: 'unplaced', reason: 'unplaced terminal' } as Caller), 1, 0],
  ];

  for (const [label, makeIo, liveExpected, dryExpected] of cases) {
    test(`${label}: live exits ${String(liveExpected)}, --dry-run exits ${String(dryExpected)}`, async () => {
      const w = makeWorld();
      const liveIo = makeIo(w.root);
      const liveCode = await runDaemon(['restore'], liveIo, w.sources);
      expect(liveCode, `${label} live err=${liveIo.err}`).toBe(liveExpected);

      const dryIo = makeIo(w.root);
      const dryCode = await runDaemon(['restore', '--dry-run'], dryIo, w.sources);
      expect(dryCode, `${label} dry-run err=${dryIo.err}`).toBe(dryExpected);
      expect(dryIo.out).toContain('dry run: nothing was run');
    });
  }
});

describe('COMMAND_GATES["daemon:restore"] row matches daemon restore admission', () => {
  test('COMMAND_GATES["daemon:restore"] is owner-only and matches resolvePermission', () => {
    expect(COMMAND_GATES['daemon:restore']).toEqual({
      kind: 'owner-only',
      why: 'running a reboot-restore pass is the owner\'s act under the daemon gate (the owner, or the owner\'s dev-mode admission for a placed lead); --dry-run inspects the plan and changes nothing for any caller',
    });
    const team = { id: 'team-acme' };
    const target = { root: '/tmp/acme' };
    expect(resolvePermission({ kind: 'owner' }, team, 'daemon:restore', [], target, { terminal: true }).effect).toBe('allow');
    expect(resolvePermission({ kind: 'seat', seat: 'chief', agent: 'agt_1', team: 'team-acme', role: 'coordinator', bundle: [], leads: true }, team, 'daemon:restore', [], target, { terminal: true }).effect).toBe('deny');
    expect(resolvePermission({ kind: 'seat', seat: 'helper', agent: 'agt_2', team: 'team-acme', role: 'implementer', bundle: [], leads: false }, team, 'daemon:restore', [], target, { terminal: true }).effect).toBe('deny');
    expect(resolvePermission(null, team, 'daemon:restore', [], target, { terminal: true }).effect).toBe('deny');
  });
});

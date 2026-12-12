import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { stateOfPane } from '../src/commands/down.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { readScreen } from '../src/watch/screen.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-12-12T02:20:00Z');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Sanitized Grok Build 2.0.15 permission prompt frame (exact chrome from live capture)
const GROK_2015_PERMISSION_FRAME = [
  '  sandbox:team-seat-acme-worker ~/C/acme/worker                                 70k / 256k │ [Dashboard]',
  '     ◆ Running show process command lines',
  '   ◆ Show process command lines… 17m51s                                         19m24s ⇣70.2k [↓][stop]',
  '  ┃',
  '  ┃  ›  Show process command lines',
  '  ┃  │ ps -ax -o pid=,command= | awk \'/worker/ && !/awk/ {print}\'',
  '  ┃  ← widen scope',
  '  ┃',
  '  ┃  2 (●) Yes, proceed',
  '  ┃  3 (○) No, reject (type to add feedback)',
  '  ┃  4 (○) Never allow: awk /worker/ && !/awk/ {print}',
  '  ┃    (○) Yes, and don\'t ask again for anything (always-approve mode)',
  '  ┃',
  '  2/4:select  │  Tab:next option  │  ←:scope  │  Ctrl+c:cancel  │  Esc:scrollback                [unified]',
].join('\n');

const GROK_TRUST_FRAME = [
  'Do you trust the contents of this directory?',
  '  Yes, proceed  y',
  '  No, quit      n',
].join('\n');

const GROK_UNKNOWN_FRAME = 'some completely unrecognised diagnostic output\nwith no composer or dialog\n';

const GROK_IDLE_FRAME = [
  '  ╭────────────────────────────────────────────╮',
  '  │ ❯                                          │',
  '  ╰────────────── Grok 4.7 (xhigh) ────────────╯',
].join('\n');

function makeGrokWorld(cli: 'grok' | 'cursor', launchCmd: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'restart-perm-')));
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
    role: tester
    cli: ${cli}
    vendor: synthetic
    model: ${cli === 'grok' ? 'Grok' : 'Cursor'}
    version: "4.7"
    cwd: ../worktrees/worker
    launch: ${launchCmd}
`);
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    sess.seats.worker = {
      stage: 'ready',
      pane: 'pane-worker',
      workspace: 'ws-worker',
      start_cwd: workerCwd,
      agent_session: '11111111-2222-4333-8444-555555555555',
      launched: { shell: 100, cli: [200] },
    };
  });
  return { base, root, workerCwd, home };
}

describe('FLO-2133 Part A: grok permission prompt reads as blocked:permission and restart stops via SIGTERM with no keys', () => {
  test('grok 2.0.15 permission prompt frame reads as permission (blocked)', () => {
    const screen = readScreen('grok', GROK_2015_PERMISSION_FRAME);
    expect(screen.kind).toBe('permission');
    const state = stateOfPane('idle', screen, {
      foreground: ['grok'],
      shellBack: false,
      processNames: ['grok'],
      cli: 'grok',
    });
    expect(state).toBe('blocked');
  });

  test('restart of grok seat at permission prompt cancels via SIGTERM with zero keys; unknown and trust frames still refuse', async () => {
    const w = makeGrokWorld('grok', 'grok -m grok-4.7');
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let ended = false;
    let launchedCmd = '';

    const makeSources = (frame: string): RestartSources => ({
      home: w.home,
      now: () => NOW,
      sessionRunning: () => true,
      sessionState: () => 'running',
      workspaces: () => [{ id: 'ws-worker', label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
      agents: () => [{ name: 'worker', agent: 'grok', pane: 'pane-worker', workspace: 'ws-worker', status: 'idle', cwd: w.root, session: '11111111-2222-4333-8444-555555555555' }],
      screen: (_s, _p, cli) => readScreen(cli, frame),
      screenText: () => frame,
      status: () => 'idle',
      foreground: () => (ended ? ['zsh'] : ['grok']),
      shellBack: () => ended,
      processes: () => ({ shell: 100, foreground: ended ? [100] : [200] }),
      standing: () => ({ kind: 'none' }),
      doctor: {
        home: w.home,
        now: () => NOW,
        which: () => '/usr/bin/fake-cli',
        version: () => '2.0.15',
        loggedIn: () => true,
        herdrVersion: () => '0.9.5',
        sessionRunning: () => true,
        sessionState: () => 'running',
        agents: () => [],
      } as never,
      downLaunch: {
        typeText: (_s, _p, t) => { typed.push(t); return true; },
        sendKey: (_s, _p, k) => { keys.push(k); return true; },
        pressEnter: () => { keys.push('Enter'); return true; },
        agentPanes: () => (ended ? [] : ['pane-worker']),
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        stopIo: stopIoFor(join(w.root, '.agents'), {
          running: () => !ended,
          end: () => { ended = true; },
          signals,
        }),
        sleep: async () => {},
        now: () => NOW,
      } as DownLaunch,
      upLaunch: {
        sessionRunning: () => true,
        agentList: () => (ended ? [{ name: 'worker', agent: 'grok', pane: 'pane-worker', workspace: 'ws-worker', status: 'idle', cwd: w.root }] : []),
        workspaceList: () => [{ id: 'ws-worker', label: 'worker' }],
        workspacePanes: () => ['pane-worker'],
        paneText: () => (ended ? GROK_IDLE_FRAME : frame),
        paneRun: (_s: string, _p: string, cmd: string) => { launchedCmd = cmd; return true; },
        createWorkspace: () => ({ workspace: 'ws-new', pane: 'pane-new' }),
        closeWorkspace: () => true,
        renameAgent: () => ({ ok: true }),
        processInfo: () => ({ shell: 100, foreground: [100] }),
        sleep: async () => {},
        now: () => NOW,
      } as unknown as Launch,
    });

    // 1. Dry-run on Grok 2.0.15 permission prompt succeeds and says it will cancel a pending permission prompt
    const dryIo = testIo(w.root, caller);
    const dryCode = await runRestart(['worker', '--dry-run'], dryIo, makeSources(GROK_2015_PERMISSION_FRAME));
    expect(dryCode, `${dryIo.out}\n${dryIo.err}`).toBe(0);
    expect(dryIo.out).toContain('will cancel a pending permission prompt');
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);

    // 2. Unknown screen still refuses
    const unknownIo = testIo(w.root, caller);
    const unknownCode = await runRestart(['worker', '--dry-run'], unknownIo, makeSources(GROK_UNKNOWN_FRAME));
    expect(unknownCode).toBe(1);
    expect(unknownIo.err).toContain('does not recognise');

    // 3. Trust prompt still refuses (never treated as a permission prompt)
    const trustIo = testIo(w.root, caller);
    const trustCode = await runRestart(['worker', '--dry-run'], trustIo, makeSources(GROK_TRUST_FRAME));
    expect(trustCode).toBe(1);
    expect(trustIo.err).toContain('blocked at a prompt');
    expect(launchedCmd).toBe('');
    expect(signals).toEqual([]);
  });
});

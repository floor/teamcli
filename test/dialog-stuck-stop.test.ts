// Targeted tests for Gap 5 (fix/dialog-stuck-stop): synthetic frames and fake hosts only.
// Covers:
// 1. ownPointerInBox wired into stop-guard.ts (exact own pointer admits SIGTERM; edited/foreign pointer still refuses).
// 2. Claude Code custom API-key and account/login dialogs classified as `login` (owner-reserved).
// 3. Proven non-working CLI dialogs cleared via SIGTERM without pressing any choice in stop-guard.ts and restart.ts,
//    with owner-reserved dialogs explicitly reported as never answered, while working/unsent/unknown/question still refuse.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { loadTeamFile } from '../src/file/load.ts';
import {
  isBlockingDialogKind,
  isOwnerReservedDialogKind,
  signalProblem,
  type GuardReads,
  type GuardSeat,
} from '../src/launch/stop-guard.ts';
import { updateState } from '../src/state.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { readScreen } from '../src/watch/screen.ts';
import { CLAUDE_IDLE, gitEnv, recordRenames, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T16:15:00Z');
const CODEX_FOOTER = '  GPT-6.1-Sol high · main · Context 75% left · weekly 71% left';
const CODEX_CHROME = '  ? for shortcuts';
const POINTER_OP1 = 'team: 1 unread message waiting — read them all with: team drops --read --seat operator-1';

const CLAUDE_API_KEY_DIALOG = [
  'Detected a custom API key in your environment',
  'ANTHROPIC_API_KEY: sk-ant-synthetic-key',
  'Do you want to use this API key?',
  '❯ 1. Yes',
  '  2. No (recommended)',
  'Enter to confirm · Esc to cancel',
].join('\n');

const CLAUDE_ACCOUNT_DIALOG = [
  'Claude Code can be used with your Claude subscription or billed based on API usage.',
  'Select login method:',
  '❯ 1. Claude account with subscription',
  '  2. Anthropic Console account',
  'Enter to confirm · Esc to cancel',
].join('\n');

const CLAUDE_TRUST_DIALOG = [
  'Accessing workspace:',
  '/tmp/synthetic-project',
  'Quick safety check: Is this a project you created or one you trust?',
  '❯ 1. Yes, I trust this folder',
  '  2. No, exit',
  'Enter to confirm · Esc to cancel',
].join('\n');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function guardFor(seat: string, cli: string, screen: string, status = 'idle', extra: Partial<GuardReads> = {}): {
  seat: GuardSeat;
  reads: GuardReads;
} {
  return {
    seat: { seat, cli, pane: 'pane-1', workspace: 'ws-1' },
    reads: {
      agents: () => [{ pane: 'pane-1', workspace: 'ws-1', name: seat, status, agent: cli, cwd: '/tmp' }],
      screen: () => screen,
      status: () => status,
      ...extra,
    },
  };
}

describe('stop-guard ownPointerInBox integration', () => {
  test('admits SIGTERM when Codex pane holds only its exact own wake pointer plus empty padding row', () => {
    const frame = ['', `› ${POINTER_OP1}`, '', '', CODEX_FOOTER, CODEX_CHROME].join('\n');
    const g = guardFor('operator-1', 'codex', frame, 'idle');
    expect(signalProblem('SIGTERM', g.seat, g.reads)).toBeNull();
  });

  test('refuses SIGTERM when pointer has any extra character, row, or another seat name', () => {
    for (const bad of [
      ['', `› ${POINTER_OP1}!`, '', '', CODEX_FOOTER, CODEX_CHROME].join('\n'),
      ['', `› ${POINTER_OP1}`, '  extra line', '', CODEX_FOOTER, CODEX_CHROME].join('\n'),
      ['', `› ${POINTER_OP1.replace('--seat operator-1', '--seat other-seat')}`, '', '', CODEX_FOOTER, CODEX_CHROME].join('\n'),
    ]) {
      const g = guardFor('operator-1', 'codex', bad, 'idle');
      expect(signalProblem('SIGTERM', g.seat, g.reads)).not.toBeNull();
    }
  });
});

describe('Claude Code account / custom API-key dialog classification', () => {
  test('classifies custom API-key dialog and login-method dialog as owner-reserved login', () => {
    expect(readScreen('claude-code', CLAUDE_API_KEY_DIALOG).kind).toBe('login');
    expect(readScreen('claude-code', CLAUDE_ACCOUNT_DIALOG).kind).toBe('login');
    expect(isOwnerReservedDialogKind('login')).toBe(true);
    expect(isBlockingDialogKind('login')).toBe(true);
  });

  test('ordinary transcript quoting API-key prose does not match login', () => {
    const prose = [
      'The user asked: Detected a custom API key in your environment — how does it work?',
      '─'.repeat(40),
      '❯ ',
      '─'.repeat(40),
    ].join('\n');
    expect(readScreen('claude-code', prose).kind).not.toBe('login');
  });
});

describe('stop-guard allowBlockingDialog', () => {
  test('admits SIGTERM for proven non-working CLI dialogs (login, trust) and refuses working/unsent/unknown', () => {
    const apiKey = guardFor('tester-kimi', 'claude-code', CLAUDE_API_KEY_DIALOG, 'blocked', { allowBlockingDialog: true });
    expect(signalProblem('SIGTERM', apiKey.seat, apiKey.reads)).toBeNull();

    const account = guardFor('tester-kimi', 'claude-code', CLAUDE_ACCOUNT_DIALOG, 'blocked', { allowBlockingDialog: true });
    expect(signalProblem('SIGTERM', account.seat, account.reads)).toBeNull();

    const trust = guardFor('tester-kimi', 'claude-code', CLAUDE_TRUST_DIALOG, 'blocked', { allowBlockingDialog: true });
    expect(signalProblem('SIGTERM', trust.seat, trust.reads)).toBeNull();

    // Working screen is always refused even with allowBlockingDialog
    const working = guardFor('tester-kimi', 'claude-code', CLAUDE_API_KEY_DIALOG, 'working', { allowBlockingDialog: true });
    expect(signalProblem('SIGTERM', working.seat, working.reads)).not.toBeNull();

    // Unknown screen is always refused even with allowBlockingDialog
    const unknown = guardFor('tester-kimi', 'claude-code', 'garbled partial screen with no known dialog', 'blocked', { allowBlockingDialog: true });
    expect(signalProblem('SIGTERM', unknown.seat, unknown.reads)).not.toBeNull();
  });
});

describe('restart clears proven non-working dialogs via SIGTERM without typing', () => {
  function makeRestartWorld(initialScreen: string, initialStatus = 'blocked') {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'dialog-stop-restart-')));
    dirs.push(base);
    const home = join(base, 'home');
    const root = join(base, 'repo');
    const lobby = join(home, '.config', 'team', 'lobby');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    mkdirSync(join(root, '.agents'), { recursive: true });
    const remote = join(base, 'remote.git');
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '--bare', '-b', 'main', remote], { cwd: base, stdio: 'ignore', env: gitEnv() });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], { cwd: root, stdio: 'ignore', env: gitEnv() });
    writeFileSync(join(root, 'README.md'), 'repo\n');
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', 'README.md'], { cwd: root, stdio: 'ignore', env: gitEnv() });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore', env: gitEnv() });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'remote', 'add', 'origin', remote], { cwd: root, stdio: 'ignore', env: gitEnv() });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'push', '-q', '-u', 'origin', 'main'], { cwd: root, stdio: 'ignore', env: gitEnv() });

    const yaml = `format: 1
project: acme
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
workspace:
  mode: shared
  base: main
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: tester-kimi
    role: tester
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;
    writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
    const loaded = loadTeamFile(root, { home });
    if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
    writeApproval(storePath(loaded.team.project, loaded.root, home), { approval: approvalOf(loaded.team, loaded.root, NOW), file: yaml }, loaded.team.seats, home, NOW);

    const dir = join(root, '.agents');
    updateState(dir, (s) => {
      s.sessions.acme = {
        seats: {
          'tester-kimi': {
            stage: 'ready',
            pane: 'pane-old',
            workspace: 'ws-old',
            launched: { shell: 300, cli: [301], cli_start: [1700000000] },
          },
        },
        worktrees: {},
      };
    });

    let clock = NOW.getTime();
    let oldStopped = false;
    const keys: string[] = [];
    const typed: string[] = [];
    const signals: string[] = [];

    const upLaunch: Launch = {
      sessionState: () => 'running',
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace: () => ({ pane: 'pane-new', workspace: 'ws-new' }),
      paneRun: () => true,
      renameAgent: () => true,
      closeWorkspace: () => true,
      agentPanes: () => (oldStopped ? ['pane-new'] : ['pane-old']),
      agents: () => [],
      workspacePanes: (_s, ws) => [ws === 'ws-old' ? 'pane-old' : 'pane-new'],
      paneText: (_s, pane) => (pane === 'pane-new' ? CLAUDE_IDLE : initialScreen),
      foreground: () => ['claude'],
      processInfo: () => ({ shell: 300, foreground: [301], foregroundNames: ['claude'] }),
      sleep: async (ms) => { clock += ms; },
      now: () => new Date(clock),
    };
    recordRenames(upLaunch);

    const sources: RestartSources = {
      home,
      now: () => new Date(clock),
      sleep: async (ms) => { clock += ms; },
      sessionState: () => 'running',
      sessionRunning: () => true,
      agents: () => (oldStopped ? [] : [{ pane: 'pane-old', workspace: 'ws-old', name: 'tester-kimi', status: initialStatus, agent: 'claude-code', cwd: root }]),
      workspaces: () => (oldStopped ? [{ id: 'ws-new', label: 'tester-kimi' }] : [{ id: 'ws-old', label: 'tester-kimi' }]),
      workspacePanes: (_s, ws) => [ws === 'ws-old' ? 'pane-old' : 'pane-new'],
      screen: (_s, pane) => readScreen('claude-code', pane === 'pane-new' ? CLAUDE_IDLE : initialScreen),
      screenText: (_s, pane) => (pane === 'pane-new' ? CLAUDE_IDLE : initialScreen),
      status: () => initialStatus,
      foreground: () => (oldStopped ? ['zsh'] : ['claude']),
      processes: () => (oldStopped ? { shell: 300, foreground: [300], foregroundNames: ['zsh'] } : { shell: 300, foreground: [301], foregroundNames: ['claude'] }),
      alive: () => !oldStopped,
      startOf: () => 1700000000,
      commandOf: () => 'claude --model claude-opus-5-5',
      upLaunch,
      launch: {
        typeText: (_s, _p, text) => { typed.push(text); return true; },
        sendKey: (_s, _p, key) => { keys.push(key); return true; },
        pressEnter: () => { keys.push('enter'); return true; },
        agentPanes: () => (oldStopped ? [] : ['pane-old']),
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        sleep: async (ms) => { clock += ms; },
        now: () => new Date(clock),
        stopIo: () => ({
          processes: () => (oldStopped ? { shell: 300, foreground: [300], foregroundNames: ['zsh'] } : { shell: 300, foreground: [301], foregroundNames: ['claude'] }),
          startOf: () => 1700000000,
          readProcess: (pid: number) => (pid === 301 && !oldStopped ? { ppid: 300, name: 'claude' } : pid === 300 ? { ppid: 1, name: 'zsh' } : null),
          namedHere: () => true,
          signal: (pid, sig) => { signals.push(`${pid}:${sig}`); oldStopped = true; return true; },
          shellText: () => `${root}\n❯\n`,
          shellCwd: () => root,
          panesOf: () => ['pane-old'],
          sleep: async (ms: number) => { clock += ms; },
          now: () => clock,
        }),
      },
      doctor: {
        version: () => '2.1.288',
        onPath: () => true,
        loggedIn: () => true,
        herdrVersion: () => '0.7.1',
        sessionRunning: () => true,
        now: () => new Date(clock),
        home,
      },
    };

    const teamLog = () => {
      try { return readFileSync(join(dir, 'team.log'), 'utf8'); } catch { return ''; }
    };
    return { root, sources, keys, typed, signals, teamLog };
  }

  test('stops Claude seat cleanly via SIGTERM from owner-reserved custom API-key dialog without pressing any choice', async () => {
    const w = makeRestartWorld(CLAUDE_API_KEY_DIALOG, 'blocked');
    const io = testIo(w.root, { kind: 'owner' });

    const code = await runRestart(['tester-kimi'], io, w.sources);
    expect(code, io.out + io.err).toBe(0);
    expect(w.signals).toEqual(['301:SIGTERM']);
    expect(w.keys).toEqual([]);
    expect(w.typed).toEqual([]);
    expect(io.out).toContain('stopped cleanly via SIGTERM from owner-reserved login dialog (never answered)');
    expect(w.teamLog()).toContain('owner-reserved login dialog (never answered)');
  });

  test('stops Claude seat cleanly via SIGTERM from trust dialog without pressing any choice', async () => {
    const w = makeRestartWorld(CLAUDE_TRUST_DIALOG, 'blocked');
    const io = testIo(w.root, { kind: 'owner' });

    const code = await runRestart(['tester-kimi'], io, w.sources);
    expect(code, io.out + io.err).toBe(0);
    expect(w.signals).toEqual(['301:SIGTERM']);
    expect(w.keys).toEqual([]);
    expect(w.typed).toEqual([]);
    expect(io.out).toContain('stopped cleanly via SIGTERM from trust dialog (no key sent)');
  });
});

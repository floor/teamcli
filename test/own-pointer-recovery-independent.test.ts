// Independent probes for fix/own-pointer-recovery (synthetic frames & fake hosts only).
// Covers:
// 1. Exact own pointer (singular/plural, with/without nonce, 0 or 1 empty padding row) is cleared and verified empty.
// 2. Pointer with ANY extra character, row, prefix, suffix, blank row > 1, grammar mismatch, fold mark, or another seat's name is untouched.
// 3. Text typed between the two reads (or right before the clear key) is never cleared.
// 4. Busy (working) and dialog (permission/question/trust) screens are untouched.
// 5. Restart of a Codex seat holding only its exact own pointer clears it, verifies empty, proceeds cleanly, and never restores it as a draft;
//    restart when the box changes or holds other text refuses without touching the pane.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { seatLockPath } from '../src/launch/seat-lock.ts';
import { holdsOwnPointer, ownPointerInBox, ownPointerSeat } from '../src/send/own-pointer.ts';
import { clearLeftoverWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { writeApproval, storePath } from '../src/store/store.ts';
import { updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { gitEnv, recordRenames, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T14:55:00Z');
const FOOTER = '  GPT-6.1-Sol high · main · Context 75% left · weekly 71% left';
const CHROME = '  ? for shortcuts';
const POINTER_1 = 'team: 1 unread message waiting — read them all with: team drops --read --seat worker';
const POINTER_3_NONCE = 'team: 3 unread messages waiting — read them all with: team drops --read --seat worker [w:a1b2]';

const CODEX_IDLE = [
  '',
  '› ',
  '',
  FOOTER,
  CHROME,
].join('\n');

function codexFrame(bodyLines: string[], headerLines: string[] = []): string {
  return [...headerLines, '', ...bodyLines, '', FOOTER, CHROME].join('\n');
}

function makeWakeHost(reads: (string | null)[], onKey?: (key: string) => boolean): {
  host: TypedWakeHost;
  keys: string[];
  readCount: () => number;
} {
  let idx = 0;
  const keys: string[] = [];
  const host: TypedWakeHost = {
    read: () => {
      const value = reads[Math.min(idx, reads.length - 1)] ?? null;
      idx += 1;
      return value;
    },
    type: () => false,
    enter: () => false,
    key: (_pane, key) => {
      keys.push(key);
      return onKey ? onKey(key) : true;
    },
    wait: async () => {},
  };
  return { host, keys, readCount: () => idx };
}

describe('independent: exact own pointer plus padding is cleared and verified empty', () => {
  for (const [label, pointer, paddingRows] of [
    ['singular, no padding row', POINTER_1, []],
    ['singular, 1 empty padding row', POINTER_1, ['']],
    ['plural with nonce, no padding row', POINTER_3_NONCE, []],
    ['plural with nonce, 1 empty padding row', POINTER_3_NONCE, ['']],
  ] as const) {
    test(`${label}: recognized, cleared, and verified empty`, async () => {
      const rows = [`› ${pointer}`, ...paddingRows];
      const frame = codexFrame(rows);
      expect(readScreen('codex', frame).kind).toBe('unsent');
      expect(ownPointerInBox('codex', 'worker', frame)).toBe(pointer);
      expect(holdsOwnPointer('codex', pointer, frame)).toBe(true);

      const remaining = [...rows];
      let sawCtrlU = false;
      const keys: string[] = [];
      const host: TypedWakeHost = {
        read: () => (remaining.length === 0 ? CODEX_IDLE : codexFrame(remaining)),
        type: () => false,
        enter: () => false,
        key: (_pane, key) => {
          keys.push(key);
          if (key === 'ctrl+u') sawCtrlU = true;
          else if (key === 'ctrl+k' && sawCtrlU) {
            sawCtrlU = false;
            remaining.pop();
          }
          return true;
        },
        wait: async () => {},
      };

      const res = await clearLeftoverWake(host, 'pane-1', 'codex', [pointer], { settleMs: 0 });
      expect(res).not.toBeNull();
      expect(res!.removed).toBe(true);
      expect(res!.pressed).toBe(true);
      const expected = rows.flatMap(() => ['ctrl+u', 'ctrl+k']);
      expect(keys).toEqual(expected);
    });
  }

  test('if the box is not empty after bounded clear rounds, reports removed: false and stops', async () => {
    const frame = codexFrame([`› ${POINTER_1}`, '']);
    const { host, keys } = makeWakeHost([frame]);
    const res = await clearLeftoverWake(host, 'pane-1', 'codex', [POINTER_1], { settleMs: 0 });
    expect(res).not.toBeNull();
    expect(res!.removed).toBe(false);
    expect(res!.pressed).toBe(true);
    expect(keys).toEqual(['ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k']);
  });
});

describe('independent: pointer with any other character, row, prefix, suffix, or seat is untouched', () => {
  const rejectedCases: [string, string[]][] = [
    ['leading extra space (indent 3)', [`›  ${POINTER_1}`, '']],
    ['prefix before pointer', [`› hey ${POINTER_1}`, '']],
    ['single char prefix', [`› .${POINTER_1}`, '']],
    ['single char suffix', [`› ${POINTER_1}.`, '']],
    ['trailing word suffix', [`› ${POINTER_1} note`, '']],
    ['extra text after nonce', [`› ${POINTER_3_NONCE} ok`, '']],
    ['extra non-empty second row', [`› ${POINTER_1}`, '  second line']],
    ['extra dot on second row', [`› ${POINTER_1}`, '  .']],
    ['two extra empty padding rows', [`› ${POINTER_1}`, '', '']],
    ['another seat name', [`› ${POINTER_1.replace('--seat worker', '--seat other-seat')}`, '']],
    ['seat name prefix collision', [`› ${POINTER_1.replace('--seat worker', '--seat worker-2')}`, '']],
    ['singular/plural mismatch (1 messages)', [`› ${POINTER_1.replace('1 unread message', '1 unread messages')}`, '']],
    ['singular/plural mismatch (2 message)', [`› ${POINTER_1.replace('1 unread message', '2 unread message')}`, '']],
    ['zero unread messages', [`› ${POINTER_1.replace('1 unread message', '0 unread messages')}`, '']],
    ['folded paste marker alongside pointer', [`› ${POINTER_1} [Pasted Content 120 chars]`, '']],
  ];

  for (const [label, body] of rejectedCases) {
    test(`${label}: ownPointerInBox returns null and clearLeftoverWake presses 0 keys`, async () => {
      const frame = codexFrame(body);
      expect(ownPointerInBox('codex', 'worker', frame)).toBeNull();
      const { host, keys } = makeWakeHost([frame, frame, frame]);
      const res = await clearLeftoverWake(host, 'pane-1', 'codex', [POINTER_1, POINTER_3_NONCE], { settleMs: 0 });
      expect(res).toBeNull();
      expect(keys).toEqual([]);
    });
  }

  test('non-codex CLI (claude-code) never matches ownPointerInBox', () => {
    const frame = codexFrame([`› ${POINTER_1}`, '']);
    expect(ownPointerInBox('claude-code', 'worker', frame)).toBeNull();
    expect(ownPointerSeat(POINTER_1)).toBe('worker');
  });
});

describe('independent: text typed between the two reads is never cleared', () => {
  test('mutation between first read and second read aborts with 0 keys pressed', async () => {
    const clean = codexFrame([`› ${POINTER_1}`, '']);
    const typed = codexFrame([`› ${POINTER_1} draft`, '']);
    const { host, keys } = makeWakeHost([clean, typed, typed]);

    const res = await clearLeftoverWake(host, 'pane-1', 'codex', [POINTER_1], { settleMs: 0 });
    expect(res).toBeNull();
    expect(keys).toEqual([]);
  });

  test('mutation after both spaced reads but right before the first clear key aborts with 0 keys pressed', async () => {
    const clean = codexFrame([`› ${POINTER_1}`, '']);
    const typed = codexFrame([`› ${POINTER_1}x`, '']);
    // Read 1: clean, Read 2: clean, Read 3 (pre-key fresh check): typed
    const { host, keys } = makeWakeHost([clean, clean, typed]);

    const res = await clearLeftoverWake(host, 'pane-1', 'codex', [POINTER_1], { settleMs: 0 });
    expect(res).not.toBeNull();
    expect(res!.removed).toBe(false);
    expect(res!.pressed).toBe(false);
    expect(keys).toEqual([]);
  });

  test('mutation between first clear key (ctrl+u) and second clear key (ctrl+k) stops before ctrl+k', async () => {
    const clean = codexFrame([`› ${POINTER_1}`, '']);
    const userTypedAfterCtrlU = codexFrame(['› my new draft', '']);
    // Read 1: clean, Read 2: clean, Read 3 (before ctrl+u): clean, Read 4 (before ctrl+k): user typed
    const { host, keys } = makeWakeHost([clean, clean, clean, userTypedAfterCtrlU]);

    const res = await clearLeftoverWake(host, 'pane-1', 'codex', [POINTER_1], { settleMs: 0 });
    expect(res).not.toBeNull();
    expect(res!.removed).toBe(false);
    expect(res!.pressed).toBe(true);
    expect(keys).toEqual(['ctrl+u']);
  });
});

describe('independent: busy or dialog screens are untouched', () => {
  test('working screen with pointer in composer presses 0 keys', async () => {
    const workingFrame = codexFrame(
      [`› ${POINTER_1}`, ''],
      ['• Working (12s • esc to interrupt)'],
    );
    expect(readScreen('codex', workingFrame).kind).toBe('working');
    const { host, keys } = makeWakeHost([workingFrame, workingFrame, workingFrame]);

    const res = await clearLeftoverWake(host, 'pane-1', 'codex', [POINTER_1], { settleMs: 0 });
    expect(res).toBeNull();
    expect(keys).toEqual([]);
  });

  test('permission dialog screen presses 0 keys', async () => {
    const permFrame = [
      'Would you like to run the following command?',
      '  $ echo test',
      `› 1. Yes, proceed (${POINTER_1})`,
      '  2. No, and tell Codex what to do differently',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    expect(['permission', 'question', 'confirmation', 'unknown']).toContain(readScreen('codex', permFrame).kind);
    const { host, keys } = makeWakeHost([permFrame, permFrame, permFrame]);

    const res = await clearLeftoverWake(host, 'pane-1', 'codex', [POINTER_1], { settleMs: 0 });
    expect(res).toBeNull();
    expect(keys).toEqual([]);
  });

  test('trust dialog screen presses 0 keys', async () => {
    const trustFrame = [
      'Trust this folder?',
      '› 1. Trust and continue',
      '  2. No, quit',
      'enter continue · esc quit',
    ].join('\n');
    expect(readScreen('codex', trustFrame).kind).toBe('trust');
    const { host, keys } = makeWakeHost([trustFrame, trustFrame, trustFrame]);

    const res = await clearLeftoverWake(host, 'pane-1', 'codex', [POINTER_1], { settleMs: 0 });
    expect(res).toBeNull();
    expect(keys).toEqual([]);
  });
});

describe('independent: restart of a Codex seat holding only its own pointer', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeRestartWorld(initialScreen: string, onSendKey?: (key: string) => string) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'own-ptr-restart-')));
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
  - name: worker
    role: implementer
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6-sol
`;
    writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
    const loaded = loadTeamFile(root, { home });
    if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
    writeApproval(storePath(loaded.team.project, loaded.root, home), { approval: approvalOf(loaded.team, loaded.root, NOW), file: yaml }, loaded.team.seats, home, NOW);

    const dir = join(root, '.agents');
    updateState(dir, (s) => {
      s.sessions.acme = {
        seats: {
          worker: {
            stage: 'ready',
            pane: 'pane-old',
            workspace: 'ws-old',
            launched: { shell: 300, cli: [301], cli_start: [1700000000] },
          },
        },
        worktrees: {},
      };
    });

    let shown = initialScreen;
    let clock = NOW.getTime();
    let oldStopped = false;
    const keys: string[] = [];
    const pasted: string[] = [];
    const closed: string[] = [];
    const created: string[] = [];
    let seatLockSeenOnKey = false;

    const upLaunch: Launch = {
      sessionState: () => 'running',
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace(_s, _cwd, label) {
        created.push(label);
        return { pane: 'pane-new', workspace: 'ws-new' };
      },
      paneRun: () => true,
      renameAgent: () => true,
      closeWorkspace(_s, ws) { closed.push(ws); return true; },
      agentPanes: () => (oldStopped ? ['pane-new'] : ['pane-old']),
      agents: () => [],
      workspacePanes: (_s, ws) => [ws === 'ws-old' ? 'pane-old' : 'pane-new'],
      paneText: (_s, pane) => (pane === 'pane-new' ? CODEX_IDLE : shown),
      foreground: () => ['codex'],
      processInfo: () => ({ shell: 300, foreground: [301], foregroundNames: ['codex'] }),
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
      agents: () => (oldStopped ? [] : [{ pane: 'pane-old', workspace: 'ws-old', name: 'worker', status: 'idle', agent: 'codex', cwd: root }]),
      workspaces: () => (oldStopped ? [{ id: 'ws-new', label: 'worker' }] : [{ id: 'ws-old', label: 'worker' }]),
      workspacePanes: (_s, ws) => [ws === 'ws-old' ? 'pane-old' : 'pane-new'],
      screen: (_s, pane) => readScreen('codex', pane === 'pane-new' ? CODEX_IDLE : shown),
      screenText: (_s, pane) => (pane === 'pane-new' ? CODEX_IDLE : shown),
      status: () => 'idle',
      foreground: () => (oldStopped ? ['zsh'] : ['codex']),
      processes: () => (oldStopped ? { shell: 300, foreground: [300], foregroundNames: ['zsh'] } : { shell: 300, foreground: [301], foregroundNames: ['codex'] }),
      alive: () => !oldStopped,
      startOf: () => 1700000000,
      commandOf: () => 'codex -m gpt-6-sol',
      upLaunch,
      launch: {
        typeText: (_s, _p, text) => { pasted.push(text); return true; },
        sendKey: (_s, _p, key) => {
          if (existsSync(seatLockPath(dir, 'acme', 'worker'))) seatLockSeenOnKey = true;
          keys.push(key);
          if (onSendKey) shown = onSendKey(key);
          else shown = CODEX_IDLE;
          return true;
        },
        pressEnter: () => true,
        agentPanes: () => (oldStopped ? [] : ['pane-old']),
        closeWorkspace: (_s, ws) => { closed.push(ws); return true; },
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        sleep: async (ms) => { clock += ms; },
        now: () => new Date(clock),
        stopIo: () => ({
          processes: () => (oldStopped ? { shell: 300, foreground: [300], foregroundNames: ['zsh'] } : { shell: 300, foreground: [301], foregroundNames: ['codex'] }),
          startOf: () => 1700000000,
          readProcess: (pid: number) => (pid === 301 && !oldStopped ? { ppid: 300, name: 'codex' } : pid === 300 ? { ppid: 1, name: 'zsh' } : null),
          namedHere: () => true,
          signal: () => { oldStopped = true; return true; },
          shellText: () => `${root}\n❯\n`,
          shellCwd: () => root,
          panesOf: () => ['pane-old'],
          sleep: async (ms: number) => { clock += ms; },
          now: () => clock,
        }),
      },
      doctor: {
        version: () => '0.167.0',
        onPath: () => true,
        loggedIn: () => true,
        herdrVersion: () => '0.7.1',
        sessionRunning: () => true,
        now: () => new Date(clock),
        home,
      },
    };

    return {
      root, dir, sources, keys, pasted, closed, created,
      seatLockSeenOnKey: () => seatLockSeenOnKey,
      setShown: (next: string) => { shown = next; },
    };
  }

  test('restarts cleanly when pane holds only the exact own pointer plus padding, without restoring it as a draft', async () => {
    const remaining = [`› ${POINTER_1}`, ''];
    let sawCtrlU = false;
    const pointerFrame = codexFrame(remaining);
    const w = makeRestartWorld(pointerFrame, (key) => {
      if (key === 'ctrl+u') sawCtrlU = true;
      else if (key === 'ctrl+k' && sawCtrlU) {
        sawCtrlU = false;
        remaining.pop();
      }
      return remaining.length === 0 ? CODEX_IDLE : codexFrame(remaining);
    });
    const io = testIo(w.root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, w.sources);
    expect(code, io.out + io.err).toBe(0);
    expect(w.keys).toEqual(['ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k']);
    expect(w.seatLockSeenOnKey()).toBe(true);
    expect(w.closed).toContain('ws-old');
    expect(w.created).toHaveLength(1);
    expect(w.created[0]).toContain('worker');
    expect(w.pasted).not.toContain(POINTER_1);
    expect(io.out).toContain('cleared its own unsubmitted wake pointer');
  });

  test('refuses restart without pressing clear keys when pane holds pointer plus an extra character', async () => {
    const dirtyFrame = codexFrame([`› ${POINTER_1}!`, '']);
    const w = makeRestartWorld(dirtyFrame);
    const io = testIo(w.root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, w.sources);
    expect(code).toBe(1);
    expect(w.keys).toEqual([]);
    expect(w.closed).toEqual([]);
    expect(w.created).toEqual([]);
  });

  test('refuses restart without stopping if clear does not empty the box', async () => {
    const pointerFrame = codexFrame([`› ${POINTER_1}`, '']);
    // Clear keys fail to empty the box
    const w = makeRestartWorld(pointerFrame, () => pointerFrame);
    const io = testIo(w.root, { kind: 'owner' });

    const code = await runRestart(['worker'], io, w.sources);
    expect(code).toBe(1);
    expect(w.keys).toEqual(['ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k', 'ctrl+u', 'ctrl+k']);
    expect(w.closed).toEqual([]);
    expect(w.created).toEqual([]);
  });
});

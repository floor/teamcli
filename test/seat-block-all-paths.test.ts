// Slice 2b red/green scenes: daemon send handler, daemon wake child, watch
// unread/retry/native passes, and launch answer/dialog paths all consulting
// the shared `readSeatBlock` reading. Synthetic captures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serveWakeChild, type WakeChildDeps } from '../src/daemon/wake/child.ts';
import type { WakeChildRequest } from '../src/daemon/wake/token.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { executePlan, type Host as LaunchHost, type ScreenKind } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { requestDaemon, startSendDaemon, type DaemonHost } from '../src/send/daemon.ts';
import { dropMessage } from '../src/send/native.ts';
import { markPending, nativeNonceOf, writePending } from '../src/send/pending.ts';
import { signRecord } from '../src/send/record.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { reserveWake, wakeMarkAt, wakePath } from '../src/send/wake-marker.ts';
import { expirePendingNative } from '../src/watch/native.ts';
import { retryHeldDrops, type RetryScene } from '../src/watch/retry.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { world, type World } from './send-native-fixtures.ts';

const CURSOR_FIXTURES = join(import.meta.dir, 'fixtures', 'cursor', '2026.10.22');
const CURSOR_IDLE_TASK = readFileSync(join(import.meta.dir, 'fixtures', 'cursor', '2026.11.20', 'idle-task-edited.txt'), 'utf8');
const CURSOR_WORKING = readFileSync(join(CURSOR_FIXTURES, 'working.txt'), 'utf8');

const CURSOR_OUT_OF_USAGE_OVER_COMPOSER = [
  '  ╭───────────────────────────────────────────────╮',
  "  │  You're out of usage.                         │",
  '  │                                               │',
  '  │  ❯ Switch to Auto                             │',
  '  │    Try Again                                  │',
  '  ╰───────────────────────────────────────────────╯',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

const CURSOR_OUT_OF_USAGE_WITH_RESET = [
  "  You're out of usage. Your limit will reset at 3:05 PM",
  '  Switch to Auto / Try Again',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

const UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER = [
  '  Choose how to proceed:',
  '  ❯ Continue on paid tier',
  '    Cancel',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

const CURSOR_TRANSCRIPT_TRY_AGAIN = [
  '  The flake cleared on retry; try again with --verbose if it recurs.',
  '────────────────────────────────────────────────────',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

const UNKNOWN_SCREEN = '  an unfamiliar modal with no known composer';

const CLAUDE_CHANNEL_WITH_QUOTA = [
  'API Error: Request rejected (429) · Usage limit reached · Your limit will reset at 3:05 PM',
  '',
  ' WARNING: Loading development channels',
  '',
  ' --dangerously-load-development-channels is for local channel development only. Do not use',
  ' this option to run channels you have downloaded off the internet.',
  '',
  ' Channels: server:team-inbox',
  '',
  ' ❯ 1. I am using this for local development',
  '   2. Exit',
  '',
  ' Enter to confirm · Esc to cancel',
  '',
].join('\n');

const CODEX_TRUST_PATH = '/home/fixture/worktrees/project/worker';
const CODEX_TRUST_WITH_QUOTA = [
  "You've hit your usage limit. Try again at 3:05 PM.",
  '',
  '  Folder access',
  `  ${CODEX_TRUST_PATH}`,
  '',
  '  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a model request. Continue',
  '  only if you trust these files. Your trust decision will be saved.',
  '',
  '› 1. Trust and continue',
  '  2. Back to Agent Command Center',
  '',
  '  enter continue · esc back',
].join('\n');

const NOW = new Date('2026-12-16T19:00:00.000Z');
const LINE = 'Read /t/mail/abc and do that.';
const ID = '2b7c8e0e-3f5a-4e2b-9d1c-2a6f4b8c1d3e';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function cursorWorld(): World {
  const made = world(['typed'], [
    { name: 'op', role: 'operator', cli: 'cursor', launch: 'cursor-agent' },
  ]);
  cleanups.push(made.cleanup);
  return made;
}

function holdingCursor(text: string): string {
  return CURSOR_IDLE_TASK.replace(
    '  → Add a follow-up',
    () => text.split('\n').map((row, at) => (at === 0 ? `  → ${row}` : `    ${row}`)).join('\n'),
  );
}

function wakeFake(screen: (read: number, enters: number, typed: readonly string[]) => string | null): {
  host: TypedWakeHost;
  typed: string[];
  enters: number;
  keys: string[];
} {
  const typed: string[] = [];
  const keys: string[] = [];
  const state = { enters: 0, reads: 0 };
  return {
    host: {
      read: () => screen(state.reads++, state.enters, typed),
      type: (_pane, text) => { typed.push(text); return true; },
      enter: () => { state.enters += 1; return true; },
      key: (_pane, key) => { keys.push(key); return true; },
      wait: async () => {},
    },
    typed,
    keys,
    get enters() { return state.enters; },
  };
}

function seedSignedDrop(made: World, seat: string, body: string, sentAt: Date): string {
  const dropDir = seatMailDirIn(made.dir, 'acme', seat);
  const signed = signRecord({
    kind: 'message',
    id: ID,
    to: seat,
    to_id: null,
    root: realpathSync(made.root),
    session: 'acme',
    at: sentAt.toISOString(),
    body,
    from: 'owner',
    from_id: null,
    rule: 'the owner',
    thread: ID,
  }, made.home);
  dropMessage(dropDir, ID, `${JSON.stringify(signed, null, 2)}\n`);
  utimesSync(join(dropDir, ID), new Date(), sentAt);
  return dropDir;
}

describe('seat-block all paths: daemon send handler', () => {
  test('daemon send refuses/holds with seat blocked (...) on Cursor usage dialog, unnumbered choice pair, unknown screen, and unreadable screen with zero keys', async () => {
    for (const [label, screen, expected] of [
      ['Cursor out-of-usage', CURSOR_OUT_OF_USAGE_OVER_COMPOSER, 'seat blocked (out of usage)'],
      ['Cursor out-of-usage with reset', CURSOR_OUT_OF_USAGE_WITH_RESET, 'seat blocked (out of usage until 3:05 PM)'],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER, 'seat blocked (choice dialog)'],
      ['unknown screen', UNKNOWN_SCREEN, 'seat blocked (screen not recognised)'],
      ['unreadable screen', null, 'seat blocked (screen unreadable)'],
    ] as const) {
      const made = cursorWorld();
      const loaded = loadTeamFile(made.root, { home: made.home });
      if (!loaded.ok) throw new Error('fixture team did not load');
      const typed: string[] = [];
      let enters = 0;
      const host: DaemonHost = {
        home: made.home,
        now: () => NOW,
        agents: () => [{ name: 'op', pane: 'pane-1' }],
        processInfo: () => ({ shell: 100, foreground: [200] }),
        socketsDir: made.sockets,
        deliver: async () => ({ ok: false, reason: 'no socket' }),
        native: {
          typeText: (_s, _p, t) => { typed.push(t); return true; },
          pressEnter: () => { enters += 1; return true; },
          status: () => 'idle',
          paneText: () => screen,
          wait: async () => {},
        },
      };
      const started = await startSendDaemon({ root: made.root, dir: made.dir, team: loaded.team, host });
      if (started.kind !== 'serving') throw new Error(started.kind);
      cleanups.push(() => started.handle.close());

      const answer = await requestDaemon(started.handle.socketPath, {
        v: 1,
        op: 'send',
        from: 'owner',
        to: 'op',
        body: 'merge line ready',
      });
      expect(answer !== null && 'ok' in answer ? answer.ok : null, label).toBe(false);
      expect(answer !== null && 'detail' in answer ? answer.detail : '', label).toContain(expected);
      expect(typed, label).toEqual([]);
      expect(enters, label).toBe(0);
    }
  });
});

describe('seat-block all paths: daemon wake child', () => {
  test('serveWakeChild reports seat blocked (...) with zero keys on Cursor usage dialog, unnumbered choice pair, and unreadable screen', async () => {
    for (const [label, screen, expected] of [
      ['Cursor out-of-usage', CURSOR_OUT_OF_USAGE_OVER_COMPOSER, 'seat blocked (out of usage)'],
      ['Cursor out-of-usage with reset', CURSOR_OUT_OF_USAGE_WITH_RESET, 'seat blocked (out of usage until 3:05 PM)'],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER, 'seat blocked (choice dialog)'],
      ['unreadable screen', null, 'seat blocked (screen unreadable)'],
    ] as const) {
      const made = cursorWorld();
      const drops = join(made.dir, 'wake-drops');
      mkdirSync(drops, { recursive: true });
      const dropPath = join(drops, ID);
      writeFileSync(dropPath, 'staged\n', { mode: 0o600 });
      const req: WakeChildRequest = {
        version: 1,
        id: ID,
        seat: 'op',
        session: 'acme',
        cli: 'cursor',
        line: LINE,
        dropPath,
        dir: made.dir,
        root: made.root,
        project: 'acme',
        home: made.home,
        from: 'owner',
        body: 'hello',
        from_team: 'acme',
        stagedAt: NOW.getTime() - 1000,
      };
      const marker = wakePath(dirname(dropPath), ID);
      expect(reserveWake(marker, { id: ID, at: NOW.toISOString(), state: 'reserved' })).toBe(true);
      const pane = wakeFake(() => screen);
      const deps: WakeChildDeps = {
        agents: () => [{ name: 'op', pane: 'pane-1' }],
        processes: () => ({ shell: 100, foreground: [200] }),
        wakeHost: () => pane.host,
        walk: (h, p, l, c, opts) => deliverTypedWake(h, p, l, c, { ...opts, settleMs: 1, enterSettleMs: 1, pollMs: 1, verifyMs: 1 }),
        now: () => NOW,
      };
      const outcome = await serveWakeChild(req, deps);
      expect(outcome.outcome, label).toBe('failed');
      if (outcome.outcome === 'failed') {
        expect(outcome.reason, label).toContain(expected);
      }
      expect(wakeMarkAt(marker), label).toBeNull();
      expect(pane.typed, label).toEqual([]);
      expect(pane.enters, label).toBe(0);
    }
  });
});

describe('seat-block all paths: watch unread, retry, and native passes', () => {
  test('watch unread pass sends zero keys on blocked screens and still wakes on transcript "try again" above rule', async () => {
    for (const [label, screen, shouldDeliver] of [
      ['Cursor out-of-usage', CURSOR_OUT_OF_USAGE_OVER_COMPOSER, false],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER, false],
      ['unreadable screen', null, false],
      ['transcript try again above rule', CURSOR_TRANSCRIPT_TRY_AGAIN, true],
    ] as const) {
      const made = cursorWorld();
      const loaded = loadTeamFile(made.root, { home: made.home });
      if (!loaded.ok) throw new Error('fixture team did not load');
      seedSignedDrop(made, 'op', 'check merge queue', new Date(NOW.getTime() - 120_000));

      const pane = wakeFake((read, enters, typed) => (
        enters > 0 ? CURSOR_WORKING : read < 2 ? screen : holdingCursor(typed[typed.length - 1] ?? '')
      ));
      let typedWakeCalls = 0;
      const scene: RetryScene = {
        dir: made.dir,
        root: made.root,
        home: made.home,
        session: 'acme',
        ownPane: null,
        team: loaded.team,
        live: {
          running: true,
          workspaces: [],
          agents: [{ name: 'op', agent: 'cursor', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: null }],
          screens: screen === null ? {} : { 'pane-1': screen },
        },
        now: NOW,
        say: () => {},
        sources: {
          screen: () => screen,
          status: () => 'idle',
          typeText: () => false,
          pressEnter: () => false,
          sleep: async () => {},
          typedWake: (p, l, c, _s, opts) => {
            typedWakeCalls += 1;
            return deliverTypedWake(pane.host, p, l, c, { ...opts, settleMs: 1, enterSettleMs: 1, pollMs: 1, verifyMs: 1 });
          },
        },
      };
      await wakeUnreadDrops(scene, { unreadAfter: 30 });
      if (shouldDeliver) {
        expect(pane.typed.length, label).toBe(1);
        expect(pane.enters, label).toBe(1);
      } else {
        expect(typedWakeCalls, label).toBe(0);
        expect(pane.typed, label).toEqual([]);
        expect(pane.enters, label).toBe(0);
      }
    }
  });

  test('watch retry pass sends zero keys on Cursor out-of-usage, unnumbered choice pair, and unreadable screen', async () => {
    for (const [label, screen] of [
      ['Cursor out-of-usage', CURSOR_OUT_OF_USAGE_OVER_COMPOSER],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER],
      ['unreadable screen', null],
    ] as const) {
      const made = cursorWorld();
      const loaded = loadTeamFile(made.root, { home: made.home });
      if (!loaded.ok) throw new Error('fixture team did not load');
      const sentAt = new Date(NOW.getTime() - 60_000);
      const dropDir = seedSignedDrop(made, 'op', 'retry me', sentAt);
      markPending(dropDir, { ts: sentAt.toISOString(), from: 'owner', to: 'op', body: 'retry me', id: ID, thread: ID });

      const typed: string[] = [];
      let enters = 0;
      const scene: RetryScene = {
        dir: made.dir,
        root: made.root,
        home: made.home,
        session: 'acme',
        ownPane: null,
        team: loaded.team,
        live: {
          running: true,
          workspaces: [],
          agents: [{ name: 'op', agent: 'cursor', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: null }],
          screens: screen === null ? {} : { 'pane-1': screen },
        },
        now: NOW,
        say: () => {},
        sources: {
          screen: () => screen,
          status: () => 'idle',
          typeText: (_p, t) => { typed.push(t); return true; },
          pressEnter: () => { enters += 1; return true; },
          processes: () => ({ shell: 100, foreground: [200] }),
          sleep: async () => {},
        },
      };
      await retryHeldDrops(scene);
      expect(typed, label).toEqual([]);
      expect(enters, label).toBe(0);
    }
  });

  test('watch native fallback pass sends zero keys on Cursor out-of-usage, unnumbered choice pair, and unreadable screen', async () => {
    for (const [label, screen] of [
      ['Cursor out-of-usage', CURSOR_OUT_OF_USAGE_OVER_COMPOSER],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER],
      ['unreadable screen', null],
    ] as const) {
      const made = cursorWorld();
      const loaded = loadTeamFile(made.root, { home: made.home });
      if (!loaded.ok) throw new Error('fixture team did not load');
      const oldTs = new Date(NOW.getTime() - 15 * 60_000).toISOString();
      const wrote = writePending('acme', made.root, made.home, {
        v: 1,
        id: ID,
        nonce: nativeNonceOf(ID),
        ts: oldTs,
        from: 'owner',
        from_id: null,
        to: 'op',
        to_id: null,
        team: 'acme',
        address: 'uds:/tmp/op.sock',
        body: 'handoff note',
        session: 'acme',
        root: made.root,
        project: 'acme',
        pane: 'pane-1',
        cli: 'cursor',
        rule: 'the owner',
        fallback: ['typed', 'drop'],
      });
      expect(wrote.ok, label).toBe(true);
      const typed: string[] = [];
      let enters = 0;
      const scene: RetryScene = {
        dir: made.dir,
        root: made.root,
        home: made.home,
        session: 'acme',
        ownPane: null,
        team: loaded.team,
        live: {
          running: true,
          workspaces: [],
          agents: [{ name: 'op', agent: 'cursor', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: null }],
          screens: screen === null ? {} : { 'pane-1': screen },
        },
        now: NOW,
        say: () => {},
        sources: {
          screen: () => screen,
          status: () => 'idle',
          typeText: (_p, t) => { typed.push(t); return true; },
          pressEnter: () => { enters += 1; return true; },
          processes: () => ({ shell: 100, foreground: [200] }),
          sleep: async () => {},
        },
      };
      await expirePendingNative(scene);
      expect(typed, label).toEqual([]);
      expect(enters, label).toBe(0);
      expect(existsSync(join(seatMailDirIn(made.dir, 'acme', 'op'), ID)), label).toBe(true);
    }
  });
});

describe('seat-block all paths: launch answer and dialog guards', () => {
  test('case answer sends zero keys when live pane shows Cursor usage dialog, unnumbered choice pair, or unreadable screen', async () => {
    for (const [label, screen] of [
      ['Cursor out-of-usage', CURSOR_OUT_OF_USAGE_OVER_COMPOSER],
      ['unnumbered choice pair', UNNUMBERED_CHOICE_PAIR_OVER_COMPOSER],
      ['unreadable screen', null],
    ] as const) {
      const sentKeys: string[] = [];
      const logs: string[] = [];
      const steps: Step[] = [{
        kind: 'run',
        argv: ['herdr', 'pane', 'send-keys', 'pane-1', 'escape'],
        do: { do: 'answer', seat: 'op', pane: 'pane-1', cli: 'cursor', keys: ['escape', 'enter'] },
      }];
      const host: LaunchHost = {
        startServer: () => true,
        sessionUp: () => true,
        createWorkspace: () => null,
        paneRun: () => false,
        typeLine: () => false,
        renameAgent: () => false,
        closeWorkspace: () => true,
        stopSession: () => true,
        kill: () => true,
        agentPanes: () => ['pane-1'],
        classify: (): ScreenKind => 'unknown',
        paneText: () => screen,
        sendKey: (_s, _p, key) => { sentKeys.push(key); return true; },
        sleep: async () => {},
        now: () => NOW.getTime(),
        allow: () => null,
        record: () => {},
        running: () => {},
        drop: () => true,
        say: () => {},
        log: (_who, what) => logs.push(what),
      };
      await executePlan(steps, 'acme', host);
      expect(sentKeys, label).toEqual([]);
      expect(logs.some((line) => line.includes('seat blocked')), label).toBe(true);
    }
  });

  test('answerChannelDialog refuses with zero keys when a quota wall appears on the pane', async () => {
    const keys: string[] = [];
    let clock = 0;
    const channelLine = 'claude --dangerously-load-development-channels server:team-inbox --model claude-opus-5-5';
    const host: LaunchHost = {
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace: () => ({ pane: 'pane-1', workspace: 'w1' }),
      paneRun: () => true,
      typeLine: () => false,
      renameAgent: () => true,
      closeWorkspace: () => true,
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => ['pane-1'],
      agentList: () => [{ name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'blocked', cwd: null }],
      classify: (): ScreenKind => 'question',
      paneText: () => CLAUDE_CHANNEL_WITH_QUOTA,
      foreground: () => ['claude'],
      pressEnter: () => { keys.push('enter'); return true; },
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      allow: () => null,
      record: () => {},
      running: () => {},
      drop: () => true,
      say: () => {},
      log: () => {},
    };
    const steps: Step[] = [
      { kind: 'run', argv: [], do: { do: 'launch', seat: 'lead', label: 'lead', command: channelLine, pane: 'pane-1', workspace: 'w1', cli: 'claude-code' } },
      { kind: 'wait', text: 'idle', do: { do: 'idle', seat: 'lead', label: 'lead', cli: 'claude-code', seconds: 10, command: channelLine, pane: 'pane-1', workspace: 'w1', repairLine: 'repair' } },
    ];
    await executePlan(steps, 'acme', host);
    expect(keys).toEqual([]);
  });

  test('advanceFolderTrust refuses with zero keys when a quota wall appears on the pane', async () => {
    let sent = false;
    let keys = 0;
    let clock = 0;
    const pane = 'pane-worker';
    const workspace = 'space-worker';
    const command = 'codex --model fixture';
    const steps: Step[] = [
      { kind: 'run', argv: [], do: { do: 'create', seat: 'worker', label: 'Worker', cwd: CODEX_TRUST_PATH, repairLine: 'repair', codexFolder: true } },
      { kind: 'run', argv: [], do: { do: 'launch', seat: 'worker', label: 'Worker', command, cli: 'codex', cwd: CODEX_TRUST_PATH } },
      { kind: 'wait', text: 'idle', do: { do: 'idle', seat: 'worker', label: 'Worker', command, cli: 'codex', seconds: 10, repairLine: 'repair' } },
    ];
    const host: LaunchHost = {
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace: () => ({ pane, workspace }),
      paneRun: () => false,
      seatLaunch: (_session, _pane, _command, _expected, beforeSend) => {
        beforeSend(50_001, 50_001);
        sent = true;
        return { sent: true };
      },
      codexTrustFolder: () => ({ path: CODEX_TRUST_PATH, intact: () => true }),
      typeLine: () => false,
      renameAgent: () => true,
      closeWorkspace: () => true,
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      agentList: () => [],
      workspacePanes: () => [pane],
      paneCwd: () => CODEX_TRUST_PATH,
      foreground: () => (sent ? ['codex'] : ['zsh']),
      processInfo: () => ({ shell: 50_001, foreground: sent ? [50_002] : [50_001] }),
      processStartOf: (pid) => pid,
      classify: (): ScreenKind => 'trust',
      paneText: () => (!sent ? 'fixture % ' : CODEX_TRUST_WITH_QUOTA),
      pressEnter: () => { keys += 1; return true; },
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      allow: () => null,
      record: () => {},
      running: () => {},
      drop: () => true,
      say: () => {},
      log: () => {},
    };
    await executePlan(steps, 'fixture', host);
    expect(keys).toBe(0);
  });
});

// Tests for fast Stop (turn-end) presence hook:
// 1. Generated Stop hook settings carry an explicit timeout (STOP_HOOK_TIMEOUT_SECONDS).
// 2. The turn-end path makes zero ps/herdr placement calls (injected throwing fakes) and
//    evaluates nativeHookEnabled strictly once, not twice.
// 3. readPayloadBounded returns after its short deadline on an unclosed stream instead of hanging.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { writeDaemonState } from '../src/daemon/state.ts';
import runPresenceHook, { readPayloadBounded, STDIN_READ_DEADLINE_MS } from '../src/daemon/presence/hook.ts';
import { presencePaths } from '../src/daemon/presence/spool.ts';
import type { Io } from '../src/io.ts';
import { cliHookSettings, STOP_HOOK_TIMEOUT_SECONDS } from '../src/launch/cli-hook.ts';
import { emptySession, updateState } from '../src/state.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('fast Stop (turn-end) presence hook', () => {
  test('cliHookSettings puts explicit timeout on both Stop hook command entries', () => {
    const raw = cliHookSettings(
      '/tmp/state.json',
      undefined,
      undefined,
      null,
      { dir: '/tmp/repo/.agents', session: 'demo', seat: 's-claude', binding: 'prs_0123456789ab' },
      '/usr/local/bin/node /usr/local/lib/team/dist/cli.js',
    );
    const parsed = JSON.parse(raw) as {
      hooks: { Stop: Array<{ hooks: Array<{ type: string; command: string; timeout?: number }> }> };
    };
    expect(parsed.hooks.Stop.length).toBe(2);
    expect(parsed.hooks.Stop[0]?.hooks[0]?.timeout).toBe(STOP_HOOK_TIMEOUT_SECONDS);
    expect(parsed.hooks.Stop[1]?.hooks[0]?.timeout).toBe(STOP_HOOK_TIMEOUT_SECONDS);
    expect(parsed.hooks.Stop[1]?.hooks[0]?.command).toContain('--event turn-end');
  });

  test('turn-end hook makes zero ps/herdr placement calls and checks nativeHookEnabled only once', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'stop-hook-fast-')));
    dirs.push(base);
    const root = join(base, 'repo');
    const stateDir = join(root, '.agents');
    const home = join(base, 'home');
    const session = 'demo';
    const seat = 's-claude';
    const binding = 'prs_0123456789ab';
    const daemonOwner = 'a'.repeat(32);

    mkdirSync(stateDir, { recursive: true });
    mkdirSync(home, { recursive: true, mode: 0o700 });

    // Seed team state with seat binding
    updateState(stateDir, (state) => {
      const sess = (state.sessions[session] ??= emptySession());
      sess.seats[seat] = { stage: 'ready', pane: 'pane-1', workspace: 'w1', presence_binding: binding };
    });

    // Seed daemon state pointing at current live PID so daemonStateAlive passes
    writeDaemonState(home, {
      format: 1,
      pid: process.pid,
      uid: process.getuid!(),
      since: new Date().toISOString(),
      startedBy: 'manual',
      version: 'example',
      heartbeatAt: new Date().toISOString(),
      socket: join(base, 'daemon.sock'),
      features: { broker: 'absent' },
      stuck: [],
      roots: [],
      nativeFeedOwner: daemonOwner,
    });

    // Seed fresh status-feed.json marker so nativeHookEnabled activates
    const pPaths = presencePaths(stateDir, session, seat)!;
    mkdirSync(pPaths.root, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(pPaths.root, 'status-feed.json'),
      `${JSON.stringify({
        v: 1,
        binding,
        epoch: null,
        owner: 'b'.repeat(32),
        daemon: daemonOwner,
        expires: Date.now() + 3000,
      })}\n`,
    );

    // Inject throwing fakes for ps (ancestors) and herdr (agents, paneRootPid)
    let placementCalls = 0;
    const io: Io = {
      cwd: root,
      env: { HOME: home },
      stdinIsTTY: false,
      stdoutIsTTY: false,
      stdout: () => {},
      stderr: () => {},
      callerSources: () => {
        placementCalls += 1;
        return {
          ancestors: () => { throw new Error('ps ancestor walk must not run on turn-end'); },
          agents: () => { throw new Error('herdr agents must not run on turn-end'); },
          paneRootPid: () => { throw new Error('herdr paneRootPid must not run on turn-end'); },
          env: { HOME: home },
          stdinIsTTY: false,
        };
      },
    };

    let homeChecks = 0;
    const argv = ['--dir', stateDir, '--session', session, '--seat', seat, '--binding', binding, '--event', 'turn-end'];
    const exit = runPresenceHook(argv, () => '{"hook_event_name":"Stop"}', io, () => {
      homeChecks += 1;
      return home;
    });

    expect(exit).toBe(0);
    // Zero ps / herdr placement calls!
    expect(placementCalls).toBe(0);
    // nativeHookEnabled evaluated strictly once (not twice via stageNativeHook)!
    expect(homeChecks).toBe(1);
    // Both presence spool and native status-spool received their records
    expect(readdirSync(pPaths.spool).length).toBe(1);
    expect(readdirSync(join(pPaths.root, 'status-spool')).length).toBe(1);
  });

  test('readPayloadBounded returns promptly at deadline on an unclosed stream', async () => {
    expect(STDIN_READ_DEADLINE_MS).toBeLessThanOrEqual(500);
    const stream = new PassThrough();
    const started = Date.now();
    const result = await readPayloadBounded(40, stream);
    const elapsed = Date.now() - started;
    expect(result).toBe('');
    expect(elapsed).toBeLessThan(300);
    stream.end();
  });
});

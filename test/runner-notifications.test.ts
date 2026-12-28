import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { CliAdapter, Launch, RunEvent } from '../src/cli/adapter.ts';
import { claude } from '../src/cli/claude.ts';
import { vibe } from '../src/cli/vibe.ts';
import { isSameProcess } from '../src/process.ts';
import {
  RUNNER_POLL_FALLBACK_ENV, Turns, useRunnerPollFallback,
  type WorkLine,
} from '../src/runner.ts';
import { POLL_FALLBACK_ENV } from '../src/stream.ts';
import type { TurnWatcher, TurnWatchRequest } from '../src/turn-watch.ts';
import { machine, until } from './sandbox.ts';

function makeIsolatedSandbox() {
  const box = machine();
  const teamHome = join(box.home, 'team');
  const talkyHome = join(box.home, 'talky');
  const tmpRoot = realpathSync(tmpdir());
  expect(teamHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(talkyHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(teamHome).not.toBe(talkyHome);
  const env = { ...box.env, TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
  const turnsDir = join(teamHome, 'turns');
  mkdirSync(turnsDir, { recursive: true });
  return {
    box,
    env,
    turnsDir,
    cleanup: () => rmSync(box.home, { recursive: true, force: true }),
  };
}

function makeLaunch(cwd: string, id = crypto.randomUUID(), resume = false): Omit<Launch, 'promptFile'> {
  return {
    recipe: { lab: 'claude', cli: 'claude', model: 'm1', account: 'main' },
    role: { name: 'r', dir: '/nowhere', brief: '', read: [], write: [], run: [], deny: [], extra: {}, ssh: false },
    bypass: false,
    cwd,
    read: [],
    write: [],
    socket: '/s',
    conversation: { id, resume },
  };
}

/** Adapter running inline bun JS passed via `promptFile` so tests control exact byte writes & signal traps. */
function makeScriptAdapter(whole?: true): CliAdapter {
  return {
    command: process.execPath,
    signIn: '',
    interrupts: true,
    ...(whole ? { whole: true } : {}),
    argv: ({ promptFile }) => [promptFile],
    env: () => ({}),
    parse: (line) => (whole ? vibe.parse(line) : claude.parse(line)),
    show: (line) => (whole ? null : claude.show(line)),
    lostConversation: () => false,
  };
}

describe('event-driven runner file append notifications, UTF-8, whole turns, and work stream', () => {
  test('delivers incremental file append notifications and work lines immediately without 100ms polling, preserving split multi-byte UTF-8 and no-newline tail', async () => {
    const sb = makeIsolatedSandbox();
    const turns = new Turns(sb.turnsDir);
    const work: WorkLine[] = [];
    const unsub = turns.listenWork((entry) => work.push(entry));
    const events: RunEvent[] = [];

    try {
      const bigPadding = 'x'.repeat(70_000);
      // Script writes:
      // 1) init line immediately
      // 2) a line with 2/3/4-byte UTF-8 split mid-codepoint across separate writes (with 120ms pause)
      // 3) a >64 KiB line with multi-byte UTF-8 straddling the 65,536-byte chunk boundary
      // 4) final result line WITHOUT a trailing newline right before exit
      const script = `
        const sid = "conv-utf8";
        process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: "m1" }) + "\\n");
        const utf8Line = Buffer.from(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "héllo 🚀 世界" }] } }) + "\\n", "utf8");
        const emojiPos = utf8Line.indexOf(Buffer.from("🚀", "utf8"));
        // Split right inside the 4-byte UTF-8 sequence for 🚀!
        process.stdout.write(utf8Line.subarray(0, emojiPos + 2));
        await Bun.sleep(120);
        process.stdout.write(utf8Line.subarray(emojiPos + 2));
        await Bun.sleep(120);
        const bigLine = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: ${JSON.stringify(bigPadding)} + "🚀end" }] } }) + "\\n";
        process.stdout.write(bigLine);
        await Bun.sleep(80);
        process.stdout.write(JSON.stringify({ type: "result", session_id: sid, is_error: false, subtype: "success", result: "utf8-ok 🚀", usage: { input_tokens: 3, output_tokens: 4 }, permission_denials: [] }));
      `;

      const run = turns.begin(
        { id: 1, team: 'demo', seat: 'lead', mark: 'm1', input: script },
        makeScriptAdapter(),
        makeLaunch(sb.box.root),
        (ev) => events.push(ev),
      );

      // Verify work line 0 arrives live BEFORE the turn ends (proving instant file notifications!).
      await until('live split-UTF8 work line before exit', () => work.length >= 1);
      expect(work[0]).toEqual({ turn: 1, team: 'demo', seat: 'lead', index: 0, line: 'héllo 🚀 世界' });
      expect(events[0]).toEqual({ type: 'started', conversation: 'conv-utf8', model: 'm1' });

      const ended = await run.ended;
      expect(ended).toEqual({ type: 'ended', outcome: 'done', text: 'utf8-ok 🚀', tokens: 7 });
      expect(work).toHaveLength(2);
      expect(work[1]!.index).toBe(1);
      expect(work[1]!.line).toBe(`${bigPadding}🚀end`);
      expect(work[1]!.line).not.toContain('\uFFFD');
    } finally {
      unsub();
      turns.close();
      sb.cleanup();
    }
  }, 15_000);

  test('handles adapter.whole (vibe) turns without file watching on begin and parses entire multi-line JSON on exit', async () => {
    const sb = makeIsolatedSandbox();
    let watchCalls = 0;
    const spyWatcher: TurnWatcher = {
      watch: (req) => {
        watchCalls += 1;
        queueMicrotask(() => req.onReady?.({ fileOk: true, exitOk: true, exited: false }));
        return { close: () => {} };
      },
      close: () => {},
    };
    const turns = new Turns(sb.turnsDir, undefined, { watcher: spyWatcher });
    const events: RunEvent[] = [];

    try {
      const script = `
        process.stdout.write("[\\n");
        await Bun.sleep(60);
        process.stdout.write('  {"sessionId": "v-1", "role": "assistant", "content": "whole answer 🚀"}\\n');
        await Bun.sleep(60);
        process.stdout.write("]\\n");
      `;
      const run = turns.begin(
        { id: 2, team: 'demo', seat: 'lead', mark: 'm2', input: script },
        makeScriptAdapter(true),
        makeLaunch(sb.box.root),
        (ev) => events.push(ev),
      );
      const ended = await run.ended;
      // Direct child `whole` turn needs zero file or exit watchers!
      expect(watchCalls).toBe(0);
      expect(events).toEqual([{ type: 'started', conversation: 'v-1', model: null }]);
      expect(ended).toEqual({ type: 'ended', outcome: 'done', text: 'whole answer 🚀', tokens: 0 });
    } finally {
      turns.close();
      sb.cleanup();
    }
  }, 15_000);
});

describe('adopted process event-driven exit tracking, PID identity, missed notifications, and degraded fallback', () => {
  test('real kernel exit tracking follows an orphaned adopted process to completion and closes watchers cleanly', async () => {
    const sb = makeIsolatedSandbox();
    const prevEnv = { ...process.env };
    Object.assign(process.env, sb.env);
    const turns = new Turns(sb.turnsDir);
    const work: WorkLine[] = [];
    const unsub = turns.listenWork((entry) => work.push(entry));

    try {
      const turn = { id: 10, team: 'demo', seat: 'lead', mark: 'm10', input: 'sleep 400' };
      const helper = `
        import { Turns } from ${JSON.stringify(join(import.meta.dir, '../src/runner.ts'))};
        import { claude } from ${JSON.stringify(join(import.meta.dir, '../src/cli/claude.ts'))};
        const t = new Turns(${JSON.stringify(sb.turnsDir)});
        const run = t.begin(${JSON.stringify(turn)}, claude, ${JSON.stringify(makeLaunch(sb.box.root))}, () => {});
        console.log(JSON.stringify({ pid: run.pid, start: run.start }));
        await run.ended;
      `;
      const daemon = spawn(process.execPath, ['-e', helper], { env: sb.env, stdio: ['ignore', 'pipe', 'inherit'] });
      const info = JSON.parse(await new Promise<string>((resolve) => daemon.stdout.once('data', (d) => resolve(String(d))))) as { pid: number; start: string };
      const daemonGone = new Promise((resolve) => daemon.once('exit', resolve));
      daemon.kill('SIGKILL');
      await daemonGone;

      expect(isSameProcess(info.pid, info.start)).toBe(true);
      const events: RunEvent[] = [];
      const adopted = turns.adopt({ ...turn, pid: info.pid, start: info.start }, claude, (ev) => events.push(ev))!;
      expect(adopted).not.toBeNull();
      const ended = await adopted.ended;
      expect(ended).toMatchObject({ outcome: 'done', text: 'ok: sleep 400' });
      expect(events[0]).toMatchObject({ type: 'started' });
      expect(work.map((w) => w.line)).toEqual(['…']);
    } finally {
      unsub();
      turns.close();
      Object.assign(process.env, prevEnv);
      sb.cleanup();
    }
  }, 15_000);

  test('recovers missed file change notifications on final drain at exit without losing bytes', async () => {
    const sb = makeIsolatedSandbox();
    let captured: TurnWatchRequest | null = null;
    let closedCount = 0;
    // Watcher that intentionally NEVER emits `onChange` (simulating 100% missed file notifications!).
    const blindWatcher: TurnWatcher = {
      watch: (req) => {
        captured = req;
        queueMicrotask(() => req.onReady?.({ fileOk: true, exitOk: true, exited: false }));
        return { close: () => { closedCount += 1; } };
      },
      close: () => {},
    };
    const turns = new Turns(sb.turnsDir, undefined, { watcher: blindWatcher });
    const work: WorkLine[] = [];
    const unsub = turns.listenWork((w) => work.push(w));

    try {
      const script = `
        process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s-miss", model: "m1" }) + "\\n");
        await Bun.sleep(60);
        process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "missed-notify-work" }] } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "result", session_id: "s-miss", is_error: false, subtype: "success", result: "final-drain-ok", usage: { input_tokens: 1, output_tokens: 2 }, permission_denials: [] }) + "\\n");
      `;
      const run = turns.begin(
        { id: 11, team: 'demo', seat: 'lead', mark: 'm11', input: script },
        makeScriptAdapter(),
        makeLaunch(sb.box.root),
        () => {},
      );
      const ended = await run.ended;
      expect(captured).not.toBeNull();
      expect(closedCount).toBe(1);
      expect(work.map((w) => w.line)).toEqual(['missed-notify-work']);
      expect(ended).toEqual({ type: 'ended', outcome: 'done', text: 'final-drain-ok', tokens: 3 });
    } finally {
      unsub();
      turns.close();
      sb.cleanup();
    }
  }, 15_000);

  test('activates explicit degraded fallback when kernel file/exit notifications are unavailable or error mid-turn', async () => {
    const sb = makeIsolatedSandbox();
    const dir = join(sb.turnsDir, 'demo', 'lead');
    mkdirSync(dir, { recursive: true });

    // Case 1: unavailable kernel watch ({ fileOk: false, exitOk: false }) on adopted turn!
    const jsonl1 = join(dir, '20.jsonl');
    writeFileSync(jsonl1, `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'deg-1', model: 'm1' })}\n`);
    let alive1 = true;
    const unavailableWatcher: TurnWatcher = {
      watch: (req) => {
        queueMicrotask(() => req.onReady?.({ fileOk: false, exitOk: false, exited: false }));
        return { close: () => {} };
      },
      close: () => {},
    };
    const t1 = new Turns(sb.turnsDir, undefined, {
      watcher: unavailableWatcher,
      degradedPollMs: 25,
      isSameProcess: () => alive1,
    });
    const work1: WorkLine[] = [];
    t1.listenWork((w) => work1.push(w));
    const adopted1 = t1.adopt({ id: 20, team: 'demo', seat: 'lead', pid: 424242, start: 's1' }, claude, () => {})!;
    await Bun.sleep(60);
    appendFileSync(jsonl1, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'degraded-line' }] } })}\n`);
    await until('degraded file fallback picked up work line while alive', () => work1.length === 1);
    expect(work1[0]!.line).toBe('degraded-line');
    appendFileSync(jsonl1, `${JSON.stringify({ type: 'result', session_id: 'deg-1', is_error: false, subtype: 'success', result: 'degraded-done', usage: { input_tokens: 1, output_tokens: 1 }, permission_denials: [] })}\n`);
    alive1 = false;
    expect(await adopted1.ended).toMatchObject({ outcome: 'done', text: 'degraded-done' });

    // Case 2: watcher emits onError mid-turn -> degrades cleanly and completes!
    const jsonl2 = join(dir, '21.jsonl');
    writeFileSync(jsonl2, '');
    let alive2 = true;
    let triggerError: ((reason: string) => void) | undefined;
    const failingWatcher: TurnWatcher = {
      watch: (req) => {
        triggerError = req.onError;
        queueMicrotask(() => req.onReady?.({ fileOk: true, exitOk: true, exited: false }));
        return { close: () => {} };
      },
      close: () => {},
    };
    const t2 = new Turns(sb.turnsDir, undefined, {
      watcher: failingWatcher,
      degradedPollMs: 25,
      isSameProcess: () => alive2,
    });
    const adopted2 = t2.adopt({ id: 21, team: 'demo', seat: 'lead', pid: 424243, start: 's2' }, claude, () => {})!;
    await Bun.sleep(40);
    triggerError?.('EMFILE');
    appendFileSync(jsonl2, `${JSON.stringify({ type: 'result', session_id: 'deg-2', is_error: false, subtype: 'success', result: 'recovered-after-error', usage: { input_tokens: 2, output_tokens: 2 }, permission_denials: [] })}\n`);
    alive2 = false;
    expect(await adopted2.ended).toMatchObject({ outcome: 'done', text: 'recovered-after-error' });

    t1.close();
    t2.close();
    sb.cleanup();
  }, 15_000);
});

describe('stop stages via individual cancellable deadlines and PID identity protection', () => {
  test('escalates SIGINT -> SIGTERM (-pid) -> SIGKILL (-pid) across individual grace deadlines on a stubborn process', async () => {
    const sb = makeIsolatedSandbox();
    const sentSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const turns = new Turns(sb.turnsDir, undefined, {
      graceMs: 120,
      kill: (target, sig) => {
        sentSignals.push({ target, signal: sig });
        process.kill(target, sig);
      },
    });
    const events: RunEvent[] = [];

    try {
      // Process traps BOTH SIGINT and SIGTERM so both stop deadlines must fire up to SIGKILL!
      const script = `
        process.on("SIGINT", () => {});
        process.on("SIGTERM", () => {});
        process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "stub", model: "m1" }) + "\\n");
        await Bun.sleep(30000);
      `;
      const run = turns.begin(
        { id: 30, team: 'demo', seat: 'lead', mark: 'm30', input: script },
        makeScriptAdapter(),
        makeLaunch(sb.box.root),
        (ev) => events.push(ev),
      );
      await until('stubborn process started', () => events.some((ev) => ev.type === 'started'));
      run.interrupt();
      const ended = await run.ended;
      expect(ended.outcome).toBe('cut');
      expect(sentSignals).toEqual([
        { target: run.pid, signal: 'SIGINT' },
        { target: -run.pid, signal: 'SIGTERM' },
        { target: -run.pid, signal: 'SIGKILL' },
      ]);
    } finally {
      turns.close();
      sb.cleanup();
    }
  }, 15_000);

  test('escalates automatically when process prints final result and hangs, and cancels deadline on clean exit', async () => {
    const sb = makeIsolatedSandbox();
    const sentSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const turns = new Turns(sb.turnsDir, undefined, {
      graceMs: 120,
      kill: (target, sig) => {
        sentSignals.push({ target, signal: sig });
        process.kill(target, sig);
      },
    });

    try {
      // 1) Prints final result, then hangs -> SIGTERM deadline fires and ends it cleanly as `done`.
      const hangingAfterResult = `
        process.stdout.write(JSON.stringify({ type: "result", session_id: "hang", is_error: false, subtype: "success", result: "answered-then-hung", usage: { input_tokens: 1, output_tokens: 1 }, permission_denials: [] }) + "\\n");
        await Bun.sleep(30000);
      `;
      const run1 = turns.begin(
        { id: 31, team: 'demo', seat: 'lead', mark: 'm31', input: hangingAfterResult },
        makeScriptAdapter(),
        makeLaunch(sb.box.root),
        () => {},
      );
      const ended1 = await run1.ended;
      expect(ended1).toEqual({ type: 'ended', outcome: 'done', text: 'answered-then-hung', tokens: 2 });
      expect(sentSignals[0]).toEqual({ target: -run1.pid, signal: 'SIGTERM' });

      // 2) Clean fast exit cancels grace deadline -> zero signals sent even after waiting past graceMs!
      sentSignals.length = 0;
      const cleanExit = `
        process.stdout.write(JSON.stringify({ type: "result", session_id: "fast", is_error: false, subtype: "success", result: "clean-exit", usage: { input_tokens: 1, output_tokens: 1 }, permission_denials: [] }) + "\\n");
      `;
      const run2 = turns.begin(
        { id: 32, team: 'demo', seat: 'lead', mark: 'm32', input: cleanExit },
        makeScriptAdapter(),
        makeLaunch(sb.box.root),
        () => {},
      );
      expect(await run2.ended).toEqual({ type: 'ended', outcome: 'done', text: 'clean-exit', tokens: 2 });
      await Bun.sleep(200);
      expect(sentSignals).toEqual([]);
    } finally {
      turns.close();
      sb.cleanup();
    }
  }, 15_000);

  test('verifies PID identity before every signal and never signals a reused PID', async () => {
    const sb = makeIsolatedSandbox();
    const dir = join(sb.turnsDir, 'demo', 'lead');
    mkdirSync(dir, { recursive: true });
    const jsonl = join(dir, '33.jsonl');
    writeFileSync(jsonl, '');

    let same = true;
    const sentSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const quietWatcher: TurnWatcher = {
      watch: (req) => {
        queueMicrotask(() => req.onReady?.({ fileOk: true, exitOk: true, exited: false }));
        return { close: () => {} };
      },
      close: () => {},
    };
    const turns = new Turns(sb.turnsDir, undefined, {
      graceMs: 80,
      watcher: quietWatcher,
      isSameProcess: () => same,
      kill: (target, sig) => { sentSignals.push({ target, signal: sig }); },
    });

    try {
      const run = turns.adopt({ id: 33, team: 'demo', seat: 'lead', pid: 999111, start: 'orig-start' }, claude, () => {})!;
      await Bun.sleep(20);
      // Simulate PID reuse right before interrupt!
      same = false;
      run.interrupt();
      const ended = await run.ended;
      expect(ended.outcome).toBe('cut');
      expect(sentSignals).toEqual([]);
    } finally {
      turns.close();
      sb.cleanup();
    }
  }, 15_000);
});

describe('explicit opt-in runner polling fallback (TEAM_RUNNER_POLL=1 / TEAM_POLL_FALLBACK=1)', () => {
  test('activates legacy 100ms polling strictly on TEAM_RUNNER_POLL=1 or TEAM_POLL_FALLBACK=1 without invoking kernel watcher', async () => {
    expect(useRunnerPollFallback({})).toBe(false);
    expect(useRunnerPollFallback({ [RUNNER_POLL_FALLBACK_ENV]: '0' })).toBe(false);
    expect(useRunnerPollFallback({ [POLL_FALLBACK_ENV]: '0' })).toBe(false);
    expect(useRunnerPollFallback({ [RUNNER_POLL_FALLBACK_ENV]: '1' })).toBe(true);
    expect(useRunnerPollFallback({ [POLL_FALLBACK_ENV]: '1' })).toBe(true);

    const sb = makeIsolatedSandbox();
    const prevRunnerPoll = process.env[RUNNER_POLL_FALLBACK_ENV];
    const prevPoll = process.env[POLL_FALLBACK_ENV];
    delete process.env[POLL_FALLBACK_ENV];
    process.env[RUNNER_POLL_FALLBACK_ENV] = '1';

    let watchCalls = 0;
    const spyWatcher: TurnWatcher = {
      watch: () => { watchCalls += 1; return { close: () => {} }; },
      close: () => {},
    };
    const turns = new Turns(sb.turnsDir, undefined, { watcher: spyWatcher });
    const work: WorkLine[] = [];
    turns.listenWork((w) => work.push(w));

    try {
      const script = `
        process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "legacy-work" }] } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "result", session_id: "leg", is_error: false, subtype: "success", result: "legacy-ok", usage: { input_tokens: 1, output_tokens: 2 }, permission_denials: [] }) + "\\n");
      `;
      const run = turns.begin(
        { id: 40, team: 'demo', seat: 'lead', mark: 'm40', input: script },
        makeScriptAdapter(),
        makeLaunch(sb.box.root),
        () => {},
      );
      expect(await run.ended).toEqual({ type: 'ended', outcome: 'done', text: 'legacy-ok', tokens: 3 });
      expect(work.map((w) => w.line)).toEqual(['legacy-work']);
      expect(watchCalls).toBe(0);
    } finally {
      if (prevRunnerPoll === undefined) delete process.env[RUNNER_POLL_FALLBACK_ENV];
      else process.env[RUNNER_POLL_FALLBACK_ENV] = prevRunnerPoll;
      if (prevPoll === undefined) delete process.env[POLL_FALLBACK_ENV];
      else process.env[POLL_FALLBACK_ENV] = prevPoll;
      turns.close();
      sb.cleanup();
    }
  }, 15_000);
});

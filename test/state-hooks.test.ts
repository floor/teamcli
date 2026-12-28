// Isolated tests for launch-scoped CLI state hooks, per-CLI authority mapping, daemon `/hook`
// authentication/ordering/dedup, zero-polling proven coverage, safe-idle restart protection,
// daemon adoption, login/dialog protection, fallback probes, and real private tmux exit notices.
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { Api } from '../src/api.ts';
import { readBoundedJson } from '../src/attachments.ts';
import { agy } from '../src/cli/agy.ts';
import { claude } from '../src/cli/claude.ts';
import { codex } from '../src/cli/codex.ts';
import { grok } from '../src/cli/grok.ts';
import { ADAPTERS } from '../src/cli/index.ts';
import { vibe } from '../src/cli/vibe.ts';
import { Config } from '../src/config.ts';
import { DAEMON_TICK_FALLBACK_ENV } from '../src/daemon.ts';
import type { Clock, TimerHandle } from '../src/deadlines.ts';
import { UserError } from '../src/errors.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post, PRESENCE_LEASE_MS } from '../src/post.ts';
import type { ProcessFacts } from '../src/process.ts';
import { Turns } from '../src/runner.ts';
import { Seats, TERMINAL_PENDING_PROBE_MS, TERMINAL_PROBE_MS, type TerminalControl } from '../src/seats.ts';
import {
  buildClaudeTerminalSettings, CLAUDE_HOOK_TIMEOUT_SECONDS, CLAUDE_TERMINAL_HOOK_EVENTS,
  CLI_STATE_AUTHORITY, defaultStateHookScriptPath, HOOK_POST_TIMEOUT_MS,
  isTerminalHookCli, mapClaudeHookInput, MAX_HOOK_BODY_BYTES,
  TERMINAL_PROBE_FALLBACK_ENV, useTerminalProbeFallback, validateStateHookReport,
  type SupportedCli,
} from '../src/state-hooks.ts';
import { Store } from '../src/store.ts';
import { POLL_FALLBACK_ENV } from '../src/stream.ts';
import { Hub, type HubEvent, type Presence } from '../src/talky.ts';
import {
  JOIN_MS, sessionOf, SOCKET, Terminals, type Launched, type Seen,
  type TerminalExitWatchHandle, type TerminalExitWatchRequest,
} from '../src/terminal.ts';
import { machine, proveLabs, until } from './sandbox.ts';

const HOOK_SCRIPT = defaultStateHookScriptPath();
const TMUX = Bun.which('tmux');
const TALKY = Bun.which('talky');
const TMUX_READY = TMUX !== null && TALKY !== null;

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
}

class FakeClock implements Clock {
  #now: number;
  #nextId = 1;
  readonly #timers = new Map<number, FakeTimer>();
  fired = 0;

  constructor(startMs = Date.now()) {
    this.#now = startMs;
  }

  now(): number {
    return this.#now;
  }

  get activeTimers(): number {
    return this.#timers.size;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.#nextId++;
    const delay = Math.max(0, Number.isFinite(ms) ? ms : 0);
    this.#timers.set(id, { id, at: this.#now + delay, fn });
    return id;
  }

  clearTimeout(handle: TimerHandle): void {
    this.#timers.delete(handle as number);
  }

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      let next: FakeTimer | null = null;
      for (const timer of this.#timers.values()) {
        if (timer.at <= target && (next === null || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) {
          next = timer;
        }
      }
      if (next === null) break;
      this.#timers.delete(next.id);
      this.#now = Math.max(this.#now, next.at);
      this.fired += 1;
      next.fn();
      await flushMicrotasks();
    }
    this.#now = target;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const beforeEnv = { ...process.env };
const cleanupPaths: string[] = [];

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in beforeEnv)) delete process.env[key];
  Object.assign(process.env, beforeEnv);
  while (cleanupPaths.length > 0) rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
});

function isolatedSandbox(prefix = 't1sh-') {
  const box = machine();
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const teamHome = join(root, 'team');
  const talkyHome = join(root, 'talky');
  const tmuxHome = join(root, 'tmux');
  mkdirSync(teamHome, { recursive: true, mode: 0o700 });
  mkdirSync(talkyHome, { recursive: true, mode: 0o700 });
  mkdirSync(tmuxHome, { recursive: true, mode: 0o700 });
  const tmpRoot = realpathSync(tmpdir());
  expect(teamHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(talkyHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(teamHome).not.toBe(talkyHome);
  cleanupPaths.push(box.home, root);
  const env: Record<string, string> = {
    ...box.env,
    TEAM_HOME: teamHome,
    TALKYAI_HOME: talkyHome,
    TMUX_TMPDIR: tmuxHome,
  };
  const place: Paths = paths(env);
  return { box, root, teamHome, talkyHome, tmuxHome, env, place };
}

function controllableTerminals(options: {
  initial?: Seen;
  exitWatchMode?: 'ok' | 'fail-ready' | 'none';
  panePid?: number | null;
  paneStart?: string | null;
} = {}) {
  const seen: Seen = { alive: false, state: null, away: null, unread: 0, ...(options.initial ?? {}) };
  const launches: Launched[] = [];
  let stops = 0;
  let seeCalls = 0;
  let exitMode = options.exitWatchMode ?? 'ok';
  let activeWatch: TerminalExitWatchRequest | null = null;
  let watchClosed = false;

  const control: TerminalControl = {
    alive: () => seen.alive,
    launch: (_team, _seat, launch) => {
      launches.push(launch);
      seen.alive = true;
      return options.panePid !== undefined
        ? { panePid: options.panePid, start: options.paneStart ?? 'start-pane' }
        : { panePid: null, start: null };
    },
    stop: () => {
      if (seen.alive) stops += 1;
      seen.alive = false;
    },
    see: async () => {
      seeCalls += 1;
      return { ...seen };
    },
    ...(exitMode === 'none' ? {} : {
      panePid: () => (seen.alive ? (options.panePid ?? null) : null),
      watchExit: (_team: string, _seat: string, request: TerminalExitWatchRequest): TerminalExitWatchHandle => {
        activeWatch = request;
        watchClosed = false;
        queueMicrotask(() => {
          if (watchClosed) return;
          request.onReady?.({ exitOk: exitMode === 'ok', exited: false });
        });
        return {
          close: () => {
            watchClosed = true;
            if (activeWatch === request) activeWatch = null;
          },
        };
      },
    }),
  };

  return {
    control,
    seen,
    launches,
    get stops() { return stops; },
    get seeCalls() { return seeCalls; },
    setExitMode(next: 'ok' | 'fail-ready') { exitMode = next; },
    triggerExit() {
      seen.alive = false;
      seen.state = null;
      activeWatch?.onExit();
    },
    triggerWatchError(reason = 'kqueue error') {
      activeWatch?.onError?.(reason);
    },
  };
}

class MockHub {
  readonly socket: string;
  readonly #joined = new Map<string, Record<string, unknown>>();
  readonly presences: Array<{ seat: string; state: Presence }> = [];
  readonly #waiters: Array<{ push: (ev: HubEvent) => void; end: () => void }> = [];

  constructor(talkyHome: string) {
    this.socket = join(talkyHome, 'hub.sock');
  }

  seats(): string[] { return [...this.#joined.keys()]; }
  async join(seat: string, info: Record<string, unknown>): Promise<void> { this.#joined.set(seat, info); }
  async leave(seat: string): Promise<void> { this.#joined.delete(seat); }
  async unread(): Promise<never[]> { return []; }
  async read(): Promise<void> {}
  async presence(seat: string, state: Presence): Promise<void> { this.presences.push({ seat, state }); }
  async away(): Promise<void> {}

  async *events(signal: AbortSignal): AsyncGenerator<HubEvent> {
    const queue: Array<HubEvent | 'eof'> = [{ type: 'ready' }];
    let notify: (() => void) | null = null;
    const wake = () => { const fn = notify; notify = null; fn?.(); };
    const ctrl = { push: (ev: HubEvent) => { queue.push(ev); wake(); }, end: () => { queue.push('eof'); wake(); } };
    this.#waiters.push(ctrl);
    const onAbort = () => wake();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (!signal.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { notify = resolve; });
          continue;
        }
        const next = queue.shift()!;
        if (next === 'eof') return;
        yield next;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      const idx = this.#waiters.indexOf(ctrl);
      if (idx !== -1) this.#waiters.splice(idx, 1);
    }
  }

  emit(ev: HubEvent): void { this.#waiters.at(-1)?.push(ev); }
  asHub(): Hub { return this as unknown as Hub; }
}

function startHookServer(socketPath: string, api: Api): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    unix: socketPath,
    idleTimeout: 0,
    fetch: async (request: globalThis.Request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/hook') {
        try {
          const body = await readBoundedJson<unknown>(request, MAX_HOOK_BODY_BYTES);
          const result = await api.hook(body);
          return Response.json({ ok: true, result });
        } catch (error) {
          const hint = error instanceof UserError ? error.hint : undefined;
          const status = (error as Error).message.includes('request body exceeds') ? 413 : 400;
          return Response.json(
            { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
            { status },
          );
        }
      }
      return Response.json({ ok: false, error: `unexpected route ${pathname}` }, { status: 404 });
    },
  } as unknown as Bun.Serve.Options<undefined>);
}

async function runHookCli(
  event: string,
  env: Record<string, string | undefined>,
  stdinText?: string,
): Promise<{ code: number; stdout: string; stderr: string; elapsedMs: number }> {
  const started = Date.now();
  const proc = Bun.spawn([process.execPath, HOOK_SCRIPT, event], {
    env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>,
    stdin: stdinText === undefined ? 'ignore' : new Response(stdinText),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr, elapsedMs: Date.now() - started };
}

describe('per-CLI lifecycle authority and generated Claude launch settings', () => {
  test('maps every supported adapter explicitly: turns use turn-process with no user hooks, terminal only supports claude', () => {
    const supported = Object.keys(ADAPTERS).sort();
    expect(Object.keys(CLI_STATE_AUTHORITY).sort()).toEqual(supported);

    for (const cli of supported as SupportedCli[]) {
      const authority = CLI_STATE_AUTHORITY[cli];
      expect(authority.turnsAuthority).toBe('turn-process');
      expect(authority.turnsEnableUserHooks).toBe(false);
      if (cli === 'claude') {
        expect(authority.terminalSupported).toBe(true);
        expect(authority.terminalAuthority).toBe('launch-hooks');
        expect(isTerminalHookCli(cli)).toBe(true);
      } else {
        expect(authority.terminalSupported).toBe(false);
        expect(authority.terminalAuthority).toBe('unsupported');
        expect(isTerminalHookCli(cli)).toBe(false);
      }
    }

    // Verify turns adapters never enable user hooks (claude disables all hooks; codex disables features.hooks).
    const dummyLaunch = {
      recipe: { lab: 'claude', cli: 'claude', model: 'claude-opus-5-5', account: 'a' },
      role: { name: 'builder', dir: '/tmp/nonexistent-role', brief: 'b', read: [], write: [], run: [], deny: [], extra: {}, ssh: false },
      bypass: false,
      confine: 'worktree' as const,
      cwd: '/tmp',
      read: [],
      write: [],
      promptFile: '/tmp/prompt.txt',
      socket: '/tmp/team.sock',
      conversation: { id: 'conv-1', resume: false },
    };
    const claudeArgs = claude.argv(dummyLaunch);
    const claudeSettings = JSON.parse(claudeArgs[claudeArgs.indexOf('--settings') + 1]!) as Record<string, unknown>;
    expect(claudeSettings.disableAllHooks).toBe(true);
    expect(claudeSettings.hooks).toBeUndefined();

    const codexArgs = codex.argv({ ...dummyLaunch, recipe: { lab: 'codex', cli: 'codex', model: 'gpt-6.2', account: 'a' } });
    expect(codexArgs).toContain('features.hooks=false');

    const agyArgs = agy.argv({ ...dummyLaunch, recipe: { lab: 'gemini', cli: 'agy', model: 'gemini-neon-4', account: 'a' } });
    expect(agyArgs.join(' ')).not.toContain('state-hook.ts');

    const grokArgs = grok.argv({ ...dummyLaunch, recipe: { lab: 'grok', cli: 'grok', model: 'grok-4-7', account: 'a' } });
    expect(grokArgs.join(' ')).not.toContain('state-hook.ts');

    const vibeArgs = vibe.argv({ ...dummyLaunch, recipe: { lab: 'mistral', cli: 'vibe', model: 'devstral-3', account: 'a' } });
    expect(vibeArgs.join(' ')).not.toContain('state-hook.ts');
  });

  test('appends bounded owned hooks to generated Claude settings while preserving TalkyAI hooks and owner safeguards', () => {
    const talkyBase: Record<string, unknown> = {
      SessionStart: [{ hooks: [{ type: 'command', command: '"/bin/talky" hook SessionStart --cli auto --listen', asyncRewake: true, timeout: 3600 }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: '"/bin/talky" hook UserPromptSubmit --cli auto' }] }],
      PostToolUse: [{ matcher: '', hooks: [{ type: 'command', command: '"/bin/talky" hook PostToolUse --cli auto' }] }],
      Stop: [{
        hooks: [
          { type: 'command', command: '"/bin/talky" hook Stop --cli auto' },
          { type: 'command', command: '"/bin/talky" hook Stop --cli auto --listen', asyncRewake: true, timeout: 3600 },
        ],
      }],
      Notification: [{ matcher: 'permission_prompt', hooks: [{ type: 'command', command: '"/bin/talky" hook Notification --cli auto' }] }],
      SessionEnd: [{ hooks: [{ type: 'command', command: '"/bin/talky" hook SessionEnd --cli auto' }] }],
    };

    const generated = buildClaudeTerminalSettings(talkyBase, ['git push*', 'rm -rf *'], {
      execPath: '/opt/bun with space/bin/bun',
      scriptPath: '/opt/teamcli/src/state-hook.ts',
    });

    // Preserves permissions.deny and never disables hooks or owner safeguards.
    expect(generated.permissions).toEqual({ deny: ['Bash(git push*)', 'Bash(rm -rf *)'] });
    expect((generated as Record<string, unknown>).disableAllHooks).toBeUndefined();

    // Preserves every TalkyAI entry intact at index 0, and appends bounded timeout=5 TeamCLI hooks.
    for (const event of CLAUDE_TERMINAL_HOOK_EVENTS) {
      const entries = generated.hooks[event] as Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>;
      expect(Array.isArray(entries)).toBe(true);
      const last = entries.at(-1)!;
      expect(last.hooks).toEqual([{
        type: 'command',
        command: `'/opt/bun with space/bin/bun' '/opt/teamcli/src/state-hook.ts' ${event}`,
        timeout: CLAUDE_HOOK_TIMEOUT_SECONDS,
      }]);
    }
    expect((generated.hooks.SessionStart as unknown[])[0]).toEqual((talkyBase.SessionStart as unknown[])[0]);
    expect((generated.hooks.Stop as unknown[])[0]).toEqual((talkyBase.Stop as unknown[])[0]);
    expect((generated.hooks.Notification as unknown[])[0]).toEqual((talkyBase.Notification as unknown[])[0]);

    // Never subscribes to SubagentStart or SubagentStop.
    expect(generated.hooks.SubagentStart).toBeUndefined();
    expect(generated.hooks.SubagentStop).toBeUndefined();

    // Idempotent when merged again.
    const second = buildClaudeTerminalSettings(generated.hooks, ['git push*', 'rm -rf *'], {
      execPath: '/opt/bun with space/bin/bun',
      scriptPath: '/opt/teamcli/src/state-hook.ts',
    });
    expect(second).toEqual(generated);
  });

  test('explicit legacy terminal probe fallback activates strictly on =1 flags', () => {
    expect(useTerminalProbeFallback({})).toBe(false);
    expect(useTerminalProbeFallback({ [TERMINAL_PROBE_FALLBACK_ENV]: '0' })).toBe(false);
    expect(useTerminalProbeFallback({ [TERMINAL_PROBE_FALLBACK_ENV]: 'true' })).toBe(false);
    expect(useTerminalProbeFallback({ [TERMINAL_PROBE_FALLBACK_ENV]: '1' })).toBe(true);
    expect(useTerminalProbeFallback({ [DAEMON_TICK_FALLBACK_ENV]: '1' })).toBe(true);
    expect(useTerminalProbeFallback({ [POLL_FALLBACK_ENV]: '1' })).toBe(true);
  });
});

describe('hook script constraints, silent failure, boundedness, and payload stripping', () => {
  test('never launches a daemon or writes output when socket is absent, dead, or stalled', async () => {
    const sb = isolatedSandbox('t1hook-');
    const missingSocket = join(sb.root, 'missing.sock');

    // 1. Missing socket -> silent exit 0, no daemon/socket created.
    const missing = await runHookCli('UserPromptSubmit', {
      PATH: process.env.PATH,
      TEAM_HOME: sb.teamHome,
      TALKYAI_HOME: sb.talkyHome,
      TEAM_SOCKET: missingSocket,
      TEAM_TURN: 'fake-mark',
    }, JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'SECRET' }));
    expect(missing.code).toBe(0);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toBe('');
    expect(existsSync(missingSocket)).toBe(false);
    expect(existsSync(join(sb.teamHome, 'daemon.pid'))).toBe(false);

    // 2. Stalled Unix socket (never replies) -> bounded timeout, silent exit 0.
    const hungSocket = join(sb.root, 'hung.sock');
    const hung = createServer(() => { /* intentionally never respond */ });
    await new Promise<void>((resolve) => hung.listen(hungSocket, resolve));
    try {
      const stalled = await runHookCli('Stop', {
        PATH: process.env.PATH,
        TEAM_SOCKET: hungSocket,
        TEAM_TURN: 'fake-mark',
      }, '{}');
      expect(stalled.code).toBe(0);
      expect(stalled.stdout).toBe('');
      expect(stalled.stderr).toBe('');
      expect(stalled.elapsedMs).toBeLessThan(HOOK_POST_TIMEOUT_MS + 2_000);
    } finally {
      hung.close();
    }
  });

  test('strips prompts/messages/tool inputs, ignores subagents and Cursor, and maps login/dialog notifications safely', async () => {
    // Pure input mapping checks
    expect(mapClaudeHookInput('UserPromptSubmit', JSON.stringify({ prompt: 'TOP SECRET' }))).toEqual({
      event: 'UserPromptSubmit', state: 'working',
    });
    expect(mapClaudeHookInput('PermissionRequest', JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }))).toEqual({
      event: 'PermissionRequest', state: 'needs_attention', detail: 'permission prompt',
    });
    expect(mapClaudeHookInput('Notification', JSON.stringify({ notification_type: 'auth_required', message: 'secret token' }))).toEqual({
      event: 'Notification', state: 'needs_attention', detail: 'auth required',
    });
    expect(mapClaudeHookInput('Notification', JSON.stringify({ notification_type: 'elicitation_dialog', message: 'secret question' }))).toEqual({
      event: 'Notification', state: 'needs_attention', detail: 'elicitation dialog',
    });
    expect(mapClaudeHookInput('Notification', JSON.stringify({ notification_type: 'idle_prompt' }))).toEqual({
      event: 'Notification', state: 'idle', detail: 'idle prompt',
    });
    expect(mapClaudeHookInput('Notification', JSON.stringify({ notification_type: 'auth_success' }))).toBeNull();
    expect(mapClaudeHookInput('Stop', JSON.stringify({ agent_id: 'subagent-123' }))).toBeNull();
    expect(mapClaudeHookInput('PreToolUse', JSON.stringify({ parent_tool_use_id: 'toolu_abc' }))).toBeNull();
    expect(mapClaudeHookInput('SubagentStop', '{}')).toBeNull();
    expect(mapClaudeHookInput('SessionStart', '{}', { CURSOR_VERSION: '1.0' })).toBeNull();
    expect(mapClaudeHookInput('SessionStart', JSON.stringify({ cursor_version: '1.0' }))).toBeNull();

    // Oversized >300 KiB payload containing subagent marker near front is still ignored safely without buffering unboundedly.
    const hugeSubagent = `{"hook_event_name":"PostToolUse","agent_id":"sub-big","tool_input":"${'x'.repeat(300_000)}"}`;
    expect(mapClaudeHookInput('PostToolUse', hugeSubagent)).toBeNull();

    // Black-box socket verification: ensure ZERO prompt/secret bytes cross the wire.
    const sb = isolatedSandbox('t1wire-');
    const received: string[] = [];
    const sock = join(sb.root, 'capture.sock');
    const capture = Bun.serve({
      unix: sock,
      fetch: async (req) => {
        received.push(await req.text());
        return Response.json({ ok: true });
      },
    });
    try {
      const secretPayload = JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-secret',
        prompt: 'DO NOT SEND THIS SECRET PROMPT',
        message: 'DO NOT SEND THIS MESSAGE',
        tool_input: { command: 'echo SUPER_SECRET_ARG' },
      });
      const res = await runHookCli('UserPromptSubmit', {
        PATH: process.env.PATH,
        TEAM_SOCKET: sock,
        TEAM_TURN: 'mark-123',
      }, secretPayload);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
      expect(received).toHaveLength(1);
      expect(received[0]).not.toContain('SECRET');
      expect(received[0]).not.toContain('sess-secret');
      const parsed = JSON.parse(received[0]!) as Record<string, unknown>;
      expect(parsed).toMatchObject({ version: 1, source: 'claude', mark: 'mark-123', event: 'UserPromptSubmit', state: 'working' });
      expect(validateStateHookReport(parsed).ok).toBe(true);

      // Subagent invocation sends zero requests.
      const subRes = await runHookCli('Stop', {
        PATH: process.env.PATH,
        TEAM_SOCKET: sock,
        TEAM_TURN: 'mark-123',
      }, JSON.stringify({ hook_event_name: 'Stop', agent_id: 'sub-42' }));
      expect(subRes.code).toBe(0);
      expect(received).toHaveLength(1);
    } finally {
      capture.stop(true);
    }
  });
});

describe('daemon /hook authentication, state transitions, ordering, dedup, and rejection guards', () => {
  test('authenticates launch mark and process lineage, rejects stale/wrong/remote/client/subagent/turns/oversized reports, and orders/dedups', async () => {
    const sb = isolatedSandbox('t1auth-');
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');
    const store = new Store(sb.place.db, { clock });
    proveLabs(store, config);
    const turns = new Turns(sb.place.turns);
    const term = controllableTerminals({ panePid: 5000, paneStart: 'pane-start-1' });
    const seats = new Seats({ config, store, turns, paths: sb.place, terminals: term.control, clock });
    const hub = new MockHub(sb.talkyHome);
    const post = new Post({ config, store, seats, hub: hub.asHub(), clock });

    let parentsImpl = (pid: number): ProcessFacts[] | null => [
      { pid, ppid: 5000, start: 'hook-start', terminal: false, names: ['bun'] },
      { pid: 5000, ppid: 1, start: 'pane-start-1', terminal: true, names: ['claude'] },
    ];
    const api = new Api({
      config, store, seats, turns, post, paths: sb.place, stop: () => {},
      parents: (pid) => parentsImpl(pid),
    });
    const server = startHookServer(sb.place.socket, api);

    const postHook = async (body: unknown) => {
      const res = await fetch('http://team/hook', {
        method: 'POST', unix: sb.place.socket,
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      } as RequestInit);
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };

    try {
      await seats.open();
      await post.open();
      await seats.add(config.team('demo'), { name: 'worker', role: 'builder', lab: 'claude' });
      seats.up(config.team('demo'));
      await flushMicrotasks();

      const mark = term.launches[0]!.mark;
      term.seen.state = 'idle';

      // 1. Valid lifecycle sequence: SessionStart (idle) -> UserPromptSubmit (working) -> PreToolUse/PostToolUse (deduped working) -> PermissionRequest (blocked) -> PostToolUseFailure (working) -> Stop (done -> idle).
      const r1 = await postHook({ version: 1, source: 'claude', mark, pid: 5001, seq: 100, event: 'SessionStart', state: 'idle', detail: 'startup' });
      expect(r1.status).toBe(200);
      expect(r1.json).toEqual({ ok: true, result: { accepted: true, deduplicated: false, state: 'idle' } });
      expect(store.seat('demo', 'lead')?.state).toBe('idle');

      const r2 = await postHook({ version: 1, source: 'claude', mark, pid: 5002, seq: 200, event: 'UserPromptSubmit', state: 'working' });
      expect(r2.status).toBe(200);
      expect(store.seat('demo', 'lead')?.state).toBe('working');

      const stateEventsBeforeTools = store.events({ type: 'seat.state' }).filter((e) => e.seat === 'lead').length;
      const r3 = await postHook({ version: 1, source: 'claude', mark, pid: 5003, seq: 210, event: 'PreToolUse', state: 'working' });
      const r4 = await postHook({ version: 1, source: 'claude', mark, pid: 5004, seq: 220, event: 'PostToolUse', state: 'working' });
      expect(r3.status).toBe(200);
      expect(r4.status).toBe(200);
      // Repeated working tool hooks advance seq without spamming duplicate seat.state transitions.
      expect(store.events({ type: 'seat.state' }).filter((e) => e.seat === 'lead').length).toBe(stateEventsBeforeTools);

      const r5 = await postHook({ version: 1, source: 'claude', mark, pid: 5005, seq: 300, event: 'PermissionRequest', state: 'needs_attention', detail: 'permission prompt' });
      expect(r5.status).toBe(200);
      expect(store.seat('demo', 'lead')?.state).toBe('blocked');
      expect(store.seat('demo', 'lead')?.reason).toContain('a dialog is open: permission prompt');
      expect(store.episode('demo', 'lead')?.state).toBe('blocked');

      const r6 = await postHook({ version: 1, source: 'claude', mark, pid: 5006, seq: 350, event: 'PostToolUseFailure', state: 'working' });
      expect(r6.status).toBe(200);
      expect(store.seat('demo', 'lead')?.state).toBe('working');
      expect(store.episode('demo', 'lead')).toBeNull();

      const r7 = await postHook({ version: 1, source: 'claude', mark, pid: 5007, seq: 400, event: 'Stop', state: 'done' });
      expect(r7.status).toBe(200);
      expect(store.seat('demo', 'lead')?.state).toBe('idle');

      // 2. Out-of-order delayed report (seq < 400) rejected cleanly without overwriting idle back to working.
      const delayed = await postHook({ version: 1, source: 'claude', mark, pid: 5008, seq: 250, event: 'UserPromptSubmit', state: 'working' });
      expect(delayed.status).toBe(200);
      expect(delayed.json).toEqual({ ok: true, result: { accepted: false, reason: 'stale_sequence', state: 'idle' } });
      expect(store.seat('demo', 'lead')?.state).toBe('idle');

      // 3. Exact duplicate report deduplicated cleanly.
      const dup = await postHook({ version: 1, source: 'claude', mark, pid: 5007, seq: 400, event: 'Stop', state: 'done' });
      expect(dup.status).toBe(200);
      expect(dup.json).toEqual({ ok: true, result: { accepted: true, deduplicated: true, state: 'idle' } });

      // 4. Rejections: wrong mark, prompt payload, subagent, remote, client, unsupported source, oversized, wrong lineage, turns-seat mark.
      expect((await postHook({ version: 1, source: 'claude', mark: 'wrong-mark', pid: 5001, seq: 500, event: 'Stop', state: 'done' })).status).toBe(400);
      expect((await postHook({ version: 1, source: 'claude', mark, pid: 5001, seq: 501, event: 'UserPromptSubmit', state: 'working', prompt: 'secret' })).status).toBe(400);
      expect((await postHook({ version: 1, source: 'claude', mark, pid: 5001, seq: 502, event: 'Stop', state: 'done', subagent: true })).status).toBe(400);
      expect((await postHook({ version: 1, source: 'claude', mark, pid: 5001, seq: 503, event: 'SubagentStop', state: 'done' })).status).toBe(400);
      expect((await postHook({ version: 1, source: 'claude', mark, pid: 5001, seq: 504, event: 'Stop', state: 'done', from: 'lead@demo' })).status).toBe(400);
      expect((await postHook({ version: 1, source: 'claude', mark, pid: 5001, seq: 505, event: 'Stop', state: 'done', client: 'tok' })).status).toBe(400);
      expect((await postHook({ version: 1, source: 'codex', mark, pid: 5001, seq: 506, event: 'Stop', state: 'done' })).status).toBe(400);
      expect((await postHook(`{"pad":"${'a'.repeat(MAX_HOOK_BODY_BYTES + 128)}"}`)).status).toBe(413);

      // Remote SSH ancestor rejected even with valid active mark.
      parentsImpl = (pid) => [
        { pid, ppid: 5000, start: 'h', terminal: false, names: ['bun'] },
        { pid: 5000, ppid: 2, start: 'pane-start-1', terminal: false, names: ['claude'] },
        { pid: 2, ppid: 1, start: 's', terminal: false, names: ['sshd: user@notty'] },
      ];
      expect((await postHook({ version: 1, source: 'claude', mark, pid: 5009, seq: 510, event: 'UserPromptSubmit', state: 'working' })).status).toBe(400);

      // Process outside the authenticated tmux pane tree rejected even with valid active mark.
      parentsImpl = (pid) => [
        { pid, ppid: 9999, start: 'other', terminal: true, names: ['bun'] },
        { pid: 9999, ppid: 1, start: 'other-sh', terminal: true, names: ['zsh'] },
      ];
      const outside = await postHook({ version: 1, source: 'claude', mark, pid: 5010, seq: 511, event: 'UserPromptSubmit', state: 'working' });
      expect(outside.status).toBe(400);
      expect(String(outside.json.error)).toContain('outside the authenticated terminal launch process tree');

      // Non-terminal (`turns`) seat mark rejected on `/hook`.
      const turnSeatTurn = store.beginTurn({
        team: 'demo', seat: 'worker', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'turns-seat-mark', messages: [],
      });
      parentsImpl = (pid) => [{ pid, ppid: 1, start: 'w', terminal: false, names: ['bun'] }];
      const turnSeatRes = await postHook({ version: 1, source: 'claude', mark: 'turns-seat-mark', pid: 6001, seq: 1, event: 'UserPromptSubmit', state: 'working' });
      expect(turnSeatRes.status).toBe(400);
      expect(String(turnSeatRes.json.error)).toContain('only to local terminal seats');
      store.endTurn(turnSeatTurn.id, { outcome: 'done', text: '', tokens: 0, answered: true });

      // Hook is NOT a normal RPC command on `/`.
      const rpcReply = await api.answer({ command: 'hook', args: {}, cwd: sb.box.root, pid: 5001, mark });
      expect(rpcReply.ok).toBe(false);

      // 5. After `down`, old mark is stale and rejected.
      await seats.down(config.team('demo'), 'lead', true);
      parentsImpl = (pid) => [
        { pid, ppid: 5000, start: 'h', terminal: false, names: ['bun'] },
        { pid: 5000, ppid: 1, start: 'pane-start-1', terminal: true, names: ['claude'] },
      ];
      const afterDown = await postHook({ version: 1, source: 'claude', mark, pid: 5011, seq: 600, event: 'UserPromptSubmit', state: 'working' });
      expect(afterDown.status).toBe(400);
      expect(String(afterDown.json.error)).toContain('belongs to no running turn');
    } finally {
      server.stop(true);
      post.close();
      seats.close();
      turns.close();
      store.close();
    }
  });
});

describe('zero polling on proven hooks, safe-idle restart without stale hub clobber, daemon adoption, login/dialog protection, and fallbacks', () => {
  test('eliminates 60s and 5s probes once hooks + tmux exit watch are proven, blocks early restart from stale hub status, and survives daemon adoption', async () => {
    const sb = isolatedSandbox('t1zero-');
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    writeFileSync(join(sb.place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic }',
      'haiku:  { cli: claude, model: claude-haiku-5-5, account: anthropic }',
    ].join('\n') + '\n');
    config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');

    const store1 = new Store(sb.place.db, { clock });
    proveLabs(store1, config);
    const turns1 = new Turns(sb.place.turns);
    const term = controllableTerminals({ exitWatchMode: 'ok' });
    const seats1 = new Seats({ config, store: store1, turns: turns1, paths: sb.place, terminals: term.control, clock, legacyTerminalProbe: false });
    const hub1 = new MockHub(sb.talkyHome);
    const post1 = new Post({ config, store: store1, seats: seats1, hub: hub1.asHub(), clock });
    const api1 = new Api({ config, store: store1, seats: seats1, turns: turns1, post: post1, paths: sb.place, stop: () => {}, parents: () => [{ pid: 100, ppid: 1, start: 's', terminal: false, names: ['bun'] }] });

    let convId = '';
    let mark1 = '';
    try {
      await seats1.open();
      await post1.open();
      seats1.up(config.team('demo'));
      await flushMicrotasks();

      mark1 = term.launches[0]!.mark;
      convId = term.launches[0]!.conversation.id;
      term.seen.state = 'idle';

      // First authenticated hook proves launch hooks; exit watch is proven -> ZERO term-* timers!
      await api1.hook({ version: 1, source: 'claude', mark: mark1, pid: 100, seq: 100, event: 'SessionStart', state: 'idle' });
      expect(store1.seat('demo', 'lead')?.state).toBe('idle');
      expect(seats1.pendingDeadlines.filter((k) => k.startsWith('term-'))).toEqual([]);

      // Advance 30 full minutes while idle -> ZERO 60s probes and ZERO timer wakeups!
      const seeBeforeIdle = term.seeCalls;
      const firedBeforeIdle = clock.fired;
      await clock.advance(30 * 60_000);
      expect(term.seeCalls).toBe(seeBeforeIdle);
      expect(clock.fired).toBe(firedBeforeIdle);

      // Hook reports `working`, while TalkyAI hub STILL holds STALE `idle`!
      await api1.hook({ version: 1, source: 'claude', mark: mark1, pid: 100, seq: 200, event: 'UserPromptSubmit', state: 'working' });
      expect(store1.seat('demo', 'lead')?.state).toBe('working');
      term.seen.state = 'idle'; // stale hub status!

      // setModel MUST defer (`pending: true`) and MUST NOT restart early from stale hub `idle`, AND MUST NOT arm 5s probe!
      const deferred = await seats1.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'medium');
      expect(deferred).toMatchObject({ apply: 'restart-resume', restarts: true, pending: true });
      expect(term.launches).toHaveLength(1);
      expect(store1.seat('demo', 'lead')?.state).toBe('working');
      expect(store1.seat('demo', 'lead')?.pending).toBe('restart');
      expect(seats1.pendingDeadlines.filter((k) => k.startsWith('term-'))).toEqual([]); // NO 5s probe armed!

      // Hub reconnect (`ready`) with stale hub `idle` MUST NOT downgrade `working` or trigger early restart!
      hub1.emit({ type: 'ready' });
      await flushMicrotasks();
      expect(store1.seat('demo', 'lead')?.state).toBe('working');
      expect(store1.seat('demo', 'lead')?.pending).toBe('restart');
      expect(term.launches).toHaveLength(1);

      // Advance 10 minutes while working with pending restart -> STILL ZERO 5s or 60s probes!
      const seeBeforePending = term.seeCalls;
      const firedBeforePending = clock.fired;
      await clock.advance(10 * 60_000);
      expect(term.seeCalls).toBe(seeBeforePending);
      expect(clock.fired).toBe(firedBeforePending);
      expect(term.launches).toHaveLength(1);
    } finally {
      post1.close();
      seats1.close();
      turns1.close();
      store1.close();
    }

    // Daemon restart & adoption while terminal is `working` with persisted `pending='restart'` and stale hub `idle`!
    const store2 = new Store(sb.place.db, { clock });
    const turns2 = new Turns(sb.place.turns);
    const seats2 = new Seats({ config: new Config(sb.place), store: store2, turns: turns2, paths: sb.place, terminals: term.control, clock, legacyTerminalProbe: false });
    const hub2 = new MockHub(sb.talkyHome);
    const post2 = new Post({ config: new Config(sb.place), store: store2, seats: seats2, hub: hub2.asHub(), clock });
    const api2 = new Api({ config: new Config(sb.place), store: store2, seats: seats2, turns: turns2, post: post2, paths: sb.place, stop: () => {}, parents: () => [{ pid: 101, ppid: 1, start: 's2', terminal: false, names: ['bun'] }] });

    try {
      await seats2.open();
      await post2.open();
      await flushMicrotasks();

      // Adopted daemon keeps `working` and `pending='restart'`, never restarts early from stale hub `idle`, and arms zero terminal probes!
      expect(term.launches).toHaveLength(1);
      expect(store2.seat('demo', 'lead')?.state).toBe('working');
      expect(store2.seat('demo', 'lead')?.pending).toBe('restart');
      expect(seats2.pendingDeadlines.filter((k) => k.startsWith('term-'))).toEqual([]);

      // Delayed pre-restart hook (`seq: 150 < 200`) is STILL rejected after adoption!
      const staleAfterAdopt = await api2.hook({ version: 1, source: 'claude', mark: mark1, pid: 101, seq: 150, event: 'Stop', state: 'done' });
      expect(staleAfterAdopt).toMatchObject({ accepted: false, reason: 'stale_sequence' });
      expect(term.launches).toHaveLength(1);

      // Now authentic `Stop` (`done`, seq 300) arrives -> immediately applies safe-idle restart-resume keeping conversation!
      const done = await api2.hook({ version: 1, source: 'claude', mark: mark1, pid: 101, seq: 300, event: 'Stop', state: 'done' });
      expect(done).toMatchObject({ accepted: true, restarted: true });
      expect(term.launches).toHaveLength(2);
      expect(term.launches[1]).toMatchObject({
        model: 'claude-sonnet-5-5',
        effort: 'medium',
        conversation: { id: convId, resume: true },
      });
      expect(store2.seat('demo', 'lead')?.pending).toBeNull();

      // Old mark from launch 1 is now stale and rejected!
      await expect(api2.hook({ version: 1, source: 'claude', mark: mark1, pid: 101, seq: 400, event: 'Stop', state: 'done' }))
        .rejects.toThrow('belongs to no running turn');

      // New launch proves hooks + exit watch, then kernel exit notification immediately marks seat failed with ZERO polling!
      const mark2 = term.launches[1]!.mark;
      term.seen.state = 'idle';
      await api2.hook({ version: 1, source: 'claude', mark: mark2, pid: 101, seq: 10, event: 'SessionStart', state: 'idle' });
      expect(seats2.pendingDeadlines.filter((k) => k.startsWith('term-'))).toEqual([]);

      term.triggerExit();
      await flushMicrotasks();
      expect(store2.seat('demo', 'lead')?.state).toBe('failed');
      expect(store2.seat('demo', 'lead')?.reason).toContain('its terminal closed');
      expect(seats2.pendingDeadlines.filter((k) => k.startsWith('term-'))).toEqual([]);
    } finally {
      post2.close();
      seats2.close();
      turns2.close();
      store2.close();
    }
  });

  test('protects login screens and open dialogs from premature idle or restart, and keeps probes on unverified/degraded/legacy sources', async () => {
    const sb = isolatedSandbox('t1guard-');
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    writeFileSync(join(sb.place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic }',
      'codex:  { cli: codex,  model: gpt-6.2, account: openai }',
    ].join('\n') + '\n');
    config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');

    const store = new Store(sb.place.db, { clock });
    proveLabs(store, config);
    const turns = new Turns(sb.place.turns);
    const term = controllableTerminals({ exitWatchMode: 'ok' });
    const seats = new Seats({ config, store, turns, paths: sb.place, terminals: term.control, clock, legacyTerminalProbe: false });
    const hub = new MockHub(sb.talkyHome);
    const post = new Post({ config, store, seats, hub: hub.asHub(), clock });
    const api = new Api({ config, store, seats, turns, post, paths: sb.place, stop: () => {}, parents: () => [{ pid: 200, ppid: 1, start: 's', terminal: false, names: ['bun'] }] });

    try {
      await seats.open();
      await post.open();

      // 1. Login / unjoined screen: SessionStart fires BEFORE TalkyAI joins (broken join or login wall).
      // Seat MUST stay `starting`, setModel MUST defer, and JOIN_MS (60s) MUST still fail it!
      seats.up(config.team('demo'));
      await flushMicrotasks();
      const mark1 = term.launches[0]!.mark;
      term.seen.state = null; // never joins TalkyAI (login prompt / broken join)
      await api.hook({ version: 1, source: 'claude', mark: mark1, pid: 200, seq: 10, event: 'SessionStart', state: 'idle' });
      expect(store.seat('demo', 'lead')?.state).toBe('starting');
      expect(seats.pendingDeadlines).toContain('term-join:lead@demo');

      const duringLogin = await seats.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5');
      expect(duringLogin).toMatchObject({ restarts: true, pending: true });
      expect(term.launches).toHaveLength(1);

      await clock.advance(JOIN_MS);
      expect(store.seat('demo', 'lead')?.state).toBe('failed');
      expect(store.seat('demo', 'lead')?.reason).toContain('has not joined TalkyAI a minute after launch');

      // 2. Dialog / auth-required protection: `needs_attention` blocks pending restart even if hub says stale `idle`.
      await seats.restart(config.team('demo'), 'lead', { fresh: false, now: true });
      await flushMicrotasks();
      const mark2 = term.launches[1]!.mark;
      term.seen.state = 'idle';
      await api.hook({ version: 1, source: 'claude', mark: mark2, pid: 200, seq: 10, event: 'SessionStart', state: 'idle' });
      expect(store.seat('demo', 'lead')?.state).toBe('idle');

      await api.hook({ version: 1, source: 'claude', mark: mark2, pid: 200, seq: 20, event: 'Notification', state: 'needs_attention', detail: 'auth required' });
      expect(store.seat('demo', 'lead')?.state).toBe('blocked');
      expect(store.seat('demo', 'lead')?.reason).toContain('a dialog is open: auth required');
      expect(store.episode('demo', 'lead')?.state).toBe('blocked');

      const duringDialog = await seats.setModel(config.team('demo'), 'lead', 'claude-opus-5-5');
      expect(duringDialog).toMatchObject({ restarts: true, pending: true });
      expect(term.launches).toHaveLength(2); // did NOT restart over open dialog!
      expect(seats.pendingDeadlines.filter((k) => k.startsWith('term-'))).toEqual([]); // still zero probes while proven!

      // 3. Degraded tmux exit watch error -> automatically re-arms targeted probe fallback!
      term.triggerWatchError('simulated watcher error');
      await flushMicrotasks();
      expect(seats.pendingDeadlines).toContain('term-probe:lead@demo');
      const seeBeforeFallback = term.seeCalls;
      await clock.advance(TERMINAL_PENDING_PROBE_MS);
      expect(term.seeCalls).toBeGreaterThan(seeBeforeFallback);
      // Even during degraded fallback probe, stale hub `idle` MUST NOT restart while hook says `needs_attention`!
      expect(term.launches).toHaveLength(2);
      expect(store.seat('demo', 'lead')?.state).toBe('blocked');

      // 4. Unsupported terminal CLI (`codex`) is refused cleanly (no new terminal labs).
      await seats.down(config.team('demo'), 'lead', true);
      config.setSeat(config.team('demo'), 'lead', 'lab', 'codex');
      seats.up(config.team('demo'), 'lead');
      expect(store.seat('demo', 'lead')?.state).toBe('failed');
      expect(store.seat('demo', 'lead')?.reason).toContain('Claude Code only');
    } finally {
      post.close();
      seats.close();
      turns.close();
      // A failure queues help for the next microtask. Shutdown must cancel its store read.
      const reads = spyOn(store, 'seat');
      try {
        await flushMicrotasks();
        expect(reads).not.toHaveBeenCalled();
      } finally {
        reads.mockRestore();
        store.close();
      }
    }

    // 5. Explicit legacy probe fallback (`legacyTerminalProbe: true`) keeps probes armed even when hooks + exit watch are proven,
    //    and legacy hub working presence lease (60s against 120s expiry) stays intact for `turns` seats!
    const sb2 = isolatedSandbox('t1leg-');
    Object.assign(process.env, sb2.env);
    const clock2 = new FakeClock(Date.now());
    const config2 = new Config(sb2.place);
    config2.createTeam({ team: 'demo', entity: 'cedar', root: sb2.box.root, lab: 'claude' });
    config2.setSeat(config2.team('demo'), 'lead', 'runner', 'terminal');
    const store2 = new Store(sb2.place.db, { clock: clock2 });
    proveLabs(store2, config2);
    const turns2 = new Turns(sb2.place.turns);
    const term2 = controllableTerminals({ exitWatchMode: 'ok' });
    const seats2 = new Seats({ config: config2, store: store2, turns: turns2, paths: sb2.place, terminals: term2.control, clock: clock2, legacyTerminalProbe: true });
    const hub2 = new MockHub(sb2.talkyHome);
    const post2 = new Post({ config: config2, store: store2, seats: seats2, hub: hub2.asHub(), clock: clock2 });
    const api2 = new Api({ config: config2, store: store2, seats: seats2, turns: turns2, post: post2, paths: sb2.place, stop: () => {}, parents: () => [{ pid: 201, ppid: 1, start: 's', terminal: false, names: ['bun'] }] });

    try {
      await seats2.open();
      await post2.open();
      await seats2.add(config2.team('demo'), { name: 'worker', role: 'builder', lab: 'claude' });
      await post2.sync();

      seats2.up(config2.team('demo'), 'lead');
      await flushMicrotasks();
      term2.seen.state = 'idle';
      await api2.hook({ version: 1, source: 'claude', mark: term2.launches[0]!.mark, pid: 201, seq: 1, event: 'SessionStart', state: 'idle' });
      expect(seats2.pendingDeadlines).toContain('term-probe:lead@demo');
      const seeBefore = term2.seeCalls;
      await clock2.advance(TERMINAL_PROBE_MS);
      expect(term2.seeCalls).toBe(seeBefore + 1);

      // Retain legacy hub working presence renewal at 60s (120s expiry protection) for turns seat.
      store2.setState('demo', 'worker', 'working');
      await flushMicrotasks();
      expect(post2.pendingDeadlines).toEqual(['lease:worker@demo']);
      const presencesBefore = hub2.presences.length;
      await clock2.advance(PRESENCE_LEASE_MS);
      expect(hub2.presences.length).toBe(presencesBefore + 1);
      expect(hub2.presences.at(-1)).toEqual({ seat: 'worker@demo', state: 'working' });
    } finally {
      post2.close();
      seats2.close();
      turns2.close();
      store2.close();
    }
  });
});

describe.skipIf(!TMUX_READY)('real private tmux hooks, attach/detach, lineage guard, /clear, and immediate kernel exit notification', () => {
  setDefaultTimeout(25_000);

  test('runs generated Claude hooks inside private tmux over TEAM_SOCKET, rejects outside-lineage spoof, survives attach/detach and /clear, and detects exit without polling', async () => {
    const sb = isolatedSandbox('t1tmux-');
    Object.assign(process.env, sb.env);

    // Pre-populate an owner ~/.claude/settings.json inside isolated HOME and verify TeamCLI NEVER touches it.
    const ownerClaudeDir = join(sb.box.home, '.claude');
    mkdirSync(ownerClaudeDir, { recursive: true });
    const ownerSettingsPath = join(ownerClaudeDir, 'settings.json');
    const ownerSettingsContent = JSON.stringify({ permissions: { allow: ['Read'] }, ownerSentinel: true }, null, 2) + '\n';
    writeFileSync(ownerSettingsPath, ownerSettingsContent);

    // Fake interactive Claude inside tmux that executes TeamCLI's generated `--settings` hook commands directly.
    const fakeClaudeScript = join(sb.root, 'fake-hook-claude.ts');
    writeFileSync(fakeClaudeScript, `
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Hub } from ${JSON.stringify(join(import.meta.dir, '../src/talky.ts'))};

const cwd = process.cwd();
const argv = process.argv.slice(2);
const settingsPath = argv[argv.indexOf('--settings') + 1]!;
const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
const seat = process.env.TALKY_SEAT ?? '';
writeFileSync(cwd + '/.hook-terminal.json', JSON.stringify({ pid: process.pid, mark: process.env.TEAM_TURN, settingsPath, seat }));

function fireTeamHook(event: string, stdinObj: Record<string, unknown> = {}) {
  const entries = settings.hooks[event] ?? [];
  const last = entries[entries.length - 1];
  const cmd = last?.hooks?.[0]?.command;
  if (!cmd) throw new Error('missing TeamCLI hook for ' + event);
  const res = spawnSync('/bin/sh', ['-c', cmd], {
    input: JSON.stringify({ hook_event_name: event, ...stdinObj }),
    encoding: 'utf8',
    env: process.env,
    timeout: 5000,
  });
  if (res.status !== 0 || res.stdout !== '' || res.stderr !== '') {
    writeFileSync(cwd + '/.hook-error.json', JSON.stringify({ event, status: res.status, stdout: res.stdout, stderr: res.stderr }));
  }
}

const hub = new Hub(process.env.TALKYAI_HOME!);
await hub.join(seat, { pid: process.pid, cwd, machine: 'test' });
await hub.presence(seat, 'idle');
fireTeamHook('SessionStart', { source: 'startup' });

for (;;) {
  await Bun.sleep(40);
  if (existsSync(cwd + '/cmd.json')) {
    const raw = readFileSync(cwd + '/cmd.json', 'utf8');
    unlinkSync(cwd + '/cmd.json');
    const cmd = JSON.parse(raw) as { op: string; event?: string; payload?: Record<string, unknown> };
    if (cmd.op === 'hook' && cmd.event) {
      fireTeamHook(cmd.event, cmd.payload ?? {});
      writeFileSync(cwd + '/cmd-done', cmd.event);
    } else if (cmd.op === 'quit') {
      fireTeamHook('SessionEnd', { reason: 'exit' });
      process.exit(0);
    }
  }
}
`);
    const bin = join(sb.root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeScript}" "$@"\n`, { mode: 0o755 });

    const env: Record<string, string> = {
      ...sb.env,
      PATH: `${bin}:${dirname(TALKY!)}:${dirname(process.execPath)}:/usr/bin:/bin`,
    };
    const hubProc: ChildProcess = spawn(TALKY!, ['hub'], { env, stdio: 'ignore' });
    const hub = new Hub(sb.talkyHome);
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');
    const store = new Store(sb.place.db);
    proveLabs(store, config);
    const turns = new Turns(sb.place.turns);
    const terminals = new Terminals({ tmux: TMUX!, talky: TALKY!, hub, paths: sb.place, env });
    const seats = new Seats({ config, store, turns, paths: sb.place, terminals, legacyTerminalProbe: false });
    const post = new Post({ config, store, seats, hub });
    const api = new Api({ config, store, seats, turns, post, terminals, paths: sb.place, stop: () => {} });
    let server: ReturnType<typeof Bun.serve> | null = null;

    try {
      for (const end = Date.now() + 10_000; !await hub.running(); await Bun.sleep(50)) {
        if (Date.now() > end) throw new Error('isolated talky hub did not start');
      }
      mkdirSync(sb.place.home, { recursive: true, mode: 0o700 });
      server = startHookServer(sb.place.socket, api);
      await seats.open();
      await post.open();

      seats.up(config.team('demo'));
      const info = await until('fake terminal launched', () =>
        existsSync(join(sb.box.root, '.hook-terminal.json'))
          ? JSON.parse(readFileSync(join(sb.box.root, '.hook-terminal.json'), 'utf8')) as { pid: number; mark: string; settingsPath: string }
          : null);

      // Owner ~/.claude/settings.json is completely untouched!
      expect(readFileSync(ownerSettingsPath, 'utf8')).toBe(ownerSettingsContent);

      // SessionStart hook drove starting -> idle over real TEAM_SOCKET with zero polling probes!
      await until('idle via live SessionStart hook', () => store.seat('demo', 'lead')?.state === 'idle');
      await until('probes cleared once proven', () => !seats.pendingDeadlines.some((k) => k.startsWith('term-probe:')));
      expect(existsSync(join(sb.box.root, '.hook-error.json'))).toBe(false);

      const triggerFakeHook = async (event: string, payload: Record<string, unknown> = {}) => {
        if (existsSync(join(sb.box.root, 'cmd-done'))) rmSync(join(sb.box.root, 'cmd-done'));
        writeFileSync(join(sb.box.root, 'cmd.json'), JSON.stringify({ op: 'hook', event, payload }));
        await until(`hook ${event} ran`, () => existsSync(join(sb.box.root, 'cmd-done')));
      };

      // Live working -> needs_attention (permission prompt) -> working -> done (idle) transitions with ZERO ticks!
      await triggerFakeHook('UserPromptSubmit', { prompt: 'PRIVATE USER PROMPT' });
      await until('working via hook', () => store.seat('demo', 'lead')?.state === 'working');

      // Subagent Stop inside tmux is silently ignored -> seat stays `working`!
      await triggerFakeHook('Stop', { agent_id: 'sub-worker-1' });
      await Bun.sleep(100);
      expect(store.seat('demo', 'lead')?.state).toBe('working');

      // Outside-process spoof carrying the active TEAM_TURN mark is REJECTED by panePid lineage check!
      const spoofRes = await fetch('http://team/hook', {
        method: 'POST', unix: sb.place.socket,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1, source: 'claude', mark: info.mark, pid: process.pid, seq: Date.now() * 1000 + 999, event: 'Stop', state: 'done' }),
      } as RequestInit);
      expect(spoofRes.status).toBe(400);
      expect(store.seat('demo', 'lead')?.state).toBe('working');

      await triggerFakeHook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'secret' } });
      await until('blocked via PermissionRequest', () => store.seat('demo', 'lead')?.state === 'blocked');

      await triggerFakeHook('PostToolUse', {});
      await until('working after tool', () => store.seat('demo', 'lead')?.state === 'working');

      await triggerFakeHook('Stop', {});
      await until('idle via Stop', () => store.seat('demo', 'lead')?.state === 'idle');

      // `/clear` (`SessionEnd` with reason='clear') keeps the live session healthy (NOT marked failed!).
      await triggerFakeHook('SessionEnd', { reason: 'clear' });
      await Bun.sleep(100);
      expect(store.seat('demo', 'lead')?.state).toBe('idle');
      expect(terminals.alive('demo', 'lead')).toBe(true);

      // Attach/detach verification via private tmux control client (no false exit on client detach!).
      const attachCmd = terminals.attach('demo', 'lead');
      expect(attachCmd).toEqual([TMUX!, '-L', SOCKET, 'attach-session', '-t', `=${sessionOf('demo', 'lead')}`]);
      const ctrl = spawnSync(TMUX!, ['-L', SOCKET, '-C', 'attach-session', '-t', `=${sessionOf('demo', 'lead')}`], {
        env: { ...env, TMUX: '' }, input: 'detach-client\n', encoding: 'utf8', timeout: 5_000,
      });
      expect(ctrl.status).toBe(0);
      await Bun.sleep(120);
      expect(store.seat('demo', 'lead')?.state).toBe('idle');
      expect(terminals.alive('demo', 'lead')).toBe(true);

      // Exiting the CLI inside tmux immediately notifies the daemon via kernel exit watch (NO tick, NO 60s probe)!
      const exitStart = Date.now();
      writeFileSync(join(sb.box.root, 'cmd.json'), JSON.stringify({ op: 'quit' }));
      await until('failed immediately on tmux exit', () => store.seat('demo', 'lead')?.state === 'failed', 5_000);
      expect(Date.now() - exitStart).toBeLessThan(4_000);
      expect(store.seat('demo', 'lead')?.reason).toContain('its terminal closed');
      expect(store.openTurns()).toEqual([]);

      // Restart and prove abrupt SIGKILL crash (NO SessionEnd hook runs!) ALSO notifies immediately via kernel exit watch!
      rmSync(join(sb.box.root, '.hook-terminal.json'), { force: true });
      await seats.restart(config.team('demo'), 'lead', { fresh: false, now: true });
      const info2 = await until('second terminal launched', () =>
        existsSync(join(sb.box.root, '.hook-terminal.json'))
          ? JSON.parse(readFileSync(join(sb.box.root, '.hook-terminal.json'), 'utf8')) as { pid: number; mark: string }
          : null);
      await until('second launch idle via hook', () => store.seat('demo', 'lead')?.state === 'idle');
      await until('probes cleared on second launch', () => !seats.pendingDeadlines.some((k) => k.startsWith('term-probe:')));

      const killStart = Date.now();
      process.kill(info2.pid, 'SIGKILL');
      await until('failed immediately on abrupt SIGKILL', () => store.seat('demo', 'lead')?.state === 'failed', 5_000);
      expect(Date.now() - killStart).toBeLessThan(4_000);
      expect(store.seat('demo', 'lead')?.reason).toContain('its terminal closed');
      expect(store.openTurns()).toEqual([]);
      expect(existsSync(join(sb.box.root, '.hook-error.json'))).toBe(false);
    } finally {
      server?.stop(true);
      post.close();
      seats.close();
      terminals.close();
      turns.close();
      store.close();
      spawnSync(TMUX!, ['-L', SOCKET, 'kill-server'], { env: { ...env, TMUX: '' } });
      hubProc.kill();
    }
  });
});

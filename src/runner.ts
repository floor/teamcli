// Runs one turn: one process, its input a file, its output a file. The process is detached, so it
// outlives the daemon; a restarted daemon finds it by its process id and start time and goes on
// reading the same file. The runner decides nothing: it reports events, and how the turn ended.
import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CliAdapter, Launch, RunEvent } from './cli/adapter.ts';
import { isSameProcess, processFacts } from './process.ts';
import {
  createRunnerStateHook, hookSequenceNow, isSupportedCli,
  type HookDetail, type RunnerLifecycleEvent, type RunnerLifecycleState, type RunnerStateHook,
} from './state-hooks.ts';
import { POLL_FALLBACK_ENV } from './stream.ts';
import { createSystemTurnWatcher, type TurnWatcher, type TurnWatchHandle } from './turn-watch.ts';

export type Ended = Extract<RunEvent, { type: 'ended' }>;

/** Explicit opt-in environment variable restoring 100 ms runner polling (kept >=24h). */
export const RUNNER_POLL_FALLBACK_ENV = 'TEAM_RUNNER_POLL';
export const useRunnerPollFallback = (env: Record<string, string | undefined> = process.env): boolean =>
  env[RUNNER_POLL_FALLBACK_ENV] === '1' || env[POLL_FALLBACK_ENV] === '1';

export interface TurnsOptions {
  /** Override per-stage stop escalation grace deadline (default 10 s). */
  graceMs?: number;
  /** Override polling interval used ONLY during explicit degraded/opt-in fallback (default 100 ms). */
  degradedPollMs?: number;
  /** Custom kernel/file watcher (defaults to platform kqueue/inotify+pidfd watcher). */
  watcher?: TurnWatcher;
  /** Process identity check override for deterministic tests. */
  isSameProcess?: (pid: number, start: string) => boolean;
  /** Process signal sender override for deterministic tests. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Force legacy 100 ms polling path regardless of environment variables. */
  pollFallback?: boolean;
}

export interface TurnRef {
  id: number;
  team: string;
  seat: string;
  pid: number | null;
  start: string | null;
}

export interface Run {
  pid: number;
  start: string;
  /** Stops the turn and keeps the conversation. The turn then ends as `cut`. */
  interrupt(): void;
  ended: Promise<Ended>;
}

/** How often a running turn's output is read. Nothing is read while no turn runs. */
const READ_MS = 100;
/** A process that still runs this long after its result, or after a stop, is stopped harder. */
const GRACE_MS = 10_000;
/** The only variables a turn gets from the daemon. Nothing of one seat's session reaches another. */
export const PASSED = ['HOME', 'PATH', 'USER', 'LANG', 'TMPDIR', 'TEAM_HOME', 'TEAM_MACHINE', 'TALKYAI_HOME'];
/**
 * The daemon's own ssh (`config push`, a command for another machine, TalkyAI's links) also gets the
 * machine's ssh agent. A turn gets it only when its role says `ssh: true`.
 */
export const WITH_AGENT = [...PASSED, 'SSH_AUTH_SOCK'];

export function turnEnv(own: Record<string, string>, from: Record<string, string | undefined> = process.env): Record<string, string> {
  const passed = PASSED.flatMap((name) => (from[name] === undefined ? [] : [[name, from[name]]]));
  return { ...Object.fromEntries(passed), TALKY_OFF: '1', ...own };
}

/**
 * What tells `gh` and `git` who the seat is. `git` takes the key from a credential helper set by
 * the environment, so the shared git and gh settings are never changed (design, section 7).
 */
export function gitEnv({ github, author, ghDir }: Pick<Launch, 'github' | 'author' | 'ghDir'>): Record<string, string> {
  const helper = 'credential.https://github.com.helper';
  return {
    ...(ghDir ? {
      GH_CONFIG_DIR: ghDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
    } : {}),
    ...(github ? {
      GH_TOKEN: github,
      // The first, empty helper clears the ones of the shared settings.
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: helper, GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: helper,
      GIT_CONFIG_VALUE_1: '!f() { if test "$1" = get; then echo username=x-access-token; echo "password=$GH_TOKEN"; fi; }; f',
    } : {}),
    ...(author ? {
      GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email,
    } : {}),
  };
}

export interface WorkLine {
  turn: number;
  team: string;
  seat: string;
  index: number;
  line: string;
}

export interface TurnActivity {
  turn: number;
  team: string;
  seat: string;
  bytes: number;
  offset: number;
}

export class Turns {
  readonly #dir: string;
  readonly #bin: string | undefined;
  readonly #graceMs: number;
  readonly #degradedPollMs: number;
  readonly #sameProcess: (pid: number, start: string) => boolean;
  readonly #kill: (pid: number, signal: NodeJS.Signals) => void;
  readonly #pollFallback: boolean | undefined;
  #watcher: TurnWatcher | null;
  readonly #ownsWatcher: boolean;
  readonly #workListeners: ((entry: WorkLine) => void)[] = [];
  readonly #activityListeners: ((entry: TurnActivity) => void)[] = [];
  readonly #stateListeners: ((hook: RunnerStateHook) => void)[] = [];
  #lastHookSeq = 0;

  /** `bin` holds the `team` a turn runs; it comes first on the turn's PATH. */
  constructor(dir: string, bin?: string, options: TurnsOptions = {}) {
    this.#dir = dir;
    this.#bin = bin;
    this.#graceMs = options.graceMs ?? GRACE_MS;
    this.#degradedPollMs = options.degradedPollMs ?? READ_MS;
    this.#sameProcess = options.isSameProcess ?? isSameProcess;
    this.#kill = options.kill ?? ((target, sig) => process.kill(target, sig));
    this.#pollFallback = options.pollFallback;
    this.#watcher = options.watcher ?? null;
    this.#ownsWatcher = options.watcher === undefined;
  }

  /** Releases any shared kernel watcher worker held by this runner. */
  close(): void {
    if (this.#ownsWatcher && this.#watcher !== null) {
      this.#watcher.close();
      this.#watcher = null;
    }
  }

  #getWatcher(): TurnWatcher {
    this.#watcher ??= createSystemTurnWatcher();
    return this.#watcher;
  }

  #useLegacyPolling(): boolean {
    return this.#pollFallback ?? useRunnerPollFallback();
  }

  /** Subscribes to visible work lines as running turns emit them. Returns an unsubscribe function. */
  listenWork(listener: (entry: WorkLine) => void): () => void {
    this.#workListeners.push(listener);
    return () => {
      const at = this.#workListeners.indexOf(listener);
      if (at !== -1) this.#workListeners.splice(at, 1);
    };
  }

  /** Subscribes to live output byte appends on running turns (including non-visible JSONL lines). */
  listenActivity(listener: (entry: TurnActivity) => void): () => void {
    this.#activityListeners.push(listener);
    return () => {
      const at = this.#activityListeners.indexOf(listener);
      if (at !== -1) this.#activityListeners.splice(at, 1);
    };
  }

  /** Subscribes to payload-free runner lifecycle state hooks (start/JSONL/attention/result/exit). */
  listenState(listener: (hook: RunnerStateHook) => void): () => void {
    this.#stateListeners.push(listener);
    return () => {
      const at = this.#stateListeners.indexOf(listener);
      if (at !== -1) this.#stateListeners.splice(at, 1);
    };
  }

  #nextHookSeq(): number {
    this.#lastHookSeq = Math.max(this.#lastHookSeq + 1, hookSequenceNow());
    return this.#lastHookSeq;
  }

  #emitState(hook: RunnerStateHook): void {
    for (const listener of [...this.#stateListeners]) listener(hook);
  }

  #emitActivity(entry: TurnActivity): void {
    for (const listener of [...this.#activityListeners]) listener(entry);
  }

  file(turn: { id: number; team: string; seat: string }, kind: 'in' | 'jsonl' | 'err' | 'pid'): string {
    return join(this.#dir, turn.team, turn.seat, `${turn.id}.${kind}`);
  }

  begin(
    turn: { id: number; team: string; seat: string; mark: string; input: string },
    adapter: CliAdapter, settings: Omit<Launch, 'promptFile'>, on: (event: RunEvent) => void,
  ): Run {
    const launch: Launch = { ...settings, promptFile: this.file(turn, 'in') };
    mkdirSync(join(this.#dir, turn.team, turn.seat), { recursive: true, mode: 0o700 });
    writeFileSync(launch.promptFile, adapter.input?.(turn.input, launch) ?? turn.input, { mode: 0o600 });
    const input = openSync(this.file(turn, 'in'), 'r');
    const output = openSync(this.file(turn, 'jsonl'), 'a', 0o600);
    const errors = openSync(this.file(turn, 'err'), 'a', 0o600);
    try {
      // The shell writes its own process id, then becomes the CLI. So the id is on disk before the
      // CLI does anything, even if the daemon dies at this very moment.
      const child = spawn('/bin/sh', ['-c', 'echo $$ > "$0" && exec "$@"', this.file(turn, 'pid'), adapter.command, ...adapter.argv(launch)], {
        cwd: launch.cwd,
        env: turnEnv({
          TEAM_TURN: turn.mark,
          ...(launch.role.ssh && process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
          ...(this.#bin === undefined ? {} : { PATH: `${this.#bin}:${process.env.PATH ?? ''}` }),
          ...gitEnv(launch),
          ...adapter.env(launch),
        }),
        stdio: [input, output, errors],
        detached: true,
      });
      let exited = false;
      const exitCallbacks = new Set<() => void>();
      const markExited = (): void => {
        if (exited) return;
        exited = true;
        for (const cb of [...exitCallbacks]) cb();
        exitCallbacks.clear();
      };
      child.on('exit', markExited);
      child.on('error', markExited);
      child.unref();
      if (child.pid === undefined) throw new Error(`the turn could not start in ${launch.cwd}`);
      const { pid } = child;
      const start = processFacts(pid)?.start ?? '';
      if (this.#useLegacyPolling()) {
        return this.#followLegacy(turn, pid, start, adapter, on, () => exited, false);
      }
      return this.#followEventDriven(turn, pid, start, adapter, on, {
        isExited: () => exited,
        onExit: (cb) => {
          if (exited) {
            queueMicrotask(cb);
            return () => {};
          }
          exitCallbacks.add(cb);
          return () => { exitCallbacks.delete(cb); };
        },
      });
    } finally {
      for (const fd of [input, output, errors]) closeSync(fd);
    }
  }

  /**
   * Finds a turn again after the daemon restarted. Its output is read from the beginning, so a
   * turn that ended meanwhile ends here as it did. Null when its process never started.
   */
  adopt(turn: TurnRef, adapter: CliAdapter, on: (event: RunEvent) => void): Run | null {
    let { pid, start } = turn;
    if (pid === null || start === null) {
      try {
        pid = Number(readFileSync(this.file(turn, 'pid'), 'utf8'));
      } catch {
        return null;
      }
      if (!Number.isInteger(pid) || pid <= 1) return null; // the file is there, its line is not yet
      start = processFacts(pid)?.start ?? '';
    }
    const [id, since] = [pid, start];
    if (this.#useLegacyPolling()) {
      return this.#followLegacy(turn, id, since, adapter, on, () => !this.#sameProcess(id, since), true);
    }
    return this.#followEventDriven(turn, id, since, adapter, on);
  }

  /**
   * Shared per-line output parser used by both event-driven and legacy polling paths so work
   * events, activity text, tool errors, CLI-reported context usage, and per-CLI runner lifecycle
   * state hooks never drift.
   */
  #createLineConsumer(
    turn: { id: number; team: string; seat: string },
    adapter: CliAdapter,
    on: (event: RunEvent) => void,
  ): {
    line: (text: string) => void;
    result: () => Ended | null;
    startedWhole: () => void;
    exited: () => void;
  } {
    let result: Ended | null = null;
    let said = '';
    let toolError = false;
    let contextUsed: number | null = null;
    let contextLimit: number | null = null;
    let workIndex = 0;
    let hookState: RunnerLifecycleState | null = null;
    let hookDetail: HookDetail | undefined = undefined;
    let doneEmitted = false;
    let exitEmitted = false;
    const source = isSupportedCli(adapter.command) ? adapter.command : null;

    const emitLifecycle = (event: RunnerLifecycleEvent, state: RunnerLifecycleState, detail?: HookDetail): void => {
      if (source === null || exitEmitted) return;
      if (event === 'jsonl.result') {
        if (doneEmitted) return;
        doneEmitted = true;
      } else if (event === 'process.exit') {
        exitEmitted = true;
      } else if (event === 'jsonl.activity' || event === 'jsonl.attention') {
        if (doneEmitted) return;
        if (hookState === state && hookDetail === detail) return;
      } else if (event === 'jsonl.init' && hookState === 'working') {
        return;
      }
      hookState = state;
      hookDetail = detail;
      this.#emitState(createRunnerStateHook({
        source,
        team: turn.team,
        seat: turn.seat,
        turn: turn.id,
        seq: this.#nextHookSeq(),
        event,
        state,
        ...(detail === undefined ? {} : { detail }),
      }));
    };

    const line = (text: string): void => {
      const shown = adapter.show(text);
      if (shown !== null) {
        const entry: WorkLine = { turn: turn.id, team: turn.team, seat: turn.seat, index: workIndex++, line: shown };
        for (const listener of [...this.#workListeners]) listener(entry);
      }
      for (const event of adapter.parse(text)) {
        if (event.type === 'started') {
          emitLifecycle('jsonl.init', 'working');
          on(event);
          continue;
        }
        if (event.type === 'attention') {
          emitLifecycle('jsonl.attention', 'needs_attention', event.detail);
          on(event);
          continue;
        }
        if (event.type === 'activity') {
          if (event.said) said = event.said;
          if (event.toolError) toolError = true;
          if (typeof event.contextUsed === 'number' && Number.isFinite(event.contextUsed) && event.contextUsed >= 0) {
            contextUsed = Math.round(event.contextUsed);
          }
          if (typeof event.contextLimit === 'number' && Number.isFinite(event.contextLimit) && event.contextLimit > 0) {
            contextLimit = Math.round(event.contextLimit);
          }
          if (hookState !== 'working' && !doneEmitted) emitLifecycle('jsonl.activity', 'working');
        }
        if (event.type === 'ended') {
          let context = event.context ?? null;
          if (context === null) {
            const limit = typeof event.contextLimit === 'number' && Number.isFinite(event.contextLimit) && event.contextLimit > 0
              ? Math.round(event.contextLimit) : contextLimit;
            if (contextUsed !== null && limit !== null) context = { used: contextUsed, limit };
          } else if (Number.isFinite(context.used) && context.used >= 0 && Number.isFinite(context.limit) && context.limit > 0) {
            context = { used: Math.round(context.used), limit: Math.round(context.limit) };
          } else {
            context = null;
          }
          const { context: _rawContext, ...restEvent } = event;
          result = { ...restEvent, text: event.text || said, ...(context !== null ? { context } : {}) };
          if (toolError && result.outcome === 'done' && !result.text.trim()) {
            result = { ...result, outcome: 'error', retryable: false, text: 'TOOL_ERROR: a tool failed and the turn returned no answer' };
          }
          // Emit `done` when the JSONL result arrives, while keeping the turn active (never early `idle` before exit).
          if (result.outcome === 'done') emitLifecycle('jsonl.result', 'done');
        } else on(event);
      }
    };

    return {
      line,
      result: () => result,
      startedWhole: () => {
        if (hookState === null && !doneEmitted) emitLifecycle('process.start', 'working');
      },
      exited: () => emitLifecycle('process.exit', 'exited'),
    };
  }

  /**
   * Event-driven turn tailing and exit tracking:
   * - Subscribes to file append notifications (and adopted process exit notifications where
   *   supported) BEFORE initial byte-offset read.
   * - Preserves partial multi-byte UTF-8 lines across reads and handles `adapter.whole` turns.
   * - Arms one cancellable grace deadline per stop stage (`SIGINT` -> `SIGTERM` -> `SIGKILL`),
   *   verifying PID + start-time identity before every signal.
   * - Performs a final drain on exit so missed or coalesced notifications never drop output.
   * - Activates explicit degraded polling only if kernel file or exit notifications are unavailable.
   */
  #followEventDriven(
    turn: { id: number; team: string; seat: string }, pid: number, start: string,
    adapter: CliAdapter, on: (event: RunEvent) => void,
    childExit?: { isExited(): boolean; onExit(cb: () => void): () => void },
  ): Run {
    const jsonlPath = this.file(turn, 'jsonl');
    const fd = openSync(jsonlPath, 'r');
    const chunk = Buffer.alloc(65_536);
    const consumer = this.#createLineConsumer(turn, adapter, on);
    let offset = 0;
    let rest = Buffer.alloc(0);
    let liveActivity = childExit !== undefined;
    let interrupted = false;
    let done = false;
    let stopStage: 'idle' | 'sigterm' | 'sigkill' = 'idle';
    let stopTimer: ReturnType<typeof setTimeout> | null = null;
    let degradedFileTimer: ReturnType<typeof setInterval> | null = null;
    let degradedExitTimer: ReturnType<typeof setInterval> | null = null;
    let watchHandle: TurnWatchHandle | null = null;
    let unsubChildExit: (() => void) | null = null;

    const readAvailable = (): void => {
      let bytesRead = 0;
      while (offset < fstatSync(fd).size) {
        const size = readSync(fd, chunk, 0, chunk.length, offset);
        if (size <= 0) break;
        offset += size;
        bytesRead += size;
        rest = Buffer.concat([rest, chunk.subarray(0, size)]);
        if (adapter.whole) continue; // one document: it is read when the process has ended
        for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
          consumer.line(rest.subarray(0, end).toString('utf8'));
          rest = rest.subarray(end + 1);
        }
      }
      if (liveActivity && bytesRead > 0) {
        this.#emitActivity({ turn: turn.id, team: turn.team, seat: turn.seat, bytes: bytesRead, offset });
      }
    };

    const signal = (name: NodeJS.Signals, group: boolean): void => {
      // Checked each time: the id may belong to another process by now.
      if (!this.#sameProcess(pid, start)) return;
      try {
        this.#kill(group ? -pid : pid, name);
      } catch { /* it ended between the two lines */ }
    };

    const cleanup = (): void => {
      if (stopTimer !== null) { clearTimeout(stopTimer); stopTimer = null; }
      if (degradedFileTimer !== null) { clearInterval(degradedFileTimer); degradedFileTimer = null; }
      if (degradedExitTimer !== null) { clearInterval(degradedExitTimer); degradedExitTimer = null; }
      if (watchHandle !== null) { watchHandle.close(); watchHandle = null; }
      if (unsubChildExit !== null) { unsubChildExit(); unsubChildExit = null; }
      try { closeSync(fd); } catch { /* already closed */ }
    };

    let finish!: () => void;
    let fail!: (error: unknown) => void;

    const armStopDeadline = (stage: 'sigterm' | 'sigkill'): void => {
      if (done) return;
      if (stopTimer !== null) {
        clearTimeout(stopTimer);
        stopTimer = null;
      }
      stopStage = stage;
      stopTimer = setTimeout(() => {
        stopTimer = null;
        if (done) return;
        const alreadyGone = childExit !== undefined ? childExit.isExited() : !this.#sameProcess(pid, start);
        if (alreadyGone) {
          finish();
          return;
        }
        if (stage === 'sigterm') {
          signal('SIGTERM', true);
          armStopDeadline('sigkill');
        } else {
          signal('SIGKILL', true);
          armStopDeadline('sigkill');
        }
      }, this.#graceMs);
    };

    const drain = (): void => {
      if (done) return;
      try {
        readAvailable();
        if (consumer.result() !== null && stopStage === 'idle') armStopDeadline('sigterm');
      } catch (error) {
        fail(error);
      }
    };

    const startDegradedFileFallback = (): void => {
      if (done || adapter.whole || degradedFileTimer !== null) return;
      degradedFileTimer = setInterval(drain, this.#degradedPollMs);
    };

    const startDegradedExitFallback = (): void => {
      if (done || childExit !== undefined || degradedExitTimer !== null) return;
      degradedExitTimer = setInterval(() => {
        if (!done && !this.#sameProcess(pid, start)) finish();
      }, this.#degradedPollMs);
    };

    const ended = new Promise<Ended>((resolve, reject) => {
      finish = () => {
        if (done) return;
        done = true;
        try {
          readAvailable();
          if (rest.length > 0) consumer.line(rest.toString('utf8'));
          consumer.exited();
          cleanup();
          resolve(this.#outcome(turn, consumer.result(), interrupted));
        } catch (error) {
          cleanup();
          reject(error);
        }
      };

      fail = (error: unknown) => {
        if (done) return;
        done = true;
        cleanup();
        reject(error);
      };

      // Adopted turn whose process already exited before attach: drain immediately with zero watchers.
      if (childExit === undefined && !this.#sameProcess(pid, start)) {
        finish();
        return;
      }

      // Subscribe to exit and file notifications BEFORE the initial read.
      if (childExit !== undefined) {
        unsubChildExit = childExit.onExit(() => finish());
      }

      const needFileWatch = !adapter.whole;
      const needExitWatch = childExit === undefined;
      if (needFileWatch || needExitWatch) {
        try {
          watchHandle = this.#getWatcher().watch({
            ...(needFileWatch ? { file: jsonlPath } : {}),
            ...(needExitWatch ? { pid } : {}),
            onChange: () => drain(),
            onExit: () => finish(),
            onReady: ({ fileOk, exitOk, exited }) => {
              if (done) return;
              // Re-drain after kernel watch registration so bytes written during attach are never missed.
              if (needFileWatch) drain();
              if (needFileWatch && !fileOk) startDegradedFileFallback();
              if (needExitWatch) {
                // Re-verify PID + start identity AFTER registering kernel exit watch (closes attach race).
                if (exited || !this.#sameProcess(pid, start)) {
                  finish();
                  return;
                }
                if (!exitOk) startDegradedExitFallback();
              }
            },
            onError: () => {
              if (done) return;
              if (needFileWatch) startDegradedFileFallback();
              if (needExitWatch) startDegradedExitFallback();
            },
          });
        } catch {
          if (needFileWatch) startDegradedFileFallback();
          if (needExitWatch) startDegradedExitFallback();
        }
      }

      // Initial catch-up read right after subscribing.
      if (adapter.whole) consumer.startedWhole();
      if (needFileWatch) drain();
      liveActivity = true;
      if (childExit !== undefined && childExit.isExited()) finish();
    });

    return {
      pid, start, ended,
      interrupt: () => {
        if (done) return;
        interrupted = true;
        if (!adapter.whole) drain();
        if (childExit === undefined && !this.#sameProcess(pid, start)) {
          finish();
          return;
        }
        signal('SIGINT', false);
        if (stopStage !== 'sigkill') armStopDeadline('sigterm');
      },
    };
  }

  /** Legacy 100 ms polling path kept as explicit documented opt-in fallback (`TEAM_RUNNER_POLL=1` / `TEAM_POLL_FALLBACK=1`). */
  #followLegacy(
    turn: { id: number; team: string; seat: string }, pid: number, start: string,
    adapter: CliAdapter, on: (event: RunEvent) => void, gone: () => boolean, adopted: boolean,
  ): Run {
    const fd = openSync(this.file(turn, 'jsonl'), 'r');
    const chunk = Buffer.alloc(65_536);
    const consumer = this.#createLineConsumer(turn, adapter, on);
    let offset = 0;
    let rest = Buffer.alloc(0);
    let liveActivity = !adopted;
    let interrupted = false;
    let stopAt = Infinity;
    let signals: NodeJS.Signals[] = ['SIGTERM', 'SIGKILL'];

    const read = (): void => {
      let bytesRead = 0;
      while (offset < fstatSync(fd).size) {
        const size = readSync(fd, chunk, 0, chunk.length, offset);
        if (size <= 0) break;
        offset += size;
        bytesRead += size;
        rest = Buffer.concat([rest, chunk.subarray(0, size)]);
        if (adapter.whole) continue; // one document: it is read when the process has ended
        for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
          consumer.line(rest.subarray(0, end).toString('utf8'));
          rest = rest.subarray(end + 1);
        }
      }
      if (liveActivity && bytesRead > 0) {
        this.#emitActivity({ turn: turn.id, team: turn.team, seat: turn.seat, bytes: bytesRead, offset });
      }
      liveActivity = true;
    };
    const signal = (name: NodeJS.Signals, group: boolean): void => {
      // Checked each time: the id may belong to another process by now.
      if (!this.#sameProcess(pid, start)) return;
      try {
        this.#kill(group ? -pid : pid, name);
      } catch { /* it ended between the two lines */ }
    };

    const ended = new Promise<Ended>((resolve, reject) => {
      if (adapter.whole) consumer.startedWhole();
      const timer = setInterval(() => {
        try {
          const last = gone(); // asked before the read, so the last lines are never missed
          read();
          if (consumer.result() !== null && stopAt === Infinity) stopAt = Date.now() + this.#graceMs;
          if (!last) {
            if (Date.now() < stopAt) return;
            signal(signals[0]!, true);
            signals = ['SIGKILL'];
            stopAt = Date.now() + this.#graceMs;
            return;
          }
          if (rest.length > 0) consumer.line(rest.toString('utf8'));
          consumer.exited();
          clearInterval(timer);
          closeSync(fd);
          resolve(this.#outcome(turn, consumer.result(), interrupted));
        } catch (error) {
          clearInterval(timer);
          closeSync(fd);
          reject(error);
        }
      }, this.#degradedPollMs);
    });

    return {
      pid, start, ended,
      interrupt: () => {
        interrupted = true;
        stopAt = Date.now() + this.#graceMs;
        signal('SIGINT', false);
      },
    };
  }

  /** The JSON decides, never the exit code. With no final line, it broke, unless we stopped it. */
  #outcome(turn: { id: number; team: string; seat: string }, result: Ended | null, interrupted: boolean): Ended {
    if (result !== null && (result as Ended).outcome === 'done') return result;
    if (interrupted) return { type: 'ended', outcome: 'cut', text: result?.text ?? '', tokens: result?.tokens ?? 0 };
    if (result !== null) return result;
    let text = '';
    try {
      text = readFileSync(this.file(turn, 'err'), 'utf8').trim().slice(-2000);
    } catch { /* it printed nothing */ }
    return { type: 'ended', outcome: 'error', text: text || 'the CLI ended without a result', tokens: 0 };
  }
}

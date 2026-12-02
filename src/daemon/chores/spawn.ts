import { traceBeatWork } from '../../diagnostics/beat-work.ts';
// Starting one chores child, and reading the token it was started with.
//
// A child is a second process running the child entry beside this module, so it has its own
// heap and its own event loop: work that holds one child still cannot hold the daemon's socket,
// its health answer or another root's child. The child proves it was started from here by reading
// a one-use token under the machine folder (mode 0600); it unlinks that token as it starts, and a
// command line without one is refused before any work is read.
//
// The child speaks one newline-framed JSON line per message on its standard streams. Its stderr
// is not a protocol channel: complete lines there become notes on the daemon's own log.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAsyncCpuReading,
  processCpuTimeAsync,
  type ProcessCpuTimeProbe,
} from '../../watch/process-adapter.ts';
import {
  CHORES_FRAME_LIMIT,
  CHORES_FRAME_NOTICE_MS,
  parseChoresFrame,
  readChildMessage,
  type ChoresChildConfig,
  type ChoresChildMessage,
  type ChoresHostMessage,
} from './protocol.ts';
import { writeChoresInherit } from './token.ts';
import { hostedCommit } from '../../host/request-scope.ts';

export type ChoresChildEvent =
  | { kind: 'message'; message: ChoresChildMessage }
  | { kind: 'note'; text: string }
  | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null };

/** The daemon's handle on one child: send it a message, hear what it says, and end it. */
export type ChoresChild = {
  pid: number | null;
  /** True until the child's process has exited, however it left. A beat to a child that has
   *  left is a beat written into a pipe with no reader, so the supervisor asks first. */
  readonly alive: boolean;
  /** Writes one frame. False when the child is already gone or its input is closed. */
  send(message: ChoresHostMessage): boolean;
  /** Listens for the child's messages, notes and exit; the returned function unsubscribes. */
  subscribe(listener: (event: ChoresChildEvent) => void): () => void;
  /** Ends the child: terminate, then force after `graceMs` unless the machine is still charging it
   *  CPU. `evenIfWorking` asks for the forced end even then, which an ordinary end must never do:
   *  the hung ceiling and the daemon's stop are the callers that ask. A child that answers an
   *  ordinary request with a beat withdraws it; a deliberate request may upgrade one the handle is
   *  still holding, and one request is in flight at a time. Never throws. */
  kill(why: string, graceMs?: number, options?: { evenIfWorking?: boolean }): void;
  /** Settles when the child's process is gone, however it left. Never rejects. */
  readonly exited: Promise<void>;
};

export type SpawnChoresInput = {
  config: ChoresChildConfig;
  /** The program entry the child runs. The default is the child entry beside this module; a test
   *  names a fixture entry so a scene drives the protocol itself. */
  entry?: string;
  /** Extra environment for the child. `HOME` is always the config's home. */
  env?: Record<string, string>;
  /** Reads the CPU time the machine has charged a process, in milliseconds. The handle reads it
   *  before an end request and again at each grace before it forces; the answer may arrive later
   *  (the daemon's probe starts a process), and the handle never holds a loop for it. A test
   *  injects a fake because its fixture child's own CPU would make the decision depend on the
   *  machine; that fake may answer at once. */
  cpuTimeOf?: ProcessCpuTimeProbe;
  /** Starts the child process. Defaults to `node:child_process`'s `spawn`; a test may inject a
   *  synthetic child process handle without replacing `node:child_process` across the runner. */
  spawn?: typeof spawn;
};

/** How long a terminated child gets before it is forced. */
const DEFAULT_KILL_GRACE_MS = 2_000;

/** The smallest CPU rise that counts as the child still working. The probe prints hundredths of
 *  a second, so the smallest visible rise is above one millisecond: a child charged at least
 *  that much across a grace got work done, and one charged nothing got no time at all. A release
 *  constant, not a policy knob: under load a silent child is common, and the difference between
 *  starved and stuck is the fact of any work at all, not an amount to tune. Shared with the
 *  supervisor, which asks the same question of a child that has not been ended yet. */
export const CPU_PROGRESS_EPSILON_MS = 1;

/** The child's program entry: the `entry.ts` (source) or `entry.js` (installed build) beside this
 *  module. It loads the child loop and the token reader only, never the command table, so a
 *  child's heap carries the chores and nothing else. */
export function choresEntryOf(here: string = fileURLToPath(import.meta.url)): string | null {
  const name = here.endsWith('.ts') ? 'entry.ts' : 'entry.js';
  const candidate = join(dirname(here), name);
  return existsSync(candidate) ? candidate : null;
}

/**
 * Starts one chores child from a freshly written token. A spawn that throws is reported to the
 * caller as a child that already left, never as an exception: the supervisor's restart path is
 * the one place a failed start is decided.
 */
export function spawnChoresChild(input: SpawnChoresInput): ChoresChild {
  const entry = input.entry ?? choresEntryOf();
  const listeners = new Set<(event: ChoresChildEvent) => void>();
  let settled = false;
  /** An end request is out and its forced end has not been decided. */
  let killPending = false;
  /** This request may force a child that is still consuming CPU (the hung ceiling, the stop). */
  let killDeliberate = false;
  /** The request's reason, carried into the stand-down note. */
  let killWhy = '';
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  /** Which end request the grace clock belongs to: an answer read for an older request is
   *  dropped when it arrives, so it can never decide the one now in flight. */
  let killGeneration = 0;
  /** The process has exited. A beat may still be in flight when this turns true, so `send`
   *  reads it together with the input stream's own state. */
  let gone = false;
  /** The input stream reported an error (a peer that left first raises EPIPE): the child takes
   *  no more frames, and the error is a note instead of the daemon's last breath. */
  let inputBroken = false;
  let frameNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveExited!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });
  const emit = (event: ChoresChildEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A listener's failure is not the child's.
      }
    }
  };
  const settle = (): void => {
    if (settled) return;
    settled = true;
    killPending = false;
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (frameNoticeTimer !== undefined) clearTimeout(frameNoticeTimer);
    resolveExited();
  };

  const refuse = (why: string): ChoresChild => {
    queueMicrotask(() => {
      emit({ kind: 'note', text: why });
      emit({ kind: 'exit', code: null, signal: null });
      settle();
    });
    return {
      pid: null,
      alive: false,
      send: () => false,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      kill: () => undefined,
      exited,
    };
  };

  if (entry === null) return refuse('the program entry for a chores child was not found');

  let nonce: string;
  try {
    nonce = writeChoresInherit(input.config);
  } catch (error) {
    return refuse(`the chores token could not be written: ${error instanceof Error ? error.message : String(error)}`);
  }

  const spawnProcess = input.spawn ?? spawn;
  let child: ReturnType<typeof spawn>;
  try {
    hostedCommit('node:child_process.spawn');
    child = spawnProcess(process.execPath, [entry, '--inherited', nonce], {
      cwd: input.config.routes[0]?.root ?? dirname(entry),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: input.config.home, ...input.env },
    });
  } catch (error) {
    return refuse(`the chores child could not be started: ${error instanceof Error ? error.message : String(error)}`);
  }

  const cpuTimeOf = input.cpuTimeOf ?? processCpuTimeAsync;
  /** One CPU reading, always answered later: the daemon's probe starts a process, and a scene's
   *  reader may answer at once. A failed or unreadable answer is null. */
  const readCpu = (pid: number | null): Promise<number | null> => {
    if (pid === null) return Promise.resolve(null);
    try {
      const answer = cpuTimeOf(pid);
      if (isAsyncCpuReading(answer)) return answer.then((value) => value, () => null);
      return Promise.resolve(answer);
    } catch {
      return Promise.resolve(null);
    }
  };

  const kill = (
    why: string,
    graceMs: number = DEFAULT_KILL_GRACE_MS,
    options?: { evenIfWorking?: boolean },
  ): void => {
    if (settled) return;
    const deliberate = options?.evenIfWorking === true;
    if (killPending) {
      // One request at a time. A deliberate end may upgrade a request the handle is still holding
      // for a child that keeps consuming CPU: the caller (the hung ceiling, the daemon's stop)
      // has decided the child must not outlive it, and waits a fresh grace from this reading.
      if (!deliberate || killDeliberate) return;
      killDeliberate = true;
      killGeneration += 1;
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    } else {
      killPending = true;
      killDeliberate = deliberate;
      killGeneration += 1;
      try {
        child.kill('SIGTERM');
      } catch {
        // Already gone; the exit below settles the handle.
      }
      emit({ kind: 'note', text: `the child was ended: ${why}` });
    }
    killWhy = why;
    // The forced end is the last resort, not the first: a child the machine is still charging CPU
    // time is working, however silent it is, and forcing it is what turns a loaded machine into a
    // storm of replacements. Each grace re-reads that one fact, asynchronously, and only a child
    // charged nothing across a grace is forced. A reading that cannot be taken is no evidence
    // either way, so an ordinary request defers instead of forcing on it; the hung ceiling and
    // the daemon's stop ask deliberately and are the callers that may force a child that still
    // works or cannot be read. Each request carries a generation, so an answer that arrives after
    // the request was withdrawn or upgraded is dropped rather than applied to the new one.
    const pid = child.pid ?? null;
    const wait = Math.max(1, graceMs);
    const request = killGeneration;
    let baseline: number | null = null;
    const baselineRead = readCpu(pid).then((value) => {
      if (settled || !killPending || request !== killGeneration) return;
      baseline = value;
    });
    let sparedLogged = false;
    let unreadLogged = false;
    let forced = false;
    const force = (): void => {
      if (forced) return;
      forced = true;
      killPending = false;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    };
    const arm = (generation: number): void => {
      killTimer = setTimeout(() => {
        void decide(generation);
      }, wait);
      killTimer.unref();
    };
    const decide = async (generation: number): Promise<void> => {
      if (settled || !killPending || generation !== killGeneration) return;
      killTimer = null;
      await baselineRead;
      if (settled || !killPending || generation !== killGeneration) return;
      const now = await readCpu(pid);
      if (settled || !killPending || generation !== killGeneration) return;
      if (killDeliberate) {
        force();
        return;
      }
      if (now === null) {
        if (!unreadLogged) {
          unreadLogged = true;
          emit({ kind: 'note', text: `the child's CPU could not be read; not forcing it: ${killWhy}` });
        }
        arm(generation);
        return;
      }
      if (baseline === null) {
        // The first reading of a request whose baseline could not be taken is only a baseline:
        // the next grace decides on a window whose two ends this handle has both read.
        baseline = now;
        arm(generation);
        return;
      }
      if (now - baseline > CPU_PROGRESS_EPSILON_MS) {
        baseline = now;
        if (!sparedLogged) {
          sparedLogged = true;
          emit({ kind: 'note', text: `the child is still consuming CPU; not forcing it: ${killWhy}` });
        }
        arm(generation);
        return;
      }
      if (now < baseline) {
        // The same process's total cannot shrink, so these two numbers are not comparable, and
        // that is no evidence that the child stopped.
        if (!unreadLogged) {
          unreadLogged = true;
          emit({ kind: 'note', text: `the child's CPU could not be read; not forcing it: ${killWhy}` });
        }
        arm(generation);
        return;
      }
      force();
    };
    arm(request);
  };

  /** A child asked to end that answers with a beat is alive and working: an ordinary request is
   *  withdrawn and the supervisor takes the child back into service. A deliberate request is not
   *  withdrawn, because a stop and the hung ceiling must not leave a child behind. */
  const standDown = (): void => {
    if (!killPending || killDeliberate) return;
    killPending = false;
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    emit({ kind: 'note', text: `the child answered its end request; not forcing it: ${killWhy}` });
  };

  // Every stream this handle writes to or reads from carries an error listener from the moment
  // it exists. A child that left between two beats closes the read end of its input, and the
  // write that follows raises EPIPE as an event: without a listener that event is unhandled and
  // takes the whole daemon down with the child.
  const inputFailed = (error: Error): void => {
    if (inputBroken) return;
    inputBroken = true;
    emit({ kind: 'note', text: `the child's input closed: ${error.message}` });
  };
  child.stdin?.on('error', inputFailed);
  child.stdout?.on('error', (error: Error) => emit({ kind: 'note', text: `the child's output failed: ${error.message}` }));
  child.stderr?.on('error', (error: Error) => emit({ kind: 'note', text: `the child's errors failed: ${error.message}` }));

  child.stdout?.setEncoding('utf8');
  let stdoutBuffer = '';
  let stdoutBytes = 0;
  let skippingFrame = false;
  let droppedFrames = 0;
  const reportDroppedFrames = (): void => {
    frameNoticeTimer = undefined;
    if (settled || droppedFrames === 0) return;
    const count = droppedFrames;
    droppedFrames = 0;
    frameNoticeTimer = setTimeout(reportDroppedFrames, CHORES_FRAME_NOTICE_MS);
    frameNoticeTimer.unref();
    emit({ kind: 'note', text: `dropped ${count} oversized child ${count === 1 ? 'frame' : 'frames'}` });
  };
  const receiveLine = (line: string): void => {
    if (line.trim() === '') return;
    const raw = parseChoresFrame(line);
    const message = raw === null ? null : readChildMessage(raw);
    if (message === null) {
      emit({ kind: 'note', text: 'a child frame was not a message the daemon understands' });
      return;
    }
    // A beat withdraws an ordinary end request before the supervisor hears it.
    if (message.type === 'heartbeat') standDown();
    emit({ kind: 'message', message });
  };
  child.stdout?.on('data', (chunk: string) => traceBeatWork('chores frames (sync)', () => {
    for (let start = 0; start < chunk.length;) {
      const nl = chunk.indexOf('\n', start);
      if (!skippingFrame) {
        const fragment = chunk.slice(start, nl === -1 ? undefined : nl);
        stdoutBytes += Buffer.byteLength(fragment);
        if (stdoutBytes <= CHORES_FRAME_LIMIT) {
          stdoutBuffer += fragment;
        } else {
          // Discard the rest of this line without accumulating it or interpreting its tail.
          stdoutBuffer = '';
          skippingFrame = true;
          droppedFrames += 1;
          if (frameNoticeTimer === undefined) reportDroppedFrames();
        }
      }
      if (nl === -1) break;
      const line = stdoutBuffer;
      stdoutBuffer = '';
      stdoutBytes = 0;
      if (!skippingFrame) receiveLine(line);
      skippingFrame = false;
      start = nl + 1;
    }
  }));

  let stderrBuffer = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrBuffer += chunk;
    let nl = stderrBuffer.indexOf('\n');
    while (nl !== -1) {
      const line = stderrBuffer.slice(0, nl).trim();
      stderrBuffer = stderrBuffer.slice(nl + 1);
      nl = stderrBuffer.indexOf('\n');
      if (line !== '') emit({ kind: 'note', text: line });
    }
  });

  child.on('error', (error: Error) => emit({ kind: 'note', text: `the child failed: ${error.message}` }));
  // The process' own exit is the instant its pipe has no reader. The group is told here, before
  // the next beat, and the streams are released: a `close` that waits for stdio a child's
  // grandchild inherited must not delay the replacement.
  child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    if (gone) return;
    gone = true;
    child.stdin?.destroy();
    emit({ kind: 'exit', code, signal });
    settle();
  });
  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    // A spawn that never produced a process leaves without `exit`; its close is the exit.
    if (!gone) {
      gone = true;
      emit({ kind: 'exit', code, signal });
    }
    settle();
    child.stdin?.destroy();
  });

  return {
    pid: child.pid ?? null,
    get alive(): boolean {
      return !gone;
    },
    send(message: ChoresHostMessage): boolean {
      const input = child.stdin;
      if (settled || gone || inputBroken || input === null || input.destroyed || !input.writable) return false;
      try {
        input.write(`${JSON.stringify(message)}\n`, (error: Error | null | undefined) => {
          if (error) inputFailed(error);
        });
        return true;
      } catch (error) {
        inputFailed(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    kill,
    exited,
  };
}

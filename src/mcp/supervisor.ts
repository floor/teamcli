import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readArgs } from '../args.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { isBriefEpoch } from '../launch/brief-id.ts';
import type { ServeStreams } from './serve.ts';

// Keep this protocol stable across installs. Only the worker reads team state and handles MCP.
const WORKER_ENV = 'TEAMCLI_INBOX_WORKER';
export const SERVE_REPLACEMENT_ENV = 'TEAMCLI_SERVE_REPLACEMENT';
export const INBOX_RELOAD_EXIT = 75;
const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

type WorkerState = {
  child: ChildProcess;
  wantsLine: boolean;
  sentLine: boolean;
  spoke: boolean;
  reload?: string | null;
};

function withEpoch(args: readonly string[], epoch: string | null): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === '--epoch') index += 1;
    else if (!word.startsWith('--epoch=')) kept.push(word);
  }
  return epoch === null ? kept : [...kept, '--epoch', epoch];
}

export function isInboxWorker(): boolean {
  return process.env[WORKER_ENV] === '1' && process.connected && typeof process.send === 'function';
}

export function isInboxServe(argv: string[]): boolean {
  if (argv.includes('--help') || argv.includes('-h')) return false;
  const args = readArgs(argv, ['seat', 'session', 'file', 'epoch'], ['json', 'off', 'dry-run']);
  return args.error === undefined && args.rest.length === 1 && args.rest[0] === 'serve'
    && args.values.seat !== undefined && args.flags.size === 0;
}

/** The client sees the same stdio. The parent keeps an unread line through a worker change and
 *  forgets it on acceptance. A crashed worker ends the client session, so no attempt is replayed. */
export function superviseInbox(command: string, entry: string, args: readonly string[]): Promise<number> {
  return new Promise((resolve) => {
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const lines = input[Symbol.asyncIterator]();
    let pending: IteratorResult<string> | undefined;
    let reading = false;
    let active: WorkerState | undefined;
    let stopping = false;
    let finished = false;
    let boundEpoch: string | null | undefined;

    const forward = SHUTDOWN_SIGNALS.map((signal) => {
      const stop = (): void => {
        stopping = true;
        active?.child.kill(signal);
      };
      process.on(signal, stop);
      return [signal, stop] as const;
    });

    function finish(code: number): void {
      if (finished) return;
      finished = true;
      input.close();
      process.stdin.pause();
      for (const [signal, handler] of forward) process.off(signal, handler);
      resolve(code);
    }

    function fail(): void {
      process.stderr.write('team mcp serve: the inbox worker could not start or hand over; reconnect the inbox\n');
      finish(1);
    }

    function pump(): void {
      const worker = active;
      if (finished || stopping || !worker?.wantsLine || worker.sentLine || worker.reload !== undefined) return;
      if (pending === undefined) {
        if (reading) return;
        reading = true;
        void lines.next().then((line) => {
          reading = false;
          pending = line;
          pump();
        }, () => {
          reading = false;
          stopping = true;
          active?.child.kill('SIGTERM');
        });
        return;
      }
      if (!worker.child.connected) return;
      worker.sentLine = true;
      worker.child.send(pending.done === true ? { kind: 'eof' } : { kind: 'line', line: pending.value }, () => {});
    }

    function start(replacement: boolean): void {
      const argv = replacement ? withEpoch(args, boundEpoch ?? null) : [...args];
      let child: ChildProcess;
      try {
        hostedCommit('node:child_process.spawn');
        child = spawn(command, [entry, ...argv], {
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
          env: { ...process.env, [WORKER_ENV]: '1', ...(replacement ? { [SERVE_REPLACEMENT_ENV]: '1' } : {}) },
        });
      } catch {
        fail();
        return;
      }
      const worker: WorkerState = { child, wantsLine: false, sentLine: false, spoke: false };
      active = worker;
      child.on('message', (message: { kind?: string; epoch?: unknown }) => {
        if (active !== worker || finished || !message || typeof message !== 'object') return;
        worker.spoke = true;
        if (message.kind === 'read') {
          worker.wantsLine = true;
          pump();
        } else if (message.kind === 'accepted' && worker.sentLine) {
          pending = undefined;
          worker.wantsLine = false;
          worker.sentLine = false;
        } else if (message.kind === 'reload' && (message.epoch === null || (typeof message.epoch === 'string' && isBriefEpoch(message.epoch)))) {
          worker.reload = message.epoch;
        }
      });
      child.once('error', () => {
        if (child.pid === undefined) fail();
      });
      // `close` follows `exit` and IPC shutdown, so even the last acceptance or epoch message
      // from the old worker has arrived before another child is allowed to start.
      child.once('close', (code) => {
        if (active !== worker || finished) return;
        active = undefined;
        if (code !== INBOX_RELOAD_EXIT || stopping) {
          if (code === 0 && !worker.spoke && !stopping) fail();
          else finish(code === INBOX_RELOAD_EXIT ? 1 : code ?? 1);
          return;
        }
        if (worker.reload === undefined || (boundEpoch !== undefined && worker.reload !== boundEpoch)) {
          fail();
          return;
        }
        if (pending?.done === true) {
          finish(0);
          return;
        }
        boundEpoch = worker.reload;
        start(true);
      });
    }

    start(false);
  });
}

/** The worker takes only one line at a time. Closing the reader during an idle reload drops its
 *  demand but leaves any unaccepted line with the parent. The handler finishes any line it took. */
export function inboxWorkerStreams(): { streams: ServeStreams; reload(epoch: string | undefined): Promise<void>; disconnect(): void } {
  let done = false;
  let waiting: ((line: IteratorResult<string>) => void) | undefined;
  const end = { done: true, value: undefined } as const;
  const close = (): void => {
    done = true;
    const read = waiting;
    waiting = undefined;
    read?.(end);
  };
  const send = (message: object): void => { if (process.connected) process.send?.(message, () => {}); };
  const receive = (message: { kind?: string; line?: string }): void => {
    if (done || waiting === undefined || !message || typeof message !== 'object') return;
    if (message.kind === 'eof') {
      close();
      return;
    }
    if (message.kind !== 'line' || typeof message.line !== 'string') return;
    const read = waiting;
    waiting = undefined;
    send({ kind: 'accepted' });
    read({ done: false, value: message.line });
  };
  process.on('message', receive);
  process.once('disconnect', close);
  return {
    streams: {
      lines: {
        [Symbol.asyncIterator]: () => ({
          next: () => done ? Promise.resolve(end) : new Promise((resolve) => {
            waiting = resolve;
            send({ kind: 'read' });
          }),
          return: async () => { close(); return end; },
        }),
      },
      write: (line) => { process.stdout.write(`${line}\n`); },
      close,
    },
    async reload(epoch) {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write('', (error) => { if (error) reject(error); else resolve(); });
      });
      await new Promise<void>((resolve, reject) => {
        if (!process.connected || process.send === undefined) reject(new Error('the inbox supervisor disconnected'));
        else process.send({ kind: 'reload', epoch: epoch ?? null }, (error) => { if (error) reject(error); else resolve(); });
      });
    },
    disconnect() {
      close();
      process.off('message', receive);
      process.off('disconnect', close);
      if (process.connected) process.disconnect?.();
    },
  };
}

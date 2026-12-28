// `team lock <name> -- <command>`: runs a command while holding a named lock, and frees it at the
// end, whatever happens. The one command that runs a process itself rather than ask the daemon:
// the lock is this process's own, so the kernel frees it when it ends, even when it is killed.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAME } from '../config.ts';
import { UserError } from '../errors.ts';
import { tryLock, waitLock } from '../flock.ts';
import { paths } from '../paths.ts';
import { usePollFallback } from '../stream.ts';
import type { Command } from './command.ts';

const POLL_MS = 250;

export const lock: Command = {
  usage: 'lock <name> [--wait] -- <command> [its arguments]',
  summary: 'Runs a command while holding a named lock, and frees it at the end',
  options: { wait: { type: 'boolean' } },
  words: [2, Number.POSITIVE_INFINITY],
  async run({ words, options }) {
    const [name, program, ...args] = words as [string, string, ...string[]];
    if (!NAME.test(name)) throw new UserError(`"${name}" is no lock name: lowercase letters, digits and dashes`);
    const dir = join(paths().home, 'locks');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, name);
    let held = tryLock(file);
    if (held === null && options.wait !== true) throw new UserError(`the lock ${name} is held by process ${holder(file)}`, 'with --wait, the command waits for it');
    if (held === null) {
      console.error(`team: waiting for the lock ${name}, held by process ${holder(file)}`);
      const controller = new AbortController();
      const onWaitSignal = (signal: NodeJS.Signals): void => {
        controller.abort();
        process.exit(128 + signalNumber(signal));
      };
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, onWaitSignal);
      try {
        if (usePollFallback()) {
          while (held === null && !controller.signal.aborted) {
            await Bun.sleep(POLL_MS);
            held = tryLock(file);
          }
        } else {
          held = await waitLock(file, controller.signal);
        }
      } finally {
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(signal, onWaitSignal);
      }
      if (held === null) process.exit(130);
    }
    const child = spawn(program, args, { stdio: 'inherit' });
    // A signal to this process goes on to the command; the lock goes when this process ends.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
    const code = await new Promise<number>((done) => {
      child.on('error', (error) => {
        console.error(`team: ${program}: ${error.message}`);
        done(127);
      });
      child.on('exit', (status, signal) => done(status ?? 128 + (signal === null ? 0 : signalNumber(signal))));
    });
    process.exit(code);
  },
};

function holder(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function signalNumber(signal: NodeJS.Signals): number {
  return ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 0;
}

// The one child process a secret-store read runs: the store's own command, bounded by a deadline
// and by how much it may print. Its standard input is closed, so no command it runs can wait on a
// prompt; its standard error is discarded, so nothing the store says reaches a terminal, a record
// or a log; and its standard output is the only thing kept, in memory, by the adapter that asked.
// The secret is never an argument of this process or of any other. Tests inject a fake runner
// or use a harmless child to exercise the deadline.
import { spawn } from 'node:child_process';
import { hostedCommit } from '../host/request-scope.ts';

/** The entry names every store takes: a plain word that no shell reads twice, so it may stand as
 *  an argument and on a launch line as it is. The team's own files already hold names in this
 *  form (an identity's and an account's `keychain`). */
export const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type SecretRunResult = { ok: true; stdout: string } | { ok: false; timeoutMs?: number };

/** How one run is bounded, and the environment it runs in (absent: this process's own). */
export type SecretRunOptions = { env?: Record<string, string>; cap: number; timeoutMs: number };

/** The system call itself, so a test can stand in for it without ever running it. */
export type SecretRunner = (command: string, args: string[], options: SecretRunOptions) => Promise<SecretRunResult>;

const TERMINATION_GRACE_MS = 250;

/** A failed lookup stops the owned child and waits for close before returning. */
export const realSecretRun: SecretRunner = (command, args, options) =>
  new Promise((resolve) => {
    let stdout = '';
    let failure: Extract<SecretRunResult, { ok: false }> | undefined;
    let exited = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    hostedCommit('node:child_process.spawn');
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    const terminate = (result: NonNullable<typeof failure>): void => {
      if (failure !== undefined) return;
      failure = result;
      clearTimeout(deadline);
      stdout = '';
      child.stdout.destroy();
      if (exited) return;
      child.kill('SIGTERM');
      escalation = setTimeout(() => {
        if (!exited) child.kill('SIGKILL');
      }, TERMINATION_GRACE_MS);
    };
    const deadline = setTimeout(() => {
      terminate({ ok: false, timeoutMs: options.timeoutMs });
    }, options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer | string) => {
      if (failure !== undefined) return;
      stdout += chunk;
      if (stdout.length > options.cap) terminate({ ok: false });
    });
    child.once('error', () => { failure ??= { ok: false }; });
    child.once('exit', () => {
      exited = true;
      clearTimeout(escalation);
    });
    child.once('close', (code) => {
      clearTimeout(deadline);
      clearTimeout(escalation);
      resolve(failure ?? (code === 0 ? { ok: true, stdout } : { ok: false }));
    });
  });

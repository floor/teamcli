import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readOwnerPageLink } from '../client/owner-page-link.ts';
import { ownerSeatHelperPath, systemOwnerSeatKeyStore } from '../client/owner-seat.ts';
import { readInstalledProgram } from '../daemon/runtime-entry.ts';
import { daemonStateAlive, readDaemonState } from '../daemon/state.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { programBuildId } from '../version.ts';
import { serveOwnerPage, type OwnerPageOptions } from './owner-page.ts';

/** Reuse the owner's current process and login session. The replacement reads the private
 * link for its own PID, so the browser token never travels in arguments or environment. */
export async function serveManagedOwnerPage(
  options: OwnerPageOptions,
  entry: string = process.argv[1] ?? '',
) {
  const buildId = programBuildId(entry);
  const page = await serveOwnerPage(options);
  if (buildId === null || typeof process.execve !== 'function') return page;
  const timer = setInterval(() => {
    if (page.busy()) return;
    const daemon = readDaemonState(options.home);
    if (daemon.kind !== 'ok' || daemon.state.buildId === undefined || daemon.state.buildId === buildId
      || daemon.state.uid !== process.getuid?.() || !daemonStateAlive(daemon.state)) return;
    const link = readOwnerPageLink(options.home);
    if (link?.pid !== process.pid || link.url !== page.url) return;
    const program = readInstalledProgram(options.home);
    if (program === null || programBuildId(program.entry) !== daemon.state.buildId) return;
    const runner = join(dirname(program.entry), 'security', 'owner-page-run.js');
    try {
      if (!lstatSync(runner, { throwIfNoEntry: false })?.isFile()) return;
      hostedCommit('process.execve');
      process.execve?.(process.execPath, [process.execPath, runner], process.env);
    } catch {
      // execve returned without changing the process. Leave this listener serving.
      clearInterval(timer);
      process.stderr.write('team owner-seat: could not reload the owner page after the daemon restart\n');
    }
  }, 2_000);
  timer.unref();
  page.server.once('close', () => clearInterval(timer));
  return page;
}

export async function resumeOwnerPage(home: string, entry: string) {
  const link = readOwnerPageLink(home);
  if (link?.pid !== process.pid || !Number.isInteger(link.port) || link.port < 1 || link.port > 65535) return null;
  const token = /^http:\/\/localhost:\d{1,5}\/\?t=([A-Za-z0-9_-]{24})$/.exec(link.url)?.[1];
  if (token === undefined || link.url !== `http://localhost:${link.port}/?t=${token}`) return null;
  return serveManagedOwnerPage({ home, port: link.port, token, store: systemOwnerSeatKeyStore(ownerSeatHelperPath(home)) }, entry);
}

if (import.meta.main) {
  const entry = join(dirname(process.argv[1]!), '..', 'cli.js');
  if (await resumeOwnerPage(homedir(), entry) === null) {
    process.stderr.write('team owner-seat: no owner-page link for this process\n');
    process.exitCode = 1;
  }
}

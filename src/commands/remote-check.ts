// `team check remote typecheck|build|test <files...>|memory-gate [--json]`: run allowlisted checks on the check server via the machine daemon.
//
// Runs an allowlisted heavy check on the one fixed check server configured in machine config
// (`check_server` in `~/.config/team/config.yaml` or `config.json`). A placed seat never touches
// the network: it asks the machine daemon over its local socket (`daemon.sock`), and the daemon
// verifies the seat's standing and worktree ownership, bundles `HEAD` only, transfers and runs
// the check on the check server, cleans up the scratch clone and bundle, and returns the log and
// real exit code.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { callerOf, type Caller } from '../caller.ts';
import { syncChildTimeout } from '../child.ts';
import { daemonSocketPath } from '../daemon/paths.ts';
import { readDaemonState } from '../daemon/state.ts';
import { DAEMON_HEARTBEAT_SECONDS } from '../policy/types.ts';
import {
  askDaemonRemoteCheck,
  daemonRemoteCheckRequest,
  type DaemonRemoteCheckOutcome,
  type DaemonRemoteCheckRequest,
} from '../daemon/remote-check-client.ts';
import {
  createRemoteCheckRunner,
  validateRemoteCheckSpec,
  type RemoteCheckAnswer,
  type RemoteCheckKind,
} from '../daemon/remote-check.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { Io } from '../io.ts';
import { hasJsonFlag, writeJson, writeJsonError } from '../output/index.ts';
import { registeredRootOf } from '../registry/teams.ts';
import { plainLine } from '../launch/plain.ts';

export const REMOTE_CHECK_USAGE = `Usage: team check remote typecheck [--json]
       team check remote build [--json]
       team check remote test <test/file...> [--json]
       team check remote memory-gate [--json]

Runs an allowlisted check for this worktree's HEAD on the check server
configured in machine config (check_server in ~/.config/team/config.yaml or
config.json). Seats talk only to the local machine daemon; the daemon bundles
HEAD, runs the check on the check server, removes the scratch clone after the
run, and returns the log and exit code.

  --json  the result as one JSON document on stdout

Exits with the check's own exit code (0 on pass, non-zero on check failure),
or 2 when the check cannot be dispatched.
`;

const HOST_OVERRIDE_FLAGS = new Set(['host', 'server', 'target', 'remote', 'check-server', 'check_server']);

export type RemoteCheckCommandSources = {
  home?: string;
  caller?: (io: Io) => Caller;
  worktreeOf?: (cwd: string) => string | null;
  askDaemon?: (socketPath: string, request: DaemonRemoteCheckRequest) => Promise<DaemonRemoteCheckOutcome>;
  runOwnerDirect?: (home: string, worktree: string, check: RemoteCheckKind, files: string[]) => Promise<RemoteCheckAnswer>;
};

type ParsedRemoteArgs =
  | { ok: true; check: RemoteCheckKind; files: string[]; json: boolean }
  | { ok: false; message: string; showUsage: boolean };

export function parseRemoteCheckArgs(argv: readonly string[]): ParsedRemoteArgs {
  let json = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      return { ok: false, message: '', showUsage: true };
    }
    if (arg.startsWith('-')) {
      const name = arg.replace(/^-+/, '').split('=', 1)[0] ?? '';
      if (HOST_OVERRIDE_FLAGS.has(name)) {
        return {
          ok: false,
          message: 'the check server is set in machine config, never by the caller',
          showUsage: false,
        };
      }
      return {
        ok: false,
        message: `unknown option ${arg}`,
        showUsage: true,
      };
    }
    positional.push(arg);
  }
  const [checkRaw, ...rest] = positional;
  if (checkRaw === undefined) {
    return {
      ok: false,
      message: 'a check kind is required (typecheck, build, test <files...>, or memory-gate)',
      showUsage: true,
    };
  }
  const spec = validateRemoteCheckSpec(checkRaw, rest);
  if (!spec.ok) {
    return { ok: false, message: spec.message, showUsage: false };
  }
  return { ok: true, check: spec.check, files: spec.files, json };
}

function defaultWorktreeOf(cwd: string): string | null {
  const ran = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: syncChildTimeout(10_000),
  });
  if (ran.status !== 0) return null;
  const top = (ran.stdout ?? '').trim();
  if (!top) return null;
  try {
    return realpathSync(top);
  } catch {
    return resolve(top);
  }
}

function fail(io: Io, json: boolean, code: string, message: string, showUsage = false): number {
  if (json) {
    writeJsonError(io, code, message, null);
  } else {
    const prefix = message ? `team check remote: ${message}\n` : '';
    const tail = showUsage ? `${prefix ? '\n' : ''}${REMOTE_CHECK_USAGE}` : '';
    io.stderr(`${prefix}${tail}`);
  }
  return 2;
}

function reportAnswer(io: Io, json: boolean, answer: RemoteCheckAnswer): number {
  if (!answer.ok) {
    return fail(io, json, answer.code, answer.message);
  }
  const r = answer.result;
  if (json) {
    writeJson(io, 'check.remote', {
      ok: r.exitCode === 0,
      exit_code: r.exitCode,
      sha: r.sha,
      check: r.check,
      files: r.files,
      log: r.log,
      log_path: r.logPath,
      truncated: r.truncated,
      duration_ms: r.durationMs,
    });
    return r.exitCode;
  }
  if (r.log.length > 0) {
    io.stdout(r.log.endsWith('\n') ? r.log : `${r.log}\n`);
  }
  const logNote = r.logPath ? ` · log: ${r.logPath}` : '';
  const truncNote = r.truncated ? ' (inline log truncated; see log file)' : '';
  io.stderr(`team check remote: exit ${r.exitCode} (${r.check}, ${r.sha.slice(0, 9)})${logNote}${truncNote}\n`);
  return r.exitCode;
}

function resolveSeatRoute(
  home: string,
  cwd: string,
  seat: string,
  session?: string,
): { ok: true; root: string; team?: string; session?: string } | { ok: false; message: string } {
  const registered = registeredRootOf(home, seat, session);
  if (registered.ok) {
    return {
      ok: true,
      root: registered.root,
      session: session ?? registered.session,
    };
  }
  const local = readTeamConfig(cwd, { home });
  if (local.ok) {
    return {
      ok: true,
      root: local.root,
      team: local.team.project,
      session: session ?? local.team.session,
    };
  }
  return {
    ok: false,
    message: `could not find the hosted team for seat "${seat}"; run from a team checkout or register the team`,
  };
}

/** Read-only corroboration after a failed connect. A connect errno alone says nothing about
 * the daemon process: Bun 1.4.5 in a synthetic Codex 0.177.3 workspace sandbox returned
 * ECONNREFUSED for a socket that the same runtime reached outside that sandbox. */
function runningDaemonEvidence(home: string): { pid: number; heartbeatAt: string } | null {
  try {
    const read = readDaemonState(home);
    if (read.kind !== 'ok') return null;
    const state = read.state;
    const socket = daemonSocketPath(home);
    if (state.socket !== socket || state.uid !== process.getuid?.()) return null;
    const age = Date.now() - Date.parse(state.heartbeatAt);
    // Three recorded beats allow an in-progress pass, using the release beat for old records.
    const freshMs = 3 * (state.heartbeatSeconds ?? DAEMON_HEARTBEAT_SECONDS.release) * 1000;
    if (!Number.isFinite(age) || age < 0 || age > freshMs) return null;
    const file = lstatSync(socket);
    if (!file.isSocket() || file.isSymbolicLink() || file.uid !== state.uid) return null;
    // A denied process probe is unknown here, not evidence that the recorded pid is alive.
    process.kill(state.pid, 0);
    return { pid: state.pid, heartbeatAt: state.heartbeatAt };
  } catch { return null; }
}

export async function runRemoteCheckCommand(
  argv: string[],
  io: Io,
  sources: RemoteCheckCommandSources = {},
): Promise<number> {
  const jsonFlag = hasJsonFlag(argv);
  const parsed = parseRemoteCheckArgs(argv);
  if (!parsed.ok) {
    if (parsed.message === '' && parsed.showUsage) {
      io.stdout(REMOTE_CHECK_USAGE);
      return 0;
    }
    return fail(io, jsonFlag, 'check.remote.invocation', parsed.message, parsed.showUsage);
  }

  const home = sources.home ?? homedir();
  const worktree = (sources.worktreeOf ?? defaultWorktreeOf)(io.cwd);
  if (worktree === null) {
    return fail(io, parsed.json, 'remote-check.worktree', 'current directory is not inside a git worktree');
  }

  const caller = io.caller ?? (sources.caller ?? callerOf)(io);

  if (caller.kind === 'seat') {
    const route = resolveSeatRoute(home, io.cwd, caller.name, caller.session);
    if (!route.ok) {
      return fail(io, parsed.json, 'remote-check.route', route.message);
    }
    const request = daemonRemoteCheckRequest({
      root: route.root,
      ...(route.team !== undefined ? { team: route.team } : {}),
      ...(route.session !== undefined ? { session: route.session } : {}),
      seat: caller.name,
      pane: caller.pane,
      worktree,
      check: parsed.check,
      files: parsed.files,
    });
    const outcome = await (sources.askDaemon ?? askDaemonRemoteCheck)(daemonSocketPath(home), request);
    if (outcome.kind === 'unavailable') {
      const code = plainLine(outcome.code ?? 'unknown connect error');
      const detail = outcome.message === undefined ? code : `${code}: ${plainLine(outcome.message)}`;
      const socket = plainLine(daemonSocketPath(home));
      const denied = outcome.code === 'EPERM' || outcome.code === 'EACCES';
      const running = runningDaemonEvidence(home);
      const message = running !== null
        ? `the machine daemon is running (pid ${String(running.pid)}, heartbeat ${running.heartbeatAt}), but this process could not connect to its socket at ${socket} (${detail}); a sandbox or socket permissions may block this process; check access before restarting the daemon`
        : `cannot connect to the machine daemon at ${socket} (${detail}); ${denied
          ? 'check this process’s sandbox or socket permissions; '
          : ''}its running state could not be confirmed from a live pid, recent heartbeat and owned socket; check daemon status and socket access so remote checks can reach the check server before restarting a daemon that may already be running`;
      return fail(io, parsed.json, 'remote-check.daemon-unavailable', message);
    }
    if (outcome.kind === 'deadline') {
      return fail(io, parsed.json, 'remote-check.deadline', 'timed out waiting for the machine daemon to finish the remote check');
    }
    if (outcome.kind === 'wrong') {
      return fail(io, parsed.json, 'remote-check.protocol', 'received an unreadable answer from the machine daemon');
    }
    if (outcome.kind === 'refused') {
      return fail(io, parsed.json, outcome.code, outcome.message);
    }
    return reportAnswer(io, parsed.json, outcome.answer);
  }

  if (caller.kind === 'owner') {
    const runDirect = sources.runOwnerDirect ?? (async (h, wt, chk, fls) => {
      const runner = createRemoteCheckRunner({ home: h });
      return runner.run({ worktree: wt, check: chk, files: fls });
    });
    const answer = await runDirect(home, worktree, parsed.check, parsed.files);
    return reportAnswer(io, parsed.json, answer);
  }

  return fail(
    io,
    parsed.json,
    'remote-check.caller',
    'remote checks require a placed seat (via the machine daemon) or the owner at a terminal',
  );
}

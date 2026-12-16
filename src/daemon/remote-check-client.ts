import { hostedCommit } from '../host/request-scope.ts';
// Caller's half of the machine daemon's `remote-check` boundary: one newline-delimited JSON
// request over `<home>/.config/team/daemon.sock`, one response line back. Seats never open any
// network connection or read any SSH config; they send only their placement scope, worktree
// path, and allowlisted check (`typecheck`, `build`, or `test <files...>`), and receive the
// daemon's check result and log back over the local socket.
import { randomUUID } from 'node:crypto';
import { dialing, socketRuntime } from '../runtime/bun-socket.ts';
import { DAEMON_PROTOCOL_VERSION } from './protocol.ts';
import {
  REMOTE_CHECK_DEADLINE_MS,
  REMOTE_CHECK_MEMORY_GATE_DEADLINE_MS,
  type RemoteCheckAnswer,
  type RemoteCheckErrorCode,
  type RemoteCheckKind,
} from './remote-check.ts';

/** Max response line length in characters (inline log is capped at 256 KiB before JSON escaping). */
export const REMOTE_CHECK_RESPONSE_LIMIT = 512 * 1024;

/** Client wait budget: slightly above the daemon's own run deadline so timeouts report truthfully. */
export const DAEMON_REMOTE_CHECK_DEADLINE_MS = REMOTE_CHECK_DEADLINE_MS + 30_000;

export type DaemonRemoteCheckRequest = {
  v: typeof DAEMON_PROTOCOL_VERSION;
  id: string;
  op: 'remote-check';
  scope: { root: string; team?: string; session?: string; seat: string; pane: string };
  worktree: string;
  check: RemoteCheckKind;
  files?: string[];
};

export type DaemonRemoteCheckInput = {
  root: string;
  team?: string;
  session?: string;
  seat: string;
  pane: string;
  worktree: string;
  check: RemoteCheckKind;
  files?: readonly string[];
};

export type DaemonRemoteCheckOutcome =
  | { kind: 'answer'; answer: RemoteCheckAnswer }
  | { kind: 'refused'; code: string; message: string }
  | { kind: 'unavailable'; code?: string; message?: string }
  | { kind: 'wrong' }
  | { kind: 'deadline' };

export function daemonRemoteCheckRequest(input: DaemonRemoteCheckInput): DaemonRemoteCheckRequest {
  return {
    v: DAEMON_PROTOCOL_VERSION,
    id: randomUUID(),
    op: 'remote-check',
    scope: {
      root: input.root,
      ...(input.team !== undefined ? { team: input.team } : {}),
      ...(input.session !== undefined ? { session: input.session } : {}),
      seat: input.seat,
      pane: input.pane,
    },
    worktree: input.worktree,
    check: input.check,
    ...(input.files && input.files.length > 0 ? { files: [...input.files] } : {}),
  };
}

const ERROR_CODES: ReadonlySet<RemoteCheckErrorCode> = new Set([
  'remote-check.unconfigured',
  'remote-check.config',
  'remote-check.invalid',
  'remote-check.worktree',
  'remote-check.ssh',
  'remote-check.bundle',
  'remote-check.failed',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates one `remoteCheck` answer document from the wire; returns null on any unknown shape. */
export function remoteCheckAnswerOf(value: unknown): RemoteCheckAnswer | null {
  if (!isRecord(value)) return null;
  if (value.ok === false) {
    if (typeof value.code !== 'string' || !ERROR_CODES.has(value.code as RemoteCheckErrorCode)) return null;
    if (typeof value.message !== 'string') return null;
    return { ok: false, code: value.code as RemoteCheckErrorCode, message: value.message };
  }
  if (value.ok === true) {
    const r = value.result;
    if (!isRecord(r)) return null;
    if (typeof r.exitCode !== 'number' || !Number.isInteger(r.exitCode)) return null;
    if (typeof r.sha !== 'string' || r.sha === '') return null;
    if (r.check !== 'typecheck' && r.check !== 'build' && r.check !== 'test' && r.check !== 'memory-gate') return null;
    if (!Array.isArray(r.files) || r.files.some((f) => typeof f !== 'string')) return null;
    if (typeof r.log !== 'string') return null;
    if (r.logPath !== null && typeof r.logPath !== 'string') return null;
    if (typeof r.truncated !== 'boolean') return null;
    if (typeof r.durationMs !== 'number' || !Number.isFinite(r.durationMs)) return null;
    return {
      ok: true,
      result: {
        exitCode: r.exitCode,
        sha: r.sha,
        check: r.check,
        files: [...r.files] as string[],
        log: r.log,
        logPath: r.logPath,
        truncated: r.truncated,
        durationMs: r.durationMs,
      },
    };
  }
  return null;
}

/** Sends one `remote-check` request over the local daemon Unix socket and waits for the answer line. */
export function askDaemonRemoteCheck(
  socketPath: string,
  request: DaemonRemoteCheckRequest,
  options: { deadlineMs?: number } = {},
): Promise<DaemonRemoteCheckOutcome> {
  hostedCommit('Bun.connect');
  const defaultDeadline = request.check === 'memory-gate'
    ? REMOTE_CHECK_MEMORY_GATE_DEADLINE_MS + 30_000
    : DAEMON_REMOTE_CHECK_DEADLINE_MS;
  const deadlineMs = options.deadlineMs ?? defaultDeadline;
  return new Promise((done) => {
    let settled = false;
    let connected = false;
    let buffer = '';
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (outcome: DaemonRemoteCheckOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      socket.destroy();
      done(outcome);
    };

    const read = (chunk: string): void => {
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at < 0) {
        if (buffer.length > REMOTE_CHECK_RESPONSE_LIMIT) finish({ kind: 'wrong' });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, at));
      } catch {
        finish({ kind: 'wrong' });
        return;
      }
      if (!isRecord(parsed) || parsed.id !== request.id) {
        finish({ kind: 'wrong' });
        return;
      }
      if (parsed.ok === false) {
        const error = parsed.error;
        if (isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string') {
          finish({ kind: 'refused', code: error.code, message: error.message });
          return;
        }
        finish({ kind: 'wrong' });
        return;
      }
      if (parsed.ok !== true) {
        finish({ kind: 'wrong' });
        return;
      }
      const answer = remoteCheckAnswerOf(parsed.remoteCheck);
      if (answer === null) {
        finish({ kind: 'wrong' });
        return;
      }
      finish({ kind: 'answer', answer });
    };

    const Bun = socketRuntime();
    const { conn: socket, options: dial, refused } = dialing(socketPath, {
      open: () => {
        connected = true;
        socket.write(`${JSON.stringify(request)}\n`);
      },
      text: read,
      close: (error) => finish(connected ? { kind: 'wrong' } : {
        kind: 'unavailable',
        ...(typeof error?.code === 'string' ? { code: error.code } : {}),
        ...(error?.message === undefined ? {} : { message: error.message }),
      }),
    });
    timer = setTimeout(() => finish({ kind: 'deadline' }), deadlineMs);
    timer.unref();
    Bun.connect(dial).catch(refused);
  });
}

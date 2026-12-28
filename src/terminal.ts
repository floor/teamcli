// The second runner: the CLI runs interactively in a tmux session that a person can attach to with
// `team open <seat>`. It is for the coordinator, and for any seat the owner wants to talk to
// directly. TeamCLI never reads or types in that terminal: the seat joins TalkyAI by its own
// hooks, and its state and its messages come from there. Only Claude Code qualifies today: its
// hooks report the end of a turn and an open dialog.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { UserError } from './errors.ts';
import type { Paths } from './paths.ts';
import { processFacts } from './process.ts';
import { gitEnv } from './runner.ts';
import { readKey, type KeyRef } from './secrets.ts';
import { buildClaudeTerminalSettings } from './state-hooks.ts';
import type { Author } from './cli/adapter.ts';
import type { Hub } from './talky.ts';
import { createSystemTurnWatcher, type TurnWatchHandle, type TurnWatcher } from './turn-watch.ts';

/** tmux's socket for TeamCLI's sessions, apart from a person's own tmux server. */
export const SOCKET = 'team';
/** A terminal seat that has not joined TalkyAI this long after its launch has failed. */
export const JOIN_MS = 60_000;

export const sessionOf = (team: string, seat: string): string => `team-${team}-${seat}`.replace(/[.:]/g, '-');

export interface Launched {
  cwd: string;
  model?: string;
  /** The `effort` policy, as Claude Code's own flag takes it. */
  effort?: string;
  bypass: boolean;
  deny: string[];
  brief: string;
  /** The seat's TalkyAI address, `<seat>@<team>`. */
  address: string;
  mark: string;
  conversation: { id: string; resume: boolean };
  /** The role's `ssh`: else the session's ssh agent is emptied, which ssh reads as none. */
  ssh: boolean;
  author?: Author;
  github?: { entity: string; ref: KeyRef };
}

export interface Seen {
  /** False: the tmux session is gone. */
  alive: boolean;
  /** Null: the seat has not joined TalkyAI. */
  state: string | null;
  away: string | null;
  unread: number;
}

export interface TerminalLaunchInfo {
  /** Root process id inside the private tmux pane, when observable. */
  panePid: number | null;
  /** Kernel start token for `panePid`, used to detect PID reuse and bind launch hook ancestry. */
  start: string | null;
}

export interface TerminalExitWatchRequest {
  /** Known pane PID to watch (falls back to `list-panes` when omitted). */
  panePid?: number | null;
  /** Fires once the kernel exit watch is armed (or immediately if unavailable / already exited). */
  onReady?: (status: { exitOk: boolean; exited: boolean }) => void;
  /** Fires when the private tmux session has closed. */
  onExit: () => void;
  /** Fires if the underlying kernel watcher fails so the caller can arm fallback probes. */
  onError?: (reason: string) => void;
}

export interface TerminalExitWatchHandle {
  close(): void;
}

/**
 * Claude Code asks once, in a dialog, whether to trust a folder. A seat that TeamCLI launches in a
 * folder of the team is trusted in advance: `projects[<path>].hasTrustDialogAccepted` in
 * `~/.claude.json`. Anything not plainly an object, and a link, is left alone; the home folder
 * itself is never trusted for good. Ported from 0.5.
 */
export function pretrust(home: string, folder: string): void {
  const path = realpathSync(folder);
  if (path === realpathSync(home)) return; // a trust of the home folder is for one session only
  const file = join(home, '.claude.json');
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error(`${file} is a link: TeamCLI does not write through it`);
  const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  const doc: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!plain(doc)) throw new Error(`${file} does not hold an object`);
  const projects = doc.projects ?? (doc.projects = {});
  if (!plain(projects)) throw new Error(`${file}: projects is not an object`);
  const entry = projects[path] ?? (projects[path] = {});
  if (!plain(entry)) throw new Error(`${file}: the entry of ${path} is not an object`);
  if (entry.hasTrustDialogAccepted === true) return;
  entry.hasTrustDialogAccepted = true;
  const next = `${file}.team-${process.pid}`;
  writeFileSync(next, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, file);
}

/**
 * TalkyAI's own hook entries for Claude Code, as `talky install` would write them. The same
 * commands, so that Claude Code runs each once when the person has installed them too.
 */
export function talkyHooks(talky: string, env: Record<string, string | undefined>): Record<string, unknown> {
  const scratch = join(env.TMPDIR ?? '/tmp', `team-hooks-${process.pid}`);
  mkdirSync(join(scratch, '.git'), { recursive: true }); // a project root for `--scope project`
  const out = spawnSync(talky, ['install', 'claude', '--scope', 'project', '--dry-run'], { cwd: scratch, env, encoding: 'utf8', timeout: 20_000 });
  const after = `${out.stdout ?? ''}`.split('After (talky entries only):\n')[1];
  if (out.status !== 0 || after === undefined) throw new Error(`talky install --dry-run said: ${`${out.stdout}${out.stderr}`.trim().slice(0, 300)}`);
  return JSON.parse(after) as Record<string, unknown>;
}

/** Bounded delays (ms) while verifying tmux tore down a session right after its pane process exited. */
const REAP_CHECK_DELAYS_MS = [25, 50, 100, 150, 200] as const;

export class Terminals {
  readonly #tmux: string;
  readonly #talky: string;
  readonly #hub: Hub;
  readonly #paths: Paths;
  readonly #env: Record<string, string | undefined>;
  readonly #ownWatcher: boolean;
  #watcher: TurnWatcher | null;
  readonly #hookScriptPath: string | undefined;

  constructor(options: {
    tmux: string; talky: string; hub: Hub; paths: Paths;
    env?: Record<string, string | undefined>;
    watcher?: TurnWatcher;
    hookScriptPath?: string;
  }) {
    this.#tmux = options.tmux;
    this.#talky = options.talky;
    this.#hub = options.hub;
    this.#paths = options.paths;
    this.#env = options.env ?? process.env;
    this.#watcher = options.watcher ?? null;
    this.#ownWatcher = options.watcher === undefined;
    this.#hookScriptPath = options.hookScriptPath;
  }

  #ensureWatcher(): TurnWatcher {
    if (this.#watcher === null) this.#watcher = createSystemTurnWatcher();
    return this.#watcher;
  }

  close(): void {
    if (this.#ownWatcher && this.#watcher !== null) {
      this.#watcher.close();
      this.#watcher = null;
    }
  }

  /** The command that attaches a person's terminal to a seat's session. */
  attach(team: string, seat: string): string[] {
    return [this.#tmux, '-L', SOCKET, 'attach-session', '-t', `=${sessionOf(team, seat)}`];
  }

  alive(team: string, seat: string): boolean {
    return this.#run(['has-session', '-t', `=${sessionOf(team, seat)}`]).status === 0;
  }

  /** Queries the active pane PIDs in this seat's private tmux session without reading screen content. */
  panePids(team: string, seat: string): number[] {
    const out = this.#run(['list-panes', '-t', `=${sessionOf(team, seat)}`, '-F', '#{pane_pid}']);
    if (out.status !== 0) return [];
    return `${out.stdout ?? ''}`
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 1);
  }

  /** First live pane PID in this seat's private tmux session, or null when closed. */
  panePid(team: string, seat: string): number | null {
    return this.panePids(team, seat)[0] ?? null;
  }

  /**
   * Watches the seat's private tmux session for process exit using kernel notifications
   * (`kqueue EVFILT_PROC` on macOS, `pidfd_open`/`poll` on Linux) on its pane PID.
   * Never scrapes tmux screen content and survives person attach/detach.
   */
  watchExit(team: string, seat: string, request: TerminalExitWatchRequest): TerminalExitWatchHandle {
    let closed = false;
    let activeHandle: TurnWatchHandle | null = null;
    let reapTimer: ReturnType<typeof setTimeout> | null = null;
    let readySent = false;

    const closeInner = (): void => {
      if (reapTimer !== null) {
        clearTimeout(reapTimer);
        reapTimer = null;
      }
      if (activeHandle !== null) {
        activeHandle.close();
        activeHandle = null;
      }
    };

    const emitReady = (status: { exitOk: boolean; exited: boolean }): void => {
      if (readySent || closed) return;
      readySent = true;
      request.onReady?.(status);
    };

    const verifyAfterExit = (exitedPid: number, attempt = 0): void => {
      if (closed) return;
      const pids = this.panePids(team, seat);
      if (pids.length === 0) {
        closeInner();
        request.onExit();
        return;
      }
      const otherPid = pids.find((pid) => pid !== exitedPid);
      if (otherPid !== undefined) {
        // Another pane remains in the session (e.g., manual split); follow that pane's exit too.
        armOnPid(otherPid);
        return;
      }
      // tmux can take a few ms after kernel NOTE_EXIT to reap the exited pane and destroy the session.
      const delay = REAP_CHECK_DELAYS_MS[attempt];
      if (delay !== undefined) {
        reapTimer = setTimeout(() => {
          reapTimer = null;
          verifyAfterExit(exitedPid, attempt + 1);
        }, delay);
        return;
      }
      if (!this.alive(team, seat)) {
        closeInner();
        request.onExit();
      } else {
        request.onError?.('tmux session remained alive after pane exit');
      }
    };

    const armOnPid = (pid: number): void => {
      if (closed) return;
      closeInner();
      activeHandle = this.#ensureWatcher().watch({
        pid,
        onReady: (status) => {
          if (closed) return;
          emitReady({ exitOk: status.exitOk, exited: status.exited });
        },
        onExit: () => {
          if (closed) return;
          verifyAfterExit(pid, 0);
        },
        onError: (reason) => {
          if (closed) return;
          closeInner();
          request.onError?.(reason);
        },
      });
    };

    const initialPid = request.panePid ?? this.panePid(team, seat);
    if (initialPid === null) {
      queueMicrotask(() => {
        if (closed) return;
        const alive = this.alive(team, seat);
        if (!alive) {
          emitReady({ exitOk: true, exited: true });
          request.onExit();
        } else {
          emitReady({ exitOk: false, exited: false });
        }
      });
    } else {
      armOnPid(initialPid);
    }

    return {
      close: () => {
        if (closed) return;
        closed = true;
        closeInner();
      },
    };
  }

  /** Starts Claude Code in a new tmux session, with TalkyAI's hooks, TeamCLI's silent status hooks, and the seat's address. */
  launch(team: string, seat: string, launch: Launched): TerminalLaunchInfo {
    const claude = Bun.which('claude', { PATH: this.#env.PATH ?? '' });
    if (claude === null) throw new UserError('claude is not on the PATH of the daemon');
    const home = this.#env.HOME !== undefined && isAbsolute(this.#env.HOME) ? this.#env.HOME : homedir();
    pretrust(home, launch.cwd);
    const settings = join(this.#paths.home, 'terminals', `${sessionOf(team, seat)}.json`);
    mkdirSync(dirname(settings), { recursive: true, mode: 0o700 });
    const generated = buildClaudeTerminalSettings(
      talkyHooks(this.#talky, this.#env),
      launch.deny,
      this.#hookScriptPath === undefined ? {} : { scriptPath: this.#hookScriptPath },
    );
    writeFileSync(settings, `${JSON.stringify(generated, null, 2)}\n`, { mode: 0o600 });
    const conversation = launch.conversation.resume ? ['--resume', launch.conversation.id] : ['--session-id', launch.conversation.id];
    const ghDir = join(this.#paths.home, 'gh', team, seat);
    mkdirSync(ghDir, { recursive: true, mode: 0o700 });
    const vars = {
      ...gitEnv({ ghDir, ...(launch.author ? { author: launch.author } : {}) }),
      GH_TOKEN: '', GITHUB_TOKEN: '',
      TALKY_SEAT: launch.address, TEAM_TURN: launch.mark, TEAM_SOCKET: this.#paths.socket,
      SSH_AUTH_SOCK: launch.ssh ? this.#env.SSH_AUTH_SOCK ?? '' : '',
      ...(this.#env.TALKYAI_HOME ? { TALKYAI_HOME: this.#env.TALKYAI_HOME } : {}),
      ...(this.#env.TEAM_HOME ? { TEAM_HOME: this.#env.TEAM_HOME } : {}),
    };
    const made = this.#run([
      'new-session', '-d', '-P', '-F', '#{pane_pid}', '-s', sessionOf(team, seat), '-c', launch.cwd, '-x', '200', '-y', '50',
      ...Object.entries(vars).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
      // A reference can cross tmux's command line. The key must stay in the child's environment.
      ...(launch.github ? [process.execPath, import.meta.path, JSON.stringify(launch.github)] : []),
      claude, '--settings', settings, ...conversation, '--append-system-prompt', launch.brief,
      ...(launch.model ? ['--model', launch.model] : []), ...(launch.effort ? ['--effort', launch.effort] : []),
      ...(launch.bypass ? ['--dangerously-skip-permissions'] : []),
    ]);
    if (made.status !== 0) throw new UserError(`tmux did not start the seat: ${`${made.stderr}`.trim()}`);
    const parsedPid = Number(`${made.stdout ?? ''}`.trim());
    const panePid = Number.isInteger(parsedPid) && parsedPid > 1 ? parsedPid : this.panePid(team, seat);
    const start = panePid === null ? null : (processFacts(panePid)?.start ?? null);
    return { panePid, start };
  }

  stop(team: string, seat: string): void {
    if (this.alive(team, seat)) this.#run(['kill-session', '-t', `=${sessionOf(team, seat)}`]);
  }

  /** What tmux and TalkyAI know of a seat. Nothing is read from its screen. */
  async see(team: string, seat: string): Promise<Seen> {
    const row = await this.#hub.who(`${seat}@${team}`).catch(() => null);
    return {
      alive: this.alive(team, seat),
      state: typeof row?.state === 'string' ? row.state : null,
      away: typeof row?.away === 'string' && row.away !== '' ? row.away : null,
      unread: typeof row?.unread === 'number' ? row.unread : 0,
    };
  }

  #run(args: string[]): ReturnType<typeof spawnSync> {
    return spawnSync(this.#tmux, ['-L', SOCKET, ...args], { env: { ...this.#env, TMUX: undefined }, encoding: 'utf8', timeout: 10_000 });
  }
}

// Run inside the new terminal only when its role or entity names a GitHub identity.
if (import.meta.main) {
  const { entity, ref } = JSON.parse(process.argv[2]!) as { entity: string; ref: KeyRef };
  const key = await readKey(ref, entity);
  if (!key.ok) {
    console.error(key.reason);
    process.exit(1);
  }
  const child = Bun.spawn(process.argv.slice(3), {
    stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
    env: { ...process.env, ...gitEnv({ github: key.value }) },
  });
  process.exit(await child.exited);
}

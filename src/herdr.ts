import { hostedCommit } from './host/request-scope.ts';
import { traceChildStep } from './diagnostics/child-steps.ts';
import { directRequestOf, directSocketOf, herdrDirect, HerdrDirectTimeout, sessionAnswersNow } from './herdr-direct.ts';
import { traceBeatWork } from './diagnostics/beat-work.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, fsyncSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { fchmodSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from './host/guarded-fs.ts';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { execText, wasAborted, wasKilled, type ChildOptions } from './child.ts';
import { currentChildPool } from './child-pool.ts';
import { resolveForgeShim } from './settings/forge-shim.ts';
import { assertNoLink, tomlString, writePrivate } from './launch/private-file.ts';
import { orphanReapers } from './orphan-reaper.ts';

// The only module that talks to herdr. Reading is the default. The calls that change a session
// are `startServer`, `workspaceCreate`, `paneRun`, `agentRename`, `workspaceClose`, `sessionStop`,
// `sessionDelete`, `typeText` and `pressEnter`. `team` deletes a session in one case only:
// `down` clears the session it has itself just stopped, in the same run; `up` never deletes one.

/** A child outside its starter's pane must receive only its target's resolved hook metadata. */
export function stripTerminalHostEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => !key.startsWith('HERDR_')));
}

/** Process metadata classification only; this name alone never proves a caller's placement. */
export function isTerminalHostProcessName(name: string): boolean {
  return basename(name) === 'herdr';
}

export type HerdrAgent = {
  name: string | null;
  agent: string | null;
  pane: string;
  workspace: string;
  status: string;
  cwd: string | null;
  /** Herdr's `agent_session`, when the integration reported one. Absent when it did not: an
   *  older build sent the id string, and 0.7.1 sends `{agent, kind, source, value}` with
   *  `kind: 'id'`, whose `value` is that same id. Either shape is read to the id; any other
   *  shape is left unread. */
  session?: string;
  /**
   * Sidebar line 2 as herdr holds it, when it holds one: the text `reportDisplayAgent` wrote
   * under the `team` source. Absent on a pane whose display was never reported. `agent list`
   * returns it beside the other fields (probed 2026-10-17 against herdr 0.7.1).
   */
  displayAgent?: string;
  sessionSource?: string;
  /** Viewport metadata sampled with the inventory, never evidence of the CLI's live state. */
  viewport?: { offsetFromBottom: number; rows: number };
};

export type HerdrRun = (args: string[], session?: string) => unknown;
let customRun: HerdrRun | null = null;
let runGeneration = 0;

type HerdrSnapshot = {
  id: number;
  agents: Map<string, HerdrAgent[] | null>;
  processInfo: Map<string, unknown | null>;
};
let activeSnapshot: HerdrSnapshot | null = null;
let nextSnapshotId = 1;

export function setHerdrRun(exec: HerdrRun | null): void {
  customRun = exec;
  runGeneration += 1;
  activeSnapshot = null;
}
export function hasCustomHerdrRun(): boolean {
  return customRun !== null;
}
export function herdrRunGeneration(): number {
  return runGeneration;
}
export function activeHerdrSnapshotId(): number | null {
  return activeSnapshot?.id ?? null;
}

/**
 * Opens one command scope that reuses a single in-memory snapshot of the terminal host's
 * agent list and pane process tables. Returns the snapshot id when this call opened it,
 * or `null` when an outer scope is already open.
 */
export function beginHerdrSnapshot(): number | null {
  if (activeSnapshot !== null) return null;
  const id = nextSnapshotId++;
  activeSnapshot = { id, agents: new Map(), processInfo: new Map() };
  return id;
}

export function endHerdrSnapshot(id: number | null): void {
  if (id !== null && activeSnapshot?.id === id) {
    activeSnapshot = null;
  }
}

/** The server a snapshot keeps a read under: the socket the read reaches when that is certain
 *  (`directSocketOf`), so the caller's own server and the same session asked by name are one read;
 *  the session's name otherwise. Read at call time: a hosted request's environment is its own. */
function snapshotServer(session: string | undefined): string {
  const socket = directSocketOf(session);
  return socket === null ? `name:${session ?? ''}` : `socket:${socket}`;
}

/** A mutation guard must not reuse the planning pass's cached agent list. */
export function evictHerdrAgentList(session?: string): void {
  activeSnapshot?.agents.delete(snapshotServer(session));
}

export function evictHerdrPaneProcessInfo(pane: string, session?: string): void {
  activeSnapshot?.processInfo.delete(`${snapshotServer(session)}\0${pane}`);
}

/** The raw stdout of one `herdr` call, or null when the call failed or printed nothing. Tests
 *  set this to drive the calls whose answer is read from stdout rather than from `result`. */
export type HerdrCapture = (args: string[], session?: string) => string | null;
let customCapture: HerdrCapture | null = null;
export function setHerdrCapture(exec: HerdrCapture | null): void {
  customCapture = exec;
}

function run(args: string[], session?: string): unknown {
  return traceChildStep(`terminal-host ${args.slice(0, 2).join(' ')}`, () => runMeasured(args, session));
}

/** The one limit a synchronous read has, socket and CLI fallback together. */
export const SYNC_READ_LIMIT_MS = 10_000;
let syncReadLimitMs = SYNC_READ_LIMIT_MS;

const syncReadBudget = new AsyncLocalStorage<{ remaining: () => number | null; charge?: (ms: number, timedOut: boolean) => void }>();

/** Bounds fresh terminal reads in one hosted watch's recovery work, including reads made by
 *  nested delivery and key proofs. Concurrent roots keep their own budgets. */
export function withHerdrReadBudget<T>(remaining: () => number | null, operation: () => T, charge?: (ms: number, timedOut: boolean) => void): T {
  return syncReadBudget.run({ remaining, charge }, operation);
}

/** A recovery proof can span the CLI's normal redraw waits. Charge only time inside
 * synchronous terminal reads so an Enter still gets a fresh proof after its wait. */
export function herdrRecoveryReadBudget(budgetMs: number, timeoutMs: number, signal?: AbortSignal) {
  let remaining = budgetMs;
  let deferred = false;
  return {
    take(): number | null {
      if (signal?.aborted || remaining < 1) {
        deferred = true;
        return null;
      }
      return Math.min(remaining, timeoutMs);
    },
    charge(ms: number, timedOut = false): void {
      remaining -= ms;
      if (timedOut || remaining < 1) deferred = true;
    },
    cut: () => deferred || signal?.aborted === true,
  };
}

function syncReadTimeout(limit: number): number {
  const available = syncReadBudget.getStore();
  if (available === undefined) return limit;
  const left = available.remaining();
  if (left === null || left < 1) throw new HerdrDirectTimeout();
  return Math.min(limit, Math.floor(left));
}


/** Tests only: the synchronous read limit (undefined restores 10 s). */
export function setHerdrSyncReadLimitForTests(ms: number | undefined): void {
  syncReadLimitMs = ms ?? SYNC_READ_LIMIT_MS;
}

/** What the CLI fallback may still wait after the socket attempt took `elapsedMs` of `limitMs`:
 *  the rest of the same limit, or null once it is spent. Exported for tests. */
export function fallbackBudgetMs(limitMs: number, elapsedMs: number): number | null {
  const left = limitMs - Math.max(0, elapsedMs);
  return left >= 1 ? Math.floor(left) : null;
}

function runMeasured(args: string[], session?: string): unknown {
  const read = directRequestOf(args) !== null;
  return read ? measureSyncRead(() => runWithinLimit(args, session, true)) : inChildSlot(() => runWithinLimit(args, session, false));
}

/** Compatibility callers still using a synchronous client must share the same child ceiling.
 *  They cannot queue on their own event loop, so a full allowance defers without spawning. */
function inChildSlot<T>(operation: () => T): T {
  const pool = currentChildPool();
  return pool === undefined ? operation() : pool.runSync(operation);
}

function measureSyncRead<T>(operation: () => T): T {
  const bounded = () => inChildSlot(operation);
  const charge = syncReadBudget.getStore()?.charge;
  if (charge === undefined) return bounded();
  const started = performance.now();
  let timedOut = false;
  try {
    return bounded();
  } catch (error) {
    timedOut = error instanceof HerdrDirectTimeout || (error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    throw error;
  } finally {
    charge(performance.now() - started, timedOut);
  }
}

function runWithinLimit(args: string[], session: string | undefined, read: boolean): unknown {
  const limit = read ? syncReadTimeout(syncReadLimitMs) : syncReadLimitMs;
  if (customRun) return customRun(args, session);
  // The read-only calls go over the host's socket when the CLI's own socket is certain; the
  // answer is the same `result` the CLI prints. Any other case starts the CLI, as before. The
  // two share one limit: a fallback after a socket attempt waits only for what is left of it.
  const started = Date.now();
  const direct = traceBeatWork('terminal-host read (socket)', () => herdrDirect(args, session, limit));
  if (direct !== undefined) return direct.result;
  const budget = fallbackBudgetMs(limit, Date.now() - started);
  if (budget === null) throw Object.assign(new Error('the terminal host did not answer in time'), { code: 'ETIMEDOUT' });
  const full = session ? ['--session', session, ...args] : args;
  const out = traceBeatWork('terminal-host read (sync)', () => execFileSync('herdr', full, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: budget }));
  return (JSON.parse(out) as { result?: unknown }).result;
}

/** What one async read takes: the child's own kill after `timeoutMs`, and the loop's stop. */
export type HerdrReadOptions = ChildOptions;

function runAsync(args: string[], session: string | undefined, options: HerdrReadOptions): Promise<unknown> {
  return traceChildStep(`terminal-host ${args.slice(0, 2).join(' ')}`, () => runAsyncMeasured(args, session, options));
}

async function runAsyncMeasured(args: string[], session: string | undefined, options: HerdrReadOptions): Promise<unknown> {
  if (customRun) return customRun(args, session);
  const full = session ? ['--session', session, ...args] : args;
  const out = await execText('herdr', full, options);
  return (JSON.parse(out) as { result?: unknown }).result;
}

// The agent session herdr reported, as the id alone. Herdr 0.7.1 sends an object —
// `{agent, kind, source, value}` with `kind: 'id'` — where older builds sent the id string.
// Only a non-empty string, or that object's non-empty string `value` under `kind: 'id'`, is a
// session id: another kind names something else entirely (a pid, a ticket), and an object of
// any other shape is not one either, so neither is coerced into an id. An unreadable shape
// leaves the session unknown, the same reading a herdr that reported none gives.
function agentSessionOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const reported = value as Record<string, unknown>;
  if (reported.kind !== 'id') return undefined;
  return typeof reported.value === 'string' && reported.value !== '' ? reported.value : undefined;
}

// The agents a `agent list` result names, in its order. One parser for the sync and async reads.
function agentsOf(result: unknown): HerdrAgent[] | null {
  if (!result || typeof result !== 'object') return null;
  const rows = (result as { agents?: unknown }).agents;
  if (!Array.isArray(rows)) return null;
  const agents: HerdrAgent[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const agent = row as Record<string, unknown>;
    if (typeof agent.pane_id !== 'string' || agent.pane_id === ''
      || typeof agent.workspace_id !== 'string' || agent.workspace_id === '') return null;
    const session = agentSessionOf(agent.agent_session);
    const source = agent.agent_session as { source?: unknown } | null | undefined;
    const sessionSource = typeof source?.source === 'string' ? source.source : undefined;
    const displayAgent = typeof agent.display_agent === 'string' && agent.display_agent ? agent.display_agent : undefined;
    const viewport = viewportOf(agent.scroll);
    agents.push({
      name: typeof agent.name === 'string' && agent.name ? agent.name : null,
      agent: typeof agent.agent === 'string' ? agent.agent : null,
      pane: agent.pane_id,
      workspace: agent.workspace_id,
      status: typeof agent.agent_status === 'string' ? agent.agent_status : 'unknown',
      cwd: typeof agent.cwd === 'string' ? agent.cwd : null,
      ...(session ? { session } : {}),
      ...(sessionSource === undefined ? {} : { sessionSource }),
      ...(displayAgent ? { displayAgent } : {}),
      ...(viewport === undefined ? {} : { viewport }),
    });
  }
  return agents;
}

function viewportOf(value: unknown): HerdrAgent['viewport'] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { offset_from_bottom: offset, viewport_rows: rows } = value as Record<string, unknown>;
  return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0
    && typeof rows === 'number' && Number.isSafeInteger(rows) && rows > 0
    ? { offsetFromBottom: offset, rows } : undefined;
}

/** Read-only metadata for an unrecognised live-bottom screen; never moves the viewport. */
export function paneViewport(pane: string, session?: string): HerdrAgent['viewport'] {
  try {
    const result = run(['pane', 'get', pane], session) as { pane?: { scroll?: unknown } };
    return viewportOf(result.pane?.scroll);
  } catch {
    return undefined;
  }
}

// The agents herdr lists, or null when herdr can't be reached.
export function agentList(session?: string): HerdrAgent[] | null {
  const key = snapshotServer(session);
  if (activeSnapshot !== null && activeSnapshot.agents.has(key)) {
    return activeSnapshot.agents.get(key) ?? null;
  }
  let agents: HerdrAgent[] | null;
  try {
    agents = agentsOf(run(['agent', 'list'], session));
  } catch {
    agents = null;
  }
  activeSnapshot?.agents.set(key, agents);
  return agents;
}

/** The same read, awaited: the child is killed at `timeoutMs` or at the loop's stop. */
export async function agentListAsync(session: string | undefined, options: HerdrReadOptions = {}): Promise<HerdrAgent[] | null> {
  try {
    return agentsOf(await runAsync(['agent', 'list'], session, options));
  } catch {
    return null;
  }
}

// The pid of a pane's root process, or null. Always by `--pane`: herdr 0.7.1's `--current`
// answered for another pane than the caller's.
export function paneRootPid(pane: string, session?: string): number | null {
  return paneRootPidOf(paneProcessInfo(pane, session));
}

export function paneRootPidOf(result: unknown): number | null {
  const pid = (result as { process_info?: { shell_pid?: unknown } } | null)?.process_info?.shell_pid;
  return typeof pid === 'number' ? pid : null;
}

// argv0 of each foreground process, in herdr's order, or null when the pane can't be
// read. `name` is not the process: a Claude entry's name is its version. After a CLI
// exits, herdr keeps the pane and the foreground process is the shell. On Linux herdr 0.9.5
// reports no `argv0` field, only the `argv` list: its first word is the same value, and no
// other word of the list is read.
export function foregroundArgv0(result: unknown): string[] | null {
  const list = (result as { process_info?: { foreground_processes?: { argv0?: unknown; argv?: unknown }[] } } | null)
    ?.process_info?.foreground_processes;
  if (!Array.isArray(list)) return null;
  return list.map((proc) => {
    const raw = typeof proc?.argv0 === 'string'
      ? proc.argv0
      : (Array.isArray(proc?.argv) && typeof proc.argv[0] === 'string' ? proc.argv[0] : '');
    return raw.includes('/') ? basename(raw) : raw;
  });
}

export function paneForeground(pane: string, session?: string): string[] | null {
  try {
    return foregroundArgv0(run(['pane', 'process-info', '--pane', pane], session));
  } catch {
    return null;
  }
}

// The folder a pane's foreground program works in — `pane get`'s `foreground_cwd` — or null
// when herdr can't be reached or does not report one. Captured from herdr 0.7.1 in a scratch
// session: a pane whose CLI was started in a folder reports that folder byte for byte, a
// trailing space included; the field follows the program's live folder (one that chdir'd to
// the temp folder and reported that folder's real path) where the pane's `cwd` keeps the folder it was started in.
export function paneForegroundCwd(pane: string, session?: string): string | null {
  try {
    const result = run(['pane', 'get', pane], session) as { pane?: { foreground_cwd?: unknown } };
    const cwd = result.pane?.foreground_cwd;
    return typeof cwd === 'string' ? cwd : null;
  } catch {
    return null;
  }
}

// The folder a pane was started in: `pane get`'s `cwd`, which keeps the start folder where
// `foreground_cwd` follows the program. A bare shell whose CLI exited has no agent row to carry a
// cwd, and this is the reading that says where its pane stands. Null when herdr can't say.
export function paneCwd(pane: string, session?: string): string | null {
  try {
    const result = run(['pane', 'get', pane], session) as { pane?: { cwd?: unknown } };
    const cwd = result.pane?.cwd;
    return typeof cwd === 'string' && cwd !== '' ? cwd : null;
  } catch {
    return null;
  }
}

// Whether a pane's foreground program is back to the shell, from a `pane process-info` result:
// true when a foreground process is the pane's own shell process, false when none is, and null
// when herdr can't say — no process info, no `shell_pid` (an older herdr), an empty or
// unreadable list. Never read from argv0 alone: a `zsh script.sh` child shares the pane shell's
// argv0 and is not the shell. Captured from herdr 0.7.1: a pane at its shell reports one
// foreground process whose pid is `shell_pid`; a pane running a program reports the program's
// pid, not the shell's.
export function shellBackOf(result: unknown): boolean | null {
  const info = (result as { process_info?: { shell_pid?: unknown; foreground_processes?: { pid?: unknown }[] } } | null)
    ?.process_info;
  if (!info || typeof info.shell_pid !== 'number') return null;
  const list = info.foreground_processes;
  if (!Array.isArray(list) || list.length === 0) return null;
  const pids = list.map((proc) => (typeof proc?.pid === 'number' ? proc.pid : null));
  if (pids.some((pid) => pid === null)) return null;
  return pids.every((pid) => pid === info.shell_pid);
}

export function paneShellBack(pane: string, session?: string): boolean | null {
  try {
    return shellBackOf(run(['pane', 'process-info', '--pane', pane], session));
  } catch {
    return null;
  }
}

// A pane's process identity as `pane process-info` reports it: the pane's own shell process and
// the foreground processes herdr lists, as pids plus optional process names (kernel comm only:
// never argv0, arguments, or environments).
export type PaneProcesses = { shell: number; foreground: number[]; foregroundNames?: string[] };

/** A `pane process-info` result as process pids (and kernel comm names when herdr reports them), or
 *  null when herdr can't say: no `shell_pid` (an older herdr), no foreground list, an entry
 *  without a pid, an empty list. */
export function paneProcessesOf(result: unknown): PaneProcesses | null {
  const info = (result as { process_info?: { shell_pid?: unknown; foreground_processes?: { pid?: unknown; name?: unknown }[] } } | null)
    ?.process_info;
  if (!info || typeof info.shell_pid !== 'number') return null;
  const list = info.foreground_processes;
  if (!Array.isArray(list) || list.length === 0) return null;
  const pids = list.map((proc) => (typeof proc?.pid === 'number' ? proc.pid : null));
  if (pids.some((pid) => pid === null)) return null;
  const names = list
    .map((proc) => (typeof proc?.name === 'string' && proc.name !== '' ? proc.name : ''))
    .filter((name) => name !== '');
  return {
    shell: info.shell_pid,
    foreground: pids as number[],
    ...(names.length === list.length ? { foregroundNames: names } : {}),
  };
}

export function paneProcesses(pane: string, session?: string): PaneProcesses | null {
  return paneProcessesOf(paneProcessInfo(pane, session));
}

/**
 * One `pane process-info` result, untouched: the page both the pane's process identity and its
 * foreground names are read from, so a pass asks the terminal host once for the pane.
 */
export function paneProcessInfo(pane: string, session?: string): unknown | null {
  const key = `${snapshotServer(session)}\0${pane}`;
  if (activeSnapshot !== null && activeSnapshot.processInfo.has(key)) {
    return activeSnapshot.processInfo.get(key) ?? null;
  }
  let info: unknown | null;
  try {
    info = run(['pane', 'process-info', '--pane', pane], session);
  } catch {
    info = null;
  }
  activeSnapshot?.processInfo.set(key, info);
  return info;
}

/** The same read, awaited: the child is killed at `timeoutMs` or at the loop's stop. */
export async function paneProcessInfoAsync(pane: string, session: string | undefined, options: HerdrReadOptions = {}): Promise<unknown | null> {
  try {
    return await runAsync(['pane', 'process-info', '--pane', pane], session, options);
  } catch {
    return null;
  }
}

/** The pane's process identity, awaited: the same parser `paneProcesses` applies to the same
 *  call. Null when herdr can't tell. */
export async function paneProcessesAsync(pane: string, session: string | undefined, options: HerdrReadOptions = {}): Promise<PaneProcesses | null> {
  return paneProcessesOf(await paneProcessInfoAsync(pane, session, options));
}

export type HerdrWorkspace = { id: string; label: string };

/** An unread or malformed inventory cannot prove a recorded workspace absent. */
function workspacesOf(result: unknown): HerdrWorkspace[] | null {
  if (!result || typeof result !== 'object') return null;
  const rows = (result as { workspaces?: unknown }).workspaces;
  if (!Array.isArray(rows)) return null;
  const workspaces: HerdrWorkspace[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    if (typeof row.workspace_id !== 'string' || row.workspace_id === '') return null;
    workspaces.push({ id: row.workspace_id, label: typeof row.label === 'string' ? row.label : '' });
  }
  return workspaces;
}

export function workspaceList(session?: string): HerdrWorkspace[] | null {
  try {
    return workspacesOf(run(['workspace', 'list'], session));
  } catch {
    return null;
  }
}

/** The same read, awaited: the child is killed at `timeoutMs` or at the loop's stop. */
export async function workspaceListAsync(session: string | undefined, options: HerdrReadOptions = {}): Promise<HerdrWorkspace[] | null> {
  try {
    return workspacesOf(await runAsync(['workspace', 'list'], session, options));
  } catch {
    return null;
  }
}

export type HerdrSessionSnapshot = { agents: HerdrAgent[]; workspaces: HerdrWorkspace[] };

/** Read the agent and workspace inventories from one session snapshot. Older hosts still
 *  use the separate inventory calls. A malformed inventory is unread, never empty. */
export async function sessionSnapshotAsync(session: string, options: HerdrReadOptions): Promise<HerdrSessionSnapshot | null> {
  try {
    const response = await runAsync(['api', 'snapshot'], session, options) as { snapshot?: unknown } | null;
    const agents = agentsOf(response?.snapshot);
    const workspaces = workspacesOf(response?.snapshot);
    if (agents === null || workspaces === null) return null;
    // The snapshot already carries pane metadata. Reuse it instead of another read per seat.
    const panes = (response?.snapshot as { panes?: unknown } | undefined)?.panes;
    if (Array.isArray(panes)) {
      const byPane = new Map<string, NonNullable<HerdrAgent['viewport']>>();
      for (const pane of panes) {
        if (pane === null || typeof pane !== 'object') continue;
        const viewport = viewportOf(pane.scroll);
        if (typeof pane.pane_id === 'string' && viewport !== undefined) byPane.set(pane.pane_id, viewport);
      }
      for (const agent of agents) {
        const viewport = byPane.get(agent.pane);
        if (viewport !== undefined) agent.viewport = viewport;
      }
    }
    return { agents, workspaces };
  } catch {
    return null;
  }
}

export type WorkspacePaneDisplay = {
  pane: string;
  workspace: string;
  /** Sidebar line 2 as herdr holds it on the pane row; absent when never reported or expired. */
  displayAgent?: string;
};

// The panes in a workspace and the display_agent herdr holds for each, or null when herdr can't
// be reached or the workspace does not exist. Every entry must be an object with a string pane_id
// and a workspace_id equal to the workspace asked for; anything else makes the whole reading
// unreadable (null). Probed 2026-11-04 against herdr 0.9.5: `pane list --workspace <id>` carries
// `display_agent` while the TTL holds and omits the field once it lapses.
export function workspacePaneDisplays(workspace: string, session?: string): WorkspacePaneDisplay[] | null {
  try {
    const result = run(['pane', 'list', '--workspace', workspace], session) as { panes?: unknown } | undefined;
    if (!result || typeof result !== 'object' || !Array.isArray(result.panes)) return null;
    const panes: WorkspacePaneDisplay[] = [];
    for (const entry of result.panes) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const p = entry as Record<string, unknown>;
      if (typeof p.pane_id !== 'string' || !p.pane_id) return null;
      if (typeof p.workspace_id !== 'string' || p.workspace_id !== workspace) return null;
      const displayAgent = typeof p.display_agent === 'string' && p.display_agent !== '' ? p.display_agent : undefined;
      panes.push({
        pane: p.pane_id,
        workspace: p.workspace_id,
        ...(displayAgent !== undefined ? { displayAgent } : {}),
      });
    }
    return panes;
  } catch {
    return null;
  }
}

/** One session's pane displays in one awaited read. The terminal host's PaneListParams has
 * optional workspace_id; absent, collect_panes_for_workspace(None) walks all workspaces
 * (adapter source read 2026-11-11, schema/panes.rs and app/creation.rs). */
export async function sessionPaneDisplaysAsync(
  session: string,
  options: HerdrReadOptions = {},
): Promise<WorkspacePaneDisplay[] | null> {
  try {
    const result = await runAsync(['pane', 'list'], session, options) as { panes?: unknown } | undefined;
    if (!result || !Array.isArray(result.panes)) return null;
    const panes: WorkspacePaneDisplay[] = [];
    for (const entry of result.panes) {
      if (!entry || typeof entry !== 'object') return null;
      const p = entry as Record<string, unknown>;
      if (typeof p.pane_id !== 'string' || p.pane_id === '' || typeof p.workspace_id !== 'string' || p.workspace_id === '') return null;
      panes.push({ pane: p.pane_id, workspace: p.workspace_id,
        ...(typeof p.display_agent === 'string' && p.display_agent !== '' ? { displayAgent: p.display_agent } : {}) });
    }
    return panes;
  } catch { return null; }
}

// The pane ids in a workspace, or null when herdr can't be reached or the workspace does not exist.
// Every entry must be an object with a string pane_id and a workspace_id equal to the workspace asked for;
// anything else makes the whole reading unreadable (null).
export function workspacePanes(workspace: string, session?: string): string[] | null {
  return workspacePaneDisplays(workspace, session)?.map((entry) => entry.pane) ?? null;
}

export type SessionState = 'running' | 'stopped' | 'absent';

export type HerdrSession = {
  name: string;
  running: boolean;
  /** `<session_dir>` from the list, or null when herdr did not name one. */
  sessionDir: string | null;
  /** `<socket_path>` from the list, or null when herdr did not name one. */
  socketPath?: string | null;
};

// Every session herdr lists, or null when herdr can't be asked. Herdr 0.7.1, captured on a scratch
// session `list-probe-b1`: `herdr session list --json` prints one JSON object, not the `{id, result}`
// wrapper the socket commands use —
// `{"sessions":[{"default":false,"name":"list-probe-b1","running":true,"session_dir":"…/sessions/list-probe-b1","socket_path":"…/herdr.sock"}]}`.
// `herdr session stop list-probe-b1` leaves that object listed with `"running":false`.
// `herdr session delete list-probe-b1` prints `deleted session list-probe-b1\n` and the name is then
// absent. While the session exists, `<session_dir>/session.json` holds `workspaces[].identity_cwd`,
// the workspace folder's real path (a folder created in the temp folder is stored as that folder's real path).
// `herdr --session list-probe-b1 agent list` prints
// `{"id":"cli:agent:list","result":{"agents":[],"type":"agent_list"}}` before any seat is named;
// after `agent rename` the one agent carried `name`, `agent_status` (`unknown` for that new seat),
// `cwd`, `pane_id` and `workspace_id`.
// A `session list --json` body as sessions, or null when the document is not that list. One
// parser for the sync and async reads.
function sessionsOf(out: string): HerdrSession[] | null {
  const body = JSON.parse(out) as { sessions?: unknown };
  // A missing list is no sessions. Anything else that is not an array is not this document.
  if (body.sessions === undefined || body.sessions === null) return [];
  if (!Array.isArray(body.sessions)) return null;
  const listed: HerdrSession[] = [];
  for (const entry of body.sessions) {
    if (!entry || typeof entry !== 'object') continue;
    const session = entry as { name?: unknown; running?: unknown; session_dir?: unknown; socket_path?: unknown };
    if (typeof session.name !== 'string' || session.name === '') continue;
    listed.push({
      name: session.name,
      running: session.running === true,
      sessionDir: typeof session.session_dir === 'string' ? session.session_dir : null,
      socketPath: typeof session.socket_path === 'string' ? session.socket_path : null,
    });
  }
  return listed;
}

export function sessionList(): HerdrSession[] | null {
  try {
    if (customRun !== null) {
      const res = customRun(['session', 'list', '--json']);
      if (typeof res === 'string') return sessionsOf(res);
      if (res !== null && typeof res === 'object') return sessionsOf(JSON.stringify(res));
    }
    return sessionsOf(captureExec(['session', 'list', '--json']));
  } catch {
    return null;
  }
}

/** The same read, awaited: the child is killed at `timeoutMs` or at the loop's stop. */
export async function sessionListAsync(options: HerdrReadOptions = {}): Promise<HerdrSession[] | null> {
  try {
    return sessionsOf(await execText('herdr', ['session', 'list', '--json'], options));
  } catch {
    return null;
  }
}

/** Whether the named session runs, awaited. Null when herdr can't be reached. */
export async function sessionRunningAsync(name: string, options: HerdrReadOptions = {}): Promise<boolean | null> {
  const sessions = await sessionListAsync(options);
  if (sessions === null) return null;
  const found = sessions.find((session) => session.name === name);
  return found === undefined ? false : found.running;
}

// Whether a session exists and runs. A stopped session stays listed with running false; a deleted
// one is absent. Null when herdr can't be reached. "default" is herdr's own.
export function sessionState(name: string): SessionState | null {
  const sessions = sessionList();
  if (sessions === null) return null;
  const found = sessions.find((session) => session.name === name);
  if (!found) return 'absent';
  return found.running ? 'running' : 'stopped';
}

// Whether a session exists and runs: null when herdr can't be reached.
export function sessionRunning(name: string): boolean | null {
  const state = sessionState(name);
  return state === null ? null : state === 'running';
}

// The process call behind the metadata calls, injectable for tests (the paneExec shape): it
// returns the call's stdout and throws when herdr exits non-zero or the call times out.
export type CaptureExec = (args: string[]) => string;
const shellCaptureExec: CaptureExec = (args) =>
  traceBeatWork('terminal-host capture (sync)', () => inChildSlot(() => execFileSync('herdr', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 })));
let captureExec: CaptureExec = shellCaptureExec;

/** Swaps the process call the metadata calls make; null restores the real one. */
export function setCaptureExec(exec: CaptureExec | null): void {
  captureExec = exec ?? shellCaptureExec;
}

// What a herdr command printed, or null when it did not run. Exit status is not the answer: a
// command aimed at a session that does not exist can print an error and exit 0.
function capture(args: string[], session?: string, readError = false): string | null {
  return traceChildStep(`terminal-host ${args.slice(0, 2).join(' ')}`, () => captureMeasured(args, session, readError));
}

function captureMeasured(args: string[], session?: string, readError = false): string | null {
  if (customCapture) return customCapture(args, session);
  const full = [...(session ? ['--session', session] : []), ...args];
  try {
    return captureExec(full);
  } catch (error) {
    const stdout = (error as { stdout?: unknown } | null)?.stdout;
    return readError && typeof stdout === 'string' && isHerdrError(parsed(stdout)) ? stdout : null;
  }
}

export type HerdrEnvelope = { id?: string; type?: string; error?: unknown; result?: unknown };

function parsed(out: string): HerdrEnvelope | null {
  try {
    return JSON.parse(out) as HerdrEnvelope;
  } catch {
    return null;
  }
}

export function isHerdrError(body: HerdrEnvelope | null): boolean {
  if (!body) return false;
  return body.type === 'error' || (body.error !== undefined && body.error !== null);
}

function resultOf(args: string[], session?: string): unknown | null {
  const out = capture(args, session);
  if (out === null) return null;
  const body = parsed(out);
  if (!body || isHerdrError(body)) return null;
  return body.result ?? null;
}

const SERVER_ENV = ['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'LANG'] as const;

/** The forge CLI a credential helper calls by name. The session's shim has to carry that name:
 *  it is the CLI's, not ours. */
const FORGE_CLI = 'gh';

/** The shim's one refusal line, on stderr. It names no value and reads none: the check below
 *  tests whether the variable holds a value, never what it holds. */
export const NO_SEAT_TOKEN = 'team: no seat token in this environment; the account login stored on this machine is not used from a seat';

/** `<home>/.config/team/bin`, the session server's own programs, ahead of every other folder. */
export function sessionBinDir(home: string): string {
  return join(home, '.config', 'team', 'bin');
}

/** The first executable of that name on a PATH value, skipping `skip` — the shim's own folder,
 *  so a server started from inside another session never chooses the shim as the real CLI. A
 *  folder of that name is not it: the helper runs a program. */
function forgeOnPath(pathValue: string | undefined, skip: string): string | null {
  if (pathValue === undefined) return null;
  for (const dir of pathValue.split(':')) {
    // Only an absolute folder names a program this process can point at by path: an empty entry
    // is the working folder, and a relative one resolves against a folder the shim never bound.
    if (!isAbsolute(dir) || dir === skip) continue;
    const candidate = join(dir, FORGE_CLI);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here; the next folder
    }
  }
  return null;
}

function shimQuote(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/** The shim's text. It runs the real CLI only when the seat-token variable holds a non-empty
 *  value, and it never
 *  expands, prints or forwards the value: the real CLI execs with the environment as it is. Without
 *  a token the helper reaches no stored login, so a seat cannot inherit the shared account's
 *  broader access by pushing without one. */
export function forgeShimText(real: string): string {
  return [
    '#!/bin/sh',
    "# Written by team for this session's server.",
    '# The forge CLI runs only with a seat token in the environment; without one this refuses,',
    '# so no credential helper and no command reaches the account login stored on this machine.',
    '# The value is never read, printed or forwarded: the real CLI execs with the environment as',
    '# it is.',
    'case ${GH_TOKEN:+x} in',
    `  '') echo "${NO_SEAT_TOKEN}" >&2; exit 1 ;;`,
    'esac',
    `exec ${shimQuote(real)} "$@"`,
    '',
  ].join('\n');
}

/** Writes the shim when it is absent or names another real CLI: a fresh file created executable
 *  and renamed into place, so no reader ever sees half of it. Only a real folder and a real file
 *  are the shim's own: a linked folder would put the program outside it, and a linked file — even
 *  one holding matching text — is not the file this folder holds. The temporary name is fresh and
 *  created exclusively, so a pre-created link cannot be followed. False when it could not be
 *  written; the caller then closes the fallback rather than leaving the environment as it was. */
export function writeForgeShim(dir: string, real: string): boolean {
  hostedCommit('herdr writeForgeShim');
  const file = join(dir, FORGE_CLI);
  const text = forgeShimText(real);
  try {
    const state = lstatSync(dir);
    if (state.isSymbolicLink() || !state.isDirectory()) return false;
  } catch (error) {
    // Only a folder that is not there yet is made below; any other answer is not ours to write to.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  try {
    if (lstatSync(file).isFile() && readFileSync(file, 'utf8') === text) return true;
  } catch {
    // absent or unreadable: write it
  }
  let temp: string | null = null;
  let handle: number | null = null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const state = lstatSync(dir);
    if (state.isSymbolicLink() || !state.isDirectory()) return false;
    temp = join(dir, `${FORGE_CLI}.${randomUUID()}.tmp`);
    handle = openSync(temp, 'wx', 0o755);
    writeFileSync(handle, text);
    fchmodSync(handle, 0o755);
    closeSync(handle);
    handle = null;
    renameSync(temp, file);
    temp = null;
    return true;
  } catch {
    return false;
  } finally {
    if (handle !== null) {
      try {
        closeSync(handle);
      } catch {
        // the descriptor is already gone
      }
    }
    if (temp !== null) {
      try {
        unlinkSync(temp);
      } catch {
        // nothing was created, or the rename took it
      }
    }
  }
}

/** Whether the folder holds an executable forge CLI. A folder that cannot be inspected proves
 *  nothing, and is not kept. */
function holdsForge(dir: string): boolean {
  try {
    if (!statSync(join(dir, FORGE_CLI)).isFile()) return false;
    accessSync(join(dir, FORGE_CLI), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The absolute system folders a shell finds its own tools in. A server that cannot keep the
 *  shim keeps only the ones proven free of the forge CLI. */
const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'] as const;

/** The PATH a server may keep when the shim cannot stand first: absolute folders only — never
 *  the working folder (an empty entry) and never a relative one, which a shell resolves against
 *  a folder the shim does not control — and no folder that holds an executable forge CLI. When
 *  no folder is kept, the system folders are tried instead. `null` is the refusal: an empty
 *  PATH is not a denial, because a shell reads it as the working folder, so the caller must not
 *  start the server at all. `holds` is injected so a test can prove the refusal without making
 *  every system folder hold a CLI. */
export function failClosedPath(pathValue: string, holds: (dir: string) => boolean = holdsForge): string | null {
  const kept = pathValue.split(':').filter((dir) => isAbsolute(dir) && !holds(dir));
  if (kept.length > 0) return kept.join(':');
  const safe = SYSTEM_PATH.filter((dir) => !holds(dir));
  return safe.length > 0 ? safe.join(':') : null;
}

/** The session server's environment: the clean allowlist, the SSH agent when the owner has one,
 *  and the session's own folder first on PATH. When that PATH also holds the real forge CLI and
 *  the machine's `forge-shim` setting is on (its default), the shim is written into the folder
 *  first on it; a PATH without the CLI is left unchanged, because the helper's own call fails
 *  there anyway. The setting is a mechanism, not a wall: `off` leaves the environment as it was. */
export function seatServerEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const name of SERVER_ENV) {
    const value = env[name];
    if (value !== undefined) clean[name] = value;
  }
  if (env.SSH_AUTH_SOCK) clean.SSH_AUTH_SOCK = env.SSH_AUTH_SOCK;
  if (!resolveForgeShim({ home, env }).on) return clean;
  const dir = sessionBinDir(home);
  const real = forgeOnPath(env.PATH, dir);
  if (real === null) return clean;
  if (writeForgeShim(dir, real)) {
    clean.PATH = clean.PATH === undefined ? dir : `${dir}:${clean.PATH}`;
    return clean;
  }
  // Fail closed: the shim cannot stand first, so no folder that holds the real CLI stays on the
  // server's PATH — and never an empty or relative one, which a shell reads as the working
  // folder. When no folder is proven free of the CLI, no environment is safe to start in, and
  // the throw is the refusal `startServer` turns into a plain "it did not start".
  const safe = failClosedPath(clean.PATH ?? '');
  if (safe === null) {
    throw new Error('the forge shim could not be installed and no PATH folder is free of the forge CLI; the session server was not started');
  }
  clean.PATH = safe;
  return clean;
}

// Starts a session's server in a clean environment, with the session's own folder first on PATH
// so the forge shim stands ahead of the machine's CLI (see `seatServerEnv`). Refuses unless the
// session is absent: a second server for a session that already runs has been seen to drop it.
export function startServer(session: string): boolean {
  hostedCommit('herdr startServer');
  if (sessionState(session) !== 'absent') return false;
  let env: NodeJS.ProcessEnv;
  try {
    env = seatServerEnv(process.env, homedir());
  } catch {
    // No safe environment can be built: a server started with an empty or forge-bearing PATH
    // would hand the seat the fallback the shim exists to close. The caller says it did not start.
    return false;
  }
  const args = session === 'default' ? ['server'] : ['--session', session, 'server'];
  try {
    const child = spawn('herdr', args, { env, detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// Starts the server of a session the terminal host lists as stopped (a machine restart left it
// down), detached, in the same clean environment as `startServer`. The server restores the
// session's saved panes. Refuses unless the session reads stopped: never a second server for a
// running session, and never a session that does not exist. The check is the awaited session
// list (bounded, abortable), read immediately before the spawn: the daemon's loop never blocks
// on it. 'not-stopped' when the session is absent or running; 'unread' when herdr did not answer.
// The caller holds the session's run lock for the whole call (the observation below is the one
// taken under it). After the awaited session list, with nothing awaited before the spawn:
// `proveNow` (the caller's proof), a synchronous look at the session's own socket (only proven
// absence goes on), then `reserve` (the caller's durable in-flight record, written before the
// spawn: false refuses). `spawned` gets the child's pid and start time as soon as it exists, so a
// daemon that dies at any point still leaves a record that blocks a second server. A server not
// up within the bound returns 'failed' with that child; its caller must not spawn another while
// it lives.
export type StoppedServerStart =
  | { kind: 'started' | 'not-stopped' | 'unread' | 'refused' }
  | { kind: 'failed'; child?: { pid: number; start: number | null } };
export type StoppedServerHooks = {
  proveNow?: () => boolean;
  reserve?: () => boolean;
  spawned?: (child: { pid: number; start: number | null }) => void;
};
export async function startStoppedServer(
  session: string,
  options: HerdrReadOptions = {},
  hooks: StoppedServerHooks = {},
  startOf: (pid: number) => number | null = () => null,
): Promise<StoppedServerStart> {
  hostedCommit('herdr startStoppedServer');
  if (session === '') return { kind: 'not-stopped' };
  const sessions = await sessionListAsync(options);
  if (sessions === null) return { kind: 'unread' };
  const found = sessions.find((one) => one.name === session);
  if (found === undefined || found.running) return { kind: 'not-stopped' };
  // From here to the spawn nothing is awaited.
  if (hooks.proveNow !== undefined && !hooks.proveNow()) return { kind: 'refused' };
  const answers = sessionAnswersNow(session);
  if (answers === 'answers') return { kind: 'not-stopped' };
  if (answers === 'unknown') return { kind: 'unread' };
  let env: NodeJS.ProcessEnv;
  try {
    env = seatServerEnv(process.env, homedir());
  } catch {
    return { kind: 'failed' };
  }
  const args = session === 'default' ? ['server'] : ['--session', session, 'server'];
  if (hooks.reserve !== undefined && !hooks.reserve()) return { kind: 'refused' };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn('herdr', args, { env, detached: true, stdio: 'ignore' });
  } catch {
    return { kind: 'failed' };
  }
  if (child.pid !== undefined) hooks.spawned?.({ pid: child.pid, start: startOf(child.pid) });
  // The spawn's own outcome is awaited (an error event is handled, never left unhandled), then
  // the session must read running within the bound: only then is the server up.
  const spawned = await new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
  if (!spawned || child.pid === undefined) return { kind: 'failed' };
  const pid = child.pid;
  const until = Date.now() + (options.timeoutMs ?? 15_000);
  while (Date.now() < until) {
    if (options.signal?.aborted === true) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
    const now = await sessionListAsync(options);
    if (now?.find((one) => one.name === session)?.running === true) return { kind: 'started' };
  }
  return { kind: 'failed', child: { pid, start: startOf(pid) } };
}

// Sets a workspace's label, which herdr draws as sidebar line 1. `herdr workspace rename --help`
// names the two arguments and no flags. False when herdr doesn't answer or reports an error.
export function workspaceRename(workspace: string, label: string, session?: string): boolean {
  hostedCommit('herdr workspaceRename');
  const out = capture(['workspace', 'rename', workspace, label], session);
  if (out === null) return false;
  const body = parsed(out);
  return body === null || !isHerdrError(body);
}

export function workspaceCreate(
  cwd: string,
  label: string,
  session?: string,
): { pane: string; workspace: string } | null {
  hostedCommit('herdr workspaceCreate');
  const result = resultOf(['workspace', 'create', '--cwd', cwd, '--label', label, '--no-focus'], session) as {
    root_pane?: { pane_id?: unknown };
    workspace?: { workspace_id?: unknown };
  } | null;
  const pane = result?.root_pane?.pane_id;
  const workspace = result?.workspace?.workspace_id;
  if (typeof pane !== 'string' || typeof workspace !== 'string') return null;
  return { pane, workspace };
}

// Types a command into a pane and sends it. For a seat's launch, at a shell. An exit into an
// agent is `typeText` and then `pressEnter`, and only after the screen was read as idle again.
/** How long a launch waits for a new pane's shell to reach its prompt. */
export const PANE_RUN_PROMPT_WAIT_MS = 15_000;
const PANE_RUN_RETRY_MS = 250;

function blockFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether herdr refused the line only because the pane's shell has not reached its prompt yet:
 *  the terminal is still in canonical mode, which takes at most 1024 bytes a line (herdr 0.9.5:
 *  `pane_send_failed`, "…canonical mode with a 1024-byte limit; wait for the shell prompt and
 *  retry"). Measured 2026-11-12: a launch typed ~100 ms after its workspace was made hit this
 *  with a 1105-byte first line; the same pane took a 8000-byte line once its shell was up. */
function waitsForPrompt(said: string): boolean {
  return said.includes('pane_send_failed') && said.includes('canonical mode');
}

/** `once`: the line is offered a single time. A pane a CLI ran in before was proven at an empty prompt
 *  right before this send; offered again later, the line could follow a person's text there. */
export function paneRun(pane: string, command: string, session?: string, once = false): boolean {
  hostedCommit('herdr paneRun');
  const deadline = Date.now() + PANE_RUN_PROMPT_WAIT_MS;
  for (;;) {
    let out: string | null;
    let refused = '';
    if (customCapture) {
      out = customCapture(['pane', 'run', pane, command], session);
    } else {
      try {
        out = traceChildStep('terminal-host pane run', () => captureExec([...(session ? ['--session', session] : []), 'pane', 'run', pane, command]));
      } catch (error) {
        const e = error as { stderr?: unknown; stdout?: unknown };
        refused = `${String(e.stderr ?? '')}${String(e.stdout ?? '')}`;
        out = null;
      }
    }
    if (out !== null) {
      const body = parsed(out);
      if (body === null || !isHerdrError(body)) return true;
      refused = out;
    }
    // The shell is still starting: the same line is offered again once it is at its prompt.
    if (once || !waitsForPrompt(refused) || Date.now() >= deadline) return false;
    blockFor(PANE_RUN_RETRY_MS);
  }
}

// The id team reports a pane's display_agent under. Herdr 0.7.1 requires `--source`; nothing
// else in this tree is a source id (`pane read --source visible` is the screen, not this).
export const DISPLAY_AGENT_SOURCE = 'team';

// Sets the pane's display_agent (sidebar line 2). Herdr 0.7.1, scratch session title-help-b1:
// `pane report-metadata --help` exits 2 with `missing required --source`. The flags used here
// are the ones `herdr pane --help` names for this call: `--source` and `--display-agent`.
// Herdr 0.9.5 added `--ttl-ms`: a display line reported once lapses when its TTL does, so
// callers pass one (capped below) and the chores pass re-reports before it runs out.
export const SIDEBAR_TTL_CAP_MS = 86_400_000;

// A TTL above the cap is not sent: herdr answers `invalid_metadata_ttl` one above it (probed
// 2026-11-04, scratch session). The policy layer clamps before this, and the adapter still
// refuses what the host would refuse.
export function reportDisplayAgent(pane: string, text: string, session?: string, ttlMs?: number): boolean {
  hostedCommit('herdr reportDisplayAgent');
  if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > SIDEBAR_TTL_CAP_MS)) {
    return false;
  }
  const args = ['pane', 'report-metadata', pane, '--source', DISPLAY_AGENT_SOURCE, '--display-agent', text];
  if (ttlMs !== undefined) args.push('--ttl-ms', String(ttlMs));
  const out = capture(args, session);
  if (out === null) return false;
  const body = parsed(out);
  return body === null || !isHerdrError(body);
}

/** Display-only report with the same TTL and response checks as the synchronous adapter.
 * execText uses SIGKILL at the existing child-read deadline; no synchronous exit wait. */
export async function reportDisplayAgentAsync(
  pane: string, text: string, session: string, ttlMs: number,
  options: HerdrReadOptions = {},
): Promise<boolean> {
  hostedCommit('herdr reportDisplayAgentAsync');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > SIDEBAR_TTL_CAP_MS) return false;
  const args = ['pane', 'report-metadata', pane, '--source', DISPLAY_AGENT_SOURCE, '--display-agent', text, '--ttl-ms', String(ttlMs)];
  try {
    const out = await traceChildStep('terminal-host pane report-metadata', () => customCapture !== null
      ? customCapture(args, session)
      : execText('herdr', ['--session', session, ...args], options));
    if (out === null) return false;
    const body = parsed(out);
    return body === null || !isHerdrError(body);
  } catch { return false; }
}

// ── The sidebar layout keys team owns in the host's config ──────────────────────────────────
//
// Two keys, one edit: the sidebar table's `rows` assignment — and `row_gap` only when
// `workspace.sidebar.row_gap` is set — and the `[ui]` key `status_indicators`, owned at its
// assignment line because `[ui]` is a table the owner fills with other keys. The marker sits on
// the sidebar table's header and on the indicators line. Every other line in the sidebar table,
// marked or not, stays byte-for-byte, and the write is validated through the host and rolled
// back from bytes held in memory before the rename.

/** The closed token vocabulary the sidebar layout accepts (probed 2026-11-04, herdr 0.9.5). */
export const SIDEBAR_TOKENS = ['state_icon', 'machine', 'workspace', 'tab', 'state_text', 'agent'] as const;

/** Today's layout: the release default for `workspace.sidebar.rows`. */
export const DEFAULT_SIDEBAR_ROWS: readonly (readonly string[])[] = [
  ['state_icon', 'machine', 'workspace', 'tab'],
  ['state_text', 'agent'],
];

/** The status-indicator vocabulary the host enforces: `config check` on any other word answers
 *  `unknown variant ... expected 'dots' or 'symbols'` (probed 2026-11-04, scratch HOME). */
export const STATUS_INDICATOR_VALUES = ['dots', 'symbols'] as const;

/** The trailing comment that marks what team owns: the sidebar table's header, and the
 *  `status_indicators` assignment line inside `[ui]`. */
export const SIDEBAR_BLOCK_MARKER = '# managed by team';

const SIDEBAR_TABLE = 'ui.sidebar.agents';
const UI_TABLE = 'ui';

/** The config file (poison-file-probed 2026-11-04): XDG — `$XDG_CONFIG_HOME/herdr/config.toml`,
 *  else `~/.config/herdr/config.toml`. */
export function hostConfigPath(home: string = homedir()): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, '.config');
  return join(base, 'herdr', 'config.toml');
}

// A table header line: `[name]` with, at most, a trailing comment. A value line can also start
// with `[` — a multiline array's continuation — but carries quotes, commas or spaces inside the
// brackets, which a plain table name never does. A commented line never matches: it starts with
// `#`, not `[`. (A table name with quoted segments would read as content, not a header; the
// host's own check then refuses the result and the write rolls back.)
type HeaderLine = { name: string; comment: string | null };

function headerOf(line: string): HeaderLine | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const close = trimmed.indexOf(']');
  if (close < 0) return null;
  const name = trimmed.slice(1, close);
  if (name.length === 0 || /[\[\]"',\s]/.test(name)) return null;
  const rest = trimmed.slice(close + 1).trim();
  if (rest !== '' && !rest.startsWith('#')) return null;
  return { name, comment: rest === '' ? null : rest };
}

// An uncommented `key =` line between from (inclusive) and until (exclusive), by the anchored
// pattern the pretrust splice already uses: `# key = ...` trims to a `#` and cannot match.
function assignmentAt(lines: string[], from: number, until: number, key: string): number {
  const pattern = new RegExp(`^${key}\\s*=`);
  for (let index = from; index < until; index++) {
    if (pattern.test((lines[index] ?? '').trim())) return index;
  }
  return -1;
}

// An uncommented dotted `a.b = ` line anywhere in the file: the same key written without its
// table. Splicing a table in beside it would define the key twice, so it is refused.
function dottedKeyAt(lines: string[], key: string): number {
  const pattern = new RegExp(`^${key.replace(/\./g, '\\.')}\\s*=`);
  for (let index = 0; index < lines.length; index++) {
    if (pattern.test((lines[index] ?? '').trim())) return index;
  }
  return -1;
}

// The table's span: from its header to the next header line, ending at the last non-blank line
// before it — trailing blank lines belong to the file, not the table.
function tableSpan(lines: string[], headerAt: number): { start: number; end: number } {
  let next = lines.length;
  for (let index = headerAt + 1; index < lines.length; index++) {
    if (headerOf(lines[index] ?? '') !== null) {
      next = index;
      break;
    }
  }
  let end = headerAt;
  while (end + 1 < next && (lines[end + 1] ?? '').trim() !== '') end++;
  return { start: headerAt, end };
}

// Where an assignment's value ends: balanced brackets from the `=`, within the table's span.
// Null when the brackets never close or the value opens an inline table: that value is not ours
// to bound, and the write refuses it for the owner to edit by hand. (Bracket characters inside
// quoted strings would miscount; the host's own check refuses a misdelimited result and the
// write rolls back, so the worst case is a refused edit, never a silent corruption.)
function valueSpan(lines: string[], at: number, until: number): { start: number; end: number } | null {
  const first = (lines[at] ?? '').trim();
  const remainder = first.slice(first.indexOf('=') + 1).trim();
  if (remainder.startsWith('{')) return null;
  if (!remainder.startsWith('[')) return { start: at, end: at };
  let depth = 0;
  for (let index = at; index < until; index++) {
    const line = index === at ? remainder : (lines[index] ?? '').trim();
    for (const ch of line) {
      if (ch === '[') depth++;
      else if (ch === ']') depth--;
    }
    if (depth <= 0) return { start: at, end: index };
  }
  return null;
}

// Appends a table at end-of-file. A file that ends mid-line gets one blank line before the
// table; a file that already ends with a newline reuses that trailing element as the
// separation; and a file with blank lines of its own at the end keeps them as they stand.
// (A text ending `x\n` splits with one trailing `''` that already reads as the blank line —
// pushing another would double it.)
function appendLines(lines: string[], added: readonly string[]): void {
  if (lines.length === 0) {
    lines.push(...added, '');
    return;
  }
  let blanks = 0;
  while (blanks < lines.length && lines[lines.length - 1 - blanks] === '') blanks++;
  if (blanks === lines.length) {
    lines.length = 0;
    lines.push(...added, '');
    return;
  }
  if (blanks === 0) lines.push('', ...added, '');
  else lines.push(...added, '');
}

/** The pure splice: the sidebar table's `rows` assignment and the marked `[ui]` key, one pass.
 *  A table without the marker is adopted — the header gains the marker and `rows` is spliced in
 *  place. A table that already carries the marker keeps that header byte-for-byte and the same
 *  splice replaces only `rows`. `rowGap`, when given, is written the same way, after `rows`;
 *  when omitted, an existing `row_gap` line is left untouched. Anchors match uncommented lines
 *  only, and every line that is not the spliced assignment stays byte-for-byte; a splice that
 *  changes nothing reads back equal (`changed: false`). */
export type SidebarSplice =
  | { ok: true; text: string; changed: boolean }
  | { ok: false; reason: string };

/** Replaces `key`'s assignment inside the table at `tableAt`, or inserts `valueLine`. `rows`
 *  lands just under the header; `row_gap` lands just after the rows value. A value whose
 *  brackets never close, or that opens an inline table, is refused and nothing is kept. */
function placeAssignment(lines: string[], tableAt: number, key: string, valueLine: string, after: 'header' | 'rows'): string | null {
  const span = tableSpan(lines, tableAt);
  const at = assignmentAt(lines, span.start + 1, span.end + 1, key);
  if (at >= 0) {
    const spanned = valueSpan(lines, at, span.end + 1);
    if (spanned === null) return `the ${key} value cannot be bounded; edit it by hand`;
    lines.splice(spanned.start, spanned.end - spanned.start + 1, valueLine);
    return null;
  }
  let insertAt = tableAt + 1;
  if (after === 'rows') {
    const rowsAt = assignmentAt(lines, span.start + 1, span.end + 1, 'rows');
    if (rowsAt >= 0) {
      const rowsSpan = valueSpan(lines, rowsAt, span.end + 1);
      insertAt = (rowsSpan === null ? rowsAt : rowsSpan.end) + 1;
    }
  }
  lines.splice(insertAt, 0, valueLine);
  return null;
}

export function spliceSidebarRows(
  text: string,
  rows: readonly (readonly string[])[],
  indicators: string,
  rowGap?: number,
): SidebarSplice {
  const rowsValue = `[${rows.map((row) => `[${row.map(tomlString).join(', ')}]`).join(', ')}]`;
  const rowsLine = `rows = ${rowsValue}`;
  const gapLine = rowGap === undefined ? null : `row_gap = ${String(rowGap)}`;
  const tableLines = (): string[] => {
    const block = [`[${SIDEBAR_TABLE}] ${SIDEBAR_BLOCK_MARKER}`, rowsLine];
    if (gapLine !== null) block.push(gapLine);
    return block;
  };
  const uiLine = `status_indicators = ${tomlString(indicators)} ${SIDEBAR_BLOCK_MARKER}`;
  const lines = text === '' ? [] : text.split('\n');

  // The anchors are located before anything moves, and both dotted refusals are settled before
  // a single line is appended: a splice that refuses never rewrote the text it was handed.
  const tableAt = lines.findIndex((line) => headerOf(line)?.name === SIDEBAR_TABLE);
  const uiAt = lines.findIndex((line) => headerOf(line)?.name === UI_TABLE);
  if (tableAt < 0) {
    const dotted = dottedKeyAt(lines, 'ui.sidebar.agents.rows');
    if (dotted >= 0) {
      return { ok: false, reason: `the sidebar rows key is set as a dotted key at line ${String(dotted + 1)}; edit it by hand` };
    }
  }
  if (uiAt < 0) {
    const dotted = dottedKeyAt(lines, 'ui.status_indicators');
    if (dotted >= 0) {
      return { ok: false, reason: `the status indicators key is set as a dotted key at line ${String(dotted + 1)}; edit it by hand` };
    }
  }

  const placeRows = (tableAtNow: number): string | null => {
    const rowsReason = placeAssignment(lines, tableAtNow, 'rows', rowsLine, 'header');
    if (rowsReason !== null) return rowsReason;
    if (gapLine === null) return null;
    return placeAssignment(lines, tableAtNow, 'row_gap', gapLine, 'rows');
  };

  if (tableAt < 0 && uiAt < 0) {
    // Both keys are appended in one pass, one blank line between the two tables.
    appendLines(lines, [...tableLines(), '', `[${UI_TABLE}]`, uiLine]);
  } else {
    // The sidebar table. A marked header stays as it was written; an unmarked one gains the marker.
    if (tableAt < 0) {
      appendLines(lines, tableLines());
    } else {
      const header = headerOf(lines[tableAt] ?? '') as HeaderLine;
      const marked = header.comment !== null && header.comment.includes(SIDEBAR_BLOCK_MARKER);
      if (!marked) lines[tableAt] = `[${SIDEBAR_TABLE}] ${SIDEBAR_BLOCK_MARKER}`;
      const placed = placeRows(tableAt);
      if (placed !== null) return { ok: false, reason: placed };
    }

    // The status indicators, in the shared [ui] table — its anchor is found again here,
    // because the sidebar work above may have shifted every line below it.
    const uiNow = lines.findIndex((line) => headerOf(line)?.name === UI_TABLE);
    if (uiNow < 0) {
      appendLines(lines, [`[${UI_TABLE}]`, uiLine]);
    } else {
      const span = tableSpan(lines, uiNow);
      const at = assignmentAt(lines, span.start + 1, span.end + 1, 'status_indicators');
      if (at >= 0) {
        lines[at] = uiLine;
      } else {
        lines.splice(uiNow + 1, 0, uiLine);
      }
    }
  }

  const next = lines.join('\n');
  return { ok: true, text: next, changed: next !== text };
}

/** The exact marked TOML block that sets both sidebar keys in the terminal host's config,
 *  printed by `team check` when `workspace.sidebar.manage` is false. */
export function renderSidebarTomlBlock(
  rows: readonly (readonly string[])[],
  indicators: string,
  rowGap?: number,
): string {
  const rowsValue = `[${rows.map((row) => `[${row.map(tomlString).join(', ')}]`).join(', ')}]`;
  const table = [`[${SIDEBAR_TABLE}] ${SIDEBAR_BLOCK_MARKER}`, `rows = ${rowsValue}`];
  if (rowGap !== undefined) table.push(`row_gap = ${String(rowGap)}`);
  return [
    ...table,
    '',
    `[${UI_TABLE}]`,
    `status_indicators = ${tomlString(indicators)} ${SIDEBAR_BLOCK_MARKER}`,
  ].join('\n');
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== null) {
      if (quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlQuotedString(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) return null;
  const inner = trimmed.slice(1, -1);
  if (quote === "'") return inner.includes("'") ? null : inner;
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '"') return null;
    if (ch === '\\') {
      i++;
      if (i >= inner.length) return null;
      const esc = inner[i];
      if (esc === '"' || esc === '\\') out += esc;
      else if (esc === 'n') out += '\n';
      else if (esc === 't') out += '\t';
      else if (esc === 'r') out += '\r';
      else out += esc;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseSidebarRowsLiteral(raw: string): string[][] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const rows: string[][] = [];
  let current: string[] | null = null;
  let depth = 0;
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (/\s|,/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '[') {
      depth++;
      if (depth === 2) {
        current = [];
      } else if (depth > 2) {
        return null;
      }
      i++;
      continue;
    }
    if (ch === ']') {
      if (depth === 2) {
        if (current === null) return null;
        rows.push(current);
        current = null;
        depth = 1;
        i++;
        continue;
      }
      if (depth === 1) {
        depth = 0;
        i++;
        while (i < trimmed.length && /\s/.test(trimmed[i]!)) i++;
        return i === trimmed.length ? rows : null;
      }
      return null;
    }
    if (depth === 2 && (ch === '"' || ch === "'")) {
      const quote = ch;
      let end = i + 1;
      while (end < trimmed.length) {
        if (quote === '"' && trimmed[end] === '\\') {
          end += 2;
          continue;
        }
        if (trimmed[end] === quote) break;
        end++;
      }
      if (end >= trimmed.length) return null;
      const token = parseTomlQuotedString(trimmed.slice(i, end + 1));
      if (token === null || current === null) return null;
      current.push(token);
      i = end + 1;
      continue;
    }
    return null;
  }
  return null;
}

export type SidebarConfigReading = {
  rows: string[][] | null;
  indicators: string | null;
  /** The table's `row_gap` when it is a whole number from 0 up; null when the line is absent or not that. */
  rowGap: number | null;
  /** True when `rows` has at least one row containing the `'agent'` token. */
  hasAgentToken: boolean;
};

/** Reads the sidebar rows template and status-indicator word back from the terminal host's
 *  config text. Commented headers and commented assignments are ignored, matching `spliceSidebarRows`. */
export function readSidebarConfig(text: string): SidebarConfigReading {
  const lines = text === '' ? [] : text.split('\n');
  let rows: string[][] | null = null;
  const tableAt = lines.findIndex((line) => headerOf(line)?.name === SIDEBAR_TABLE);
  let rowsAt = -1;
  let rowsUntil = lines.length;
  if (tableAt >= 0) {
    const span = tableSpan(lines, tableAt);
    rowsUntil = span.end + 1;
    rowsAt = assignmentAt(lines, span.start + 1, rowsUntil, 'rows');
  } else {
    rowsAt = dottedKeyAt(lines, 'ui.sidebar.agents.rows');
  }
  if (rowsAt >= 0) {
    const spanned = valueSpan(lines, rowsAt, rowsUntil);
    if (spanned !== null) {
      const chunks: string[] = [];
      for (let index = spanned.start; index <= spanned.end; index++) {
        const stripped = stripTomlComment(lines[index] ?? '');
        if (index === spanned.start) {
          const eq = stripped.indexOf('=');
          chunks.push(eq >= 0 ? stripped.slice(eq + 1) : stripped);
        } else {
          chunks.push(stripped);
        }
      }
      rows = parseSidebarRowsLiteral(chunks.join('\n'));
    }
  }

  let indicators: string | null = null;
  const uiAt = lines.findIndex((line) => headerOf(line)?.name === UI_TABLE);
  const indAt =
    uiAt >= 0
      ? assignmentAt(lines, uiAt + 1, tableSpan(lines, uiAt).end + 1, 'status_indicators')
      : dottedKeyAt(lines, 'ui.status_indicators');
  if (indAt >= 0) {
    const stripped = stripTomlComment(lines[indAt] ?? '');
    const eq = stripped.indexOf('=');
    if (eq >= 0) {
      indicators = parseTomlQuotedString(stripped.slice(eq + 1));
    }
  }

  let rowGap: number | null = null;
  if (tableAt >= 0) {
    const gapAt = assignmentAt(lines, tableAt + 1, rowsUntil, 'row_gap');
    if (gapAt >= 0) {
      const stripped = stripTomlComment(lines[gapAt] ?? '');
      const eq = stripped.indexOf('=');
      const raw = eq >= 0 ? stripped.slice(eq + 1).trim() : '';
      if (/^(0|[1-9][0-9]*)$/.test(raw)) rowGap = Number(raw);
    }
  }

  const hasAgentToken = rows !== null && rows.some((row) => row.includes('agent'));
  return { rows, indicators, rowGap, hasAgentToken };
}

/** `herdr config check` (probed 2026-11-04): exit 0 with `config: ok` on a file the host
 *  accepts, exit 1 with `config: issues found` and the diagnostics in the text otherwise. A
 *  timeout, or an answer with no text at all, is a failure too. */
export function hostConfigCheck(): { ok: boolean; text: string } {
  let out = '';
  try {
    out = captureExec(['config', 'check']);
  } catch (error) {
    const thrown = error as { stdout?: unknown; message?: unknown };
    const printed = [thrown.stdout, thrown.message]
      .filter((part): part is string => typeof part === 'string' && part !== '')
      .join('\n');
    return { ok: false, text: printed.trim() || 'config check did not answer' };
  }
  return { ok: true, text: out.trim() };
}

/** `server reload-config` is session-scoped: each session runs its own server behind its own
 *  socket, so the reload reaches only the session it names (measured live 2026-11-04).
 *  `status: applied` with no diagnostics is the only applied answer; diagnostics, a non-zero
 *  exit, invalid JSON or a timeout are a refusal whose text the caller names. */
export type ConfigReload = { applied: boolean; text: string };

export function reloadConfig(session: string): ConfigReload {
  hostedCommit('herdr reloadConfig');
  let result: unknown;
  try {
    result = run(['server', 'reload-config'], session);
  } catch (error) {
    return { applied: false, text: error instanceof Error ? error.message : String(error) };
  }
  if (result === null || typeof result !== 'object') return { applied: false, text: 'reload-config did not answer' };
  const diagnostics = (result as { diagnostics?: unknown }).diagnostics;
  const applied =
    (result as { status?: unknown }).status === 'applied' &&
    (!Array.isArray(diagnostics) || diagnostics.length === 0);
  return { applied, text: applied ? 'applied' : JSON.stringify(result) };
}

// The atomic replace the config edit lands through: an exclusive private temporary in the
// config's own folder, every byte written and synced, then renamed over the original — the
// writeForgeShim shape at the mode the owner's file already had (0600 on create). The rename
// unlinks the original's inode, so the caller holds the prior bytes in memory before this runs.
function replaceConfigAtomic(file: string, text: string, mode: number): void {
  const folder = dirname(file);
  mkdirSync(folder, { recursive: true });
  const temp = join(folder, `.${basename(file)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  let handle: number | null = null;
  try {
    handle = openSync(temp, 'wx', 0o600);
    writeFileSync(handle, text);
    fchmodSync(handle, mode);
    fsyncSync(handle);
    closeSync(handle);
    handle = null;
    renameSync(temp, file);
  } finally {
    if (handle !== null) {
      try {
        closeSync(handle);
      } catch {
        // the descriptor is already gone
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // renamed away, or never made
    }
  }
}

function isAbsent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === 'ENOENT';
}

/** What one apply of the sidebar layout did. `unchanged` still reloads the sessions it was
 *  given: the file already reads equal, but a session that never reloaded since an older file
 *  holds the older layout in memory. `failed` names the sessions whose reload refused — the
 *  edit stands (a restore cannot un-reload the sessions that applied); check names them and
 *  `--repair` retries. A `refused` edit either wrote nothing (`restored: 'untouched'`), restored
 *  the prior bytes (`restored: true`), or replaced the file and could not restore the prior bytes
 *  (`restored: false`). */
export type SidebarApply =
  | { kind: 'unchanged'; reloaded: string[]; failed: { session: string; text: string }[] }
  | { kind: 'applied'; reloaded: string[]; failed: { session: string; text: string }[] }
  | { kind: 'refused'; reason: string; restored: boolean | 'untouched' };

/** The host calls the apply makes, injectable for tests. */
export type SidebarApplyDeps = {
  checkConfig: () => { ok: boolean; text: string };
  reload: (session: string) => ConfigReload;
};

/** Applies the sidebar layout to the terminal host's config: back up, splice both keys in one
 *  pass, validate through the host, roll back from the bytes held in memory, then reload each
 *  given session (the caller passes running sessions only — a session that is not running
 *  reads the config when it starts). The rolling backup beside the config
 *  (`config.toml.team-backup`, one deep, 0600, never through a link) holds the exact pre-edit
 *  bytes for the owner to diff or restore by hand. */
export function applySidebarLayout(
  home: string,
  rows: readonly (readonly string[])[],
  indicators: string,
  sessions: readonly string[],
  deps: SidebarApplyDeps,
  rowGap?: number,
): SidebarApply {
  hostedCommit('herdr applySidebarLayout');
  const file = hostConfigPath(home);
  const reloads = (): { reloaded: string[]; failed: { session: string; text: string }[] } => {
    const reloaded: string[] = [];
    const failed: { session: string; text: string }[] = [];
    for (const session of sessions) {
      const outcome = deps.reload(session);
      if (outcome.applied) reloaded.push(session);
      else failed.push({ session, text: outcome.text });
    }
    return { reloaded, failed };
  };

  let priorText: string | null;
  let mode = 0o600;
  try {
    assertNoLink(file, home);
    try {
      priorText = readFileSync(file, 'utf8');
      mode = statSync(file).mode & 0o777;
    } catch (error) {
      if (!isAbsent(error)) throw error;
      priorText = null;
    }
  } catch (error) {
    return { kind: 'refused', reason: error instanceof Error ? error.message : String(error), restored: 'untouched' };
  }

  const spliced = spliceSidebarRows(priorText ?? '', rows, indicators, rowGap);
  if (!spliced.ok) return { kind: 'refused', reason: spliced.reason, restored: 'untouched' };
  if (!spliced.changed) {
    const { reloaded, failed } = reloads();
    return { kind: 'unchanged', reloaded, failed };
  }

  try {
    if (priorText !== null) writePrivate(`${file}.team-backup`, priorText, home);
    replaceConfigAtomic(file, spliced.text, mode);
  } catch (error) {
    // The replace is atomic: a throw here is before the rename, so the config still holds the
    // prior bytes (or is still absent) and nothing needs restoring.
    return { kind: 'refused', reason: error instanceof Error ? error.message : String(error), restored: 'untouched' };
  }

  const check = deps.checkConfig();
  if (!check.ok) {
    let restored = true;
    try {
      if (priorText === null) unlinkSync(file);
      else replaceConfigAtomic(file, priorText, mode);
    } catch {
      restored = false;
    }
    return { kind: 'refused', reason: check.text, restored };
  }
  const { reloaded, failed } = reloads();
  return { kind: 'applied', reloaded, failed };
}

// A rename is true only when herdr lists the name on that pane. The list is read first, so a
// pane that already carries the name is not renamed again; the call's own answer must then be
// the success envelope (`{id, result}`, herdr api schema protocol 22), and the name must be in
// the list read after it. Herdr 0.9.5 refuses a name on a pane with no effective agent
// (`AgentRenameError::NotAgent`) and on one whose managed launch is pending; an unparseable
// answer or an envelope without a result is a failure, never a success. The pane's label is
// never read as its name: `pane rename` sets a sidebar label, not `AgentInfo.name`.
/**
 * Declares the pane an agent of `agent` to herdr, idle, under the `team` source. herdr 0.7.x no
 * longer detects some CLIs on its own (the jules TUI: `agent rename` answered `agent_not_found`
 * on a pane whose foreground process was `jules`, 2026-11-16); after this report the same pane
 * was listed as `jules`, `idle`, and `agent rename` named it. Display and naming only: nothing
 * is typed into the pane.
 */
export function reportAgentPresent(pane: string, agent: string, session?: string): boolean {
  hostedCommit('herdr reportAgentPresent');
  const out = capture(['pane', 'report-agent', '--source', 'team', '--agent', agent, '--state', 'idle', pane], session);
  if (out === null) return false;
  const body = parsed(out);
  if (body !== null && typeof body === 'object' && !Array.isArray(body) && isHerdrError(body)) return false;
  return true;
}

/** Attach a shell-only receipt to the native provider's saved session. */
export function reportRestoreHandoff(pane: string, agent: string, source: string, conversation: string, receipt: string, session?: string): boolean {
  hostedCommit('herdr reportRestoreHandoff');
  const seq = String(BigInt(Date.now()) * 1_000_000n + 999_999n);
  const out = capture([
    'pane', 'report-agent-session', pane, '--source', source, '--agent', agent, '--seq', seq,
    '--session-start-source', 'resume', '--agent-session-id', conversation, '--',
    'sh', '-c', 'test "$HERDR_PANE_ID" = "$1" || exit 1; if test -e "$2" || test -L "$2"; then touch -h "$2"; else (umask 077; set -C; : > "$2"); fi',
    'teamcli-handoff', pane, receipt,
  ], session);
  return out !== null && !isHerdrError(parsed(out));
}

export type AgentRenameResult = { ok: true } | { ok: false; code?: string; message?: string };

function renameCall(pane: string, word: string, session: string | undefined): AgentRenameResult {
  hostedCommit('herdr agentRename');
  const out = capture(['agent', 'rename', pane, word], session, true);
  const body = out === null ? null : parsed(out);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false };
  if (isHerdrError(body)) {
    const error = body.error as { code?: unknown; message?: unknown } | null | undefined;
    return {
      ok: false,
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
      ...(typeof error?.message === 'string' ? { message: error.message } : {}),
    };
  }
  return { ok: 'result' in body };
}

export function agentRenameResult(pane: string, name: string, session?: string): AgentRenameResult {
  const named = (listed: HerdrAgent[] | null): boolean =>
    listed?.some((agent) => agent.pane === pane && agent.name === name) === true;
  evictHerdrAgentList(session);
  if (named(agentList(session))) return { ok: true };
  const result = renameCall(pane, name, session);
  if (!result.ok) return result;
  evictHerdrAgentList(session);
  return { ok: named(agentList(session)) };
}

export function agentRename(pane: string, name: string, session?: string): boolean {
  return agentRenameResult(pane, name, session).ok;
}

/** Callers prove the old pane's shell before asking to release its exact name. */
export function clearAgentName(pane: string, name: string, session?: string): boolean {
  evictHerdrAgentList(session);
  const before = agentList(session);
  if (before?.filter((agent) => agent.name === name).length !== 1
    || !before.some((agent) => agent.pane === pane && agent.name === name)) return false;
  if (!renameCall(pane, '--clear', session).ok) return false;
  evictHerdrAgentList(session);
  return agentList(session)?.every((agent) => agent.pane !== pane || agent.name !== name) === true;
}

// Brings an agent's pane to the owner's attention and changes nothing in it: no key, no text.
// Captured on herdr 0.7.1 in a scratch session: `agent focus` on a pane holding typed, unsent
// text left the pane's text exactly as it was and only moved the focus (see the result of the
// slice that added this call). False when herdr doesn't list the target or the call failed.
export function focusAgent(target: string, session?: string): boolean {
  hostedCommit('herdr focusAgent');
  const out = capture(['agent', 'focus', target], session);
  if (out === null) return false;
  const body = parsed(out);
  return body === null || !isHerdrError(body);
}

export function workspaceClose(workspace: string, session?: string): boolean {
  hostedCommit('herdr workspaceClose');
  // The CLI processes in front of the workspace's shells, read before the close: a CLI that
  // ignores the hangup outlives its pane as an orphan (seen 2026-11-13: four Codex processes
  // reparented to launchd after restarts, one holding a seat's conversation so the relaunched
  // seat could not open it).
  const owned = (workspacePanes(workspace, session) ?? []).flatMap((pane) => paneProcesses(pane, session)?.foreground ?? []);
  const out = capture(['workspace', 'close', workspace], session);
  if (out === null) return false;
  const body = parsed(out);
  const closed = body !== null && !isHerdrError(body);
  if (closed && owned.length > 0) {
    endOrphans(owned, parentPidOf, (pid) => process.kill(pid, 'SIGTERM'), sleepSync, orphanReapers());
  }
  return closed;
}

/** Ends the processes this close owned that outlived it: each pid read in front of the closed
 *  pane's shell and now reparented to pid 1, or to a reaper the daemon recorded at its start
 *  (`reapers`: the service manager that starts this user's processes, src/orphan-reaper.ts). A
 *  pid that exited, or that still has any other parent, is left alone. Waits up to two seconds
 *  for the hangup to work first. Returns the pids ended. */
export function endOrphans(
  owned: readonly number[],
  parentOf: (pid: number) => number | null,
  end: (pid: number) => void,
  sleep: (ms: number) => void,
  reapers: readonly number[] = [],
): number[] {
  hostedCommit('herdr endOrphans');
  let left = [...new Set(owned)];
  for (let waited = 0; waited < 2_000 && left.length > 0; waited += 250) {
    sleep(250);
    left = left.filter((pid) => parentOf(pid) !== null);
  }
  const ended: number[] = [];
  for (const pid of left) {
    const parent = parentOf(pid);
    if (parent !== 1 && (parent === null || !reapers.includes(parent))) continue;
    try {
      end(pid);
      ended.push(pid);
    } catch {
      // Gone between the read and the signal, or not ours to signal: nothing to end.
    }
  }
  return ended;
}

/** A live process's parent pid, or null when it has exited. Reads `ps -o ppid=` only. */
function parentPidOf(pid: number): number | null {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const parent = Number(out);
    return out === '' || !Number.isInteger(parent) ? null : parent;
  } catch {
    return null;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Stops a session, which herdr keeps listed as stopped.
export function sessionStop(name: string): boolean {
  hostedCommit('herdr sessionStop');
  const out = capture(['session', 'stop', name]);
  if (out === null) return false;
  return sessionStopped(out, name);
}

// Herdr 0.7.1's answer when `session stop` worked, captured on a scratch session: stdout is
// `stopped session <name>` and one newline, exit 0, and `session list` keeps it with running false.
export function sessionStopped(stdout: string, name: string): boolean {
  return stdout === `stopped session ${name}\n`;
}

// Clears a stopped session. `down` deletes the session it has itself just stopped, once herdr
// lists it stopped. `up` deletes a stopped session this team's state records, then starts it.
// A delete while the session is still running is refused by herdr and returns false.
export function sessionDelete(name: string): boolean {
  hostedCommit('herdr sessionDelete');
  const out = capture(['session', 'delete', name]);
  if (out === null) return false;
  return sessionCleared(out, name);
}

// Herdr 0.7.1's answer when `session delete` worked, captured on a scratch session: stdout is
// exactly `deleted session <name>` and one newline, exit 0, and `session list` no longer has it.
// A clear is that whole string for the name that was asked. Anything else, including any JSON
// body, is not a clear. A session that is still running exits 1 with a JSON error on stderr and
// empty stdout, so `capture` returns null and this is not asked.
export function sessionCleared(stdout: string, name: string): boolean {
  return stdout === `deleted session ${name}\n`;
}

// The process call behind paneRead, injectable for tests: it returns the call's stdout and
// throws when herdr refuses an option or the call times out. The real one shells out.
export type PaneExec = (args: string[]) => string;
// The styled read goes over the host's socket when the CLI's own socket is certain
// (src/herdr-direct.ts): the same text, without a process start per read. An error answer throws
// as the CLI's exit does; any other miss starts the CLI.
const shellPaneExec: PaneExec = (args) => measureSyncRead(() => {
  const session = args[0] === '--session' ? args[1] : undefined;
  const limit = syncReadTimeout(SYNC_READ_LIMIT_MS);
  const started = Date.now();
  const direct = herdrDirect(session === undefined ? args : args.slice(2), session, limit);
  const text = (direct?.result as { read?: { text?: unknown } } | undefined)?.read?.text;
  if (typeof text === 'string') return text;
  const remaining = fallbackBudgetMs(limit, Date.now() - started);
  if (remaining === null) throw new HerdrDirectTimeout();
  return traceBeatWork('terminal-host pane read (sync)', () => execFileSync('herdr', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: remaining }));
});
let paneExec: PaneExec = shellPaneExec;

/** Swaps the process call paneRead makes; null restores the real one. */
export function setPaneExec(exec: PaneExec | null): void {
  paneExec = exec ?? shellPaneExec;
}

// The live-bottom window `status` and the watch both read: one value, so a report and the watch
// can't classify different windows of the same pane.
export const PANE_WINDOW = 14;

// The live bottom of a pane, or null. `session` undefined reaches the caller's own server.
// The lines keep their ANSI styling, CRLF folded to LF: a greyed suggestion and typed text
// read the same as plain text, and only their styling tells them apart, so the readers that
// want plain text strip it (`stripSgr`). An herdr without the `--format` option refuses the
// styled call and is read by the exact call main makes today — no flag at all — where
// unstyled text can never read as dim and the placeholder list alone decides. A herdr that
// hangs is not asked twice: one timeout reads null.
function paneReadArgs(pane: string, lines: number, session?: string): string[] {
  // Scratch 0.9.5 measurement: at scroll offset 80, visible/40 returned history rows 126-165;
  // recent/40 kept the current empty composer. Reading never resets the person's scroll.
  return [...(session ? ['--session', session] : []), 'pane', 'read', pane, '--source', 'recent', '--lines', String(lines)];
}

export function paneRead(pane: string, lines: number, session?: string): string | null {
  const full = paneReadArgs(pane, lines, session);
  let styled: string;
  try {
    styled = paneExec([...full, '--format', 'ansi']);
  } catch (error) {
    if (!(error instanceof Error)) return null;
    // execFileSync reports its own timeout as an Error with code ETIMEDOUT — signal SIGTERM,
    // status null, and no killed field. Observed under Bun, from a run, not from memory.
    if ((error as { code?: unknown }).code === 'ETIMEDOUT') return null;
    try {
      return paneExec(full);
    } catch {
      return null;
    }
  }
  return styled.replace(/\r\n/g, '\n').replace(/\r$/, '');
}

/**
 * The same read, awaited. The fallback to an herdr without `--format` is made only on a refusal:
 * a child the timeout killed or the loop's stop aborted is not asked twice, the same rule the
 * synchronous read makes for its own timeout.
 */
export async function paneReadAsync(
  pane: string,
  lines: number,
  session: string | undefined,
  options: HerdrReadOptions = {},
): Promise<string | null> {
  const full = paneReadArgs(pane, lines, session);
  try {
    return foldPaneLines(await execText('herdr', [...full, '--format', 'ansi'], options));
  } catch (error) {
    if (wasKilled(error) || wasAborted(error)) return null;
    try {
      return foldPaneLines(await execText('herdr', full, options));
    } catch {
      return null;
    }
  }
}

function foldPaneLines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r$/, '');
}

// The words to type for a herdr command, for a repair line.
export function herdrCommand(session: string | undefined, ...args: string[]): string {
  return ['herdr', ...(session && session !== 'default' ? ['--session', session] : []), ...args].join(' ');
}

// The two functions that type. Their callers have just seen the pane at an empty idle prompt,
// look at it again between the text and the Enter, and type nothing anywhere else.
export function typeText(pane: string, text: string, session?: string): boolean {
  hostedCommit('herdr typeText');
  try {
    inChildSlot(() => execFileSync('herdr', [...(session ? ['--session', session] : []), 'pane', 'send-text', pane, text], { stdio: 'ignore', timeout: 10_000 }));
    return true;
  } catch {
    return false;
  }
}

/** The `send-keys` name of the Enter that submits. Text goes out with `send-text` and no
 *  Return of its own. herdr 0.9.5 (`herdr --version`, `herdr --skill` on 2026-11-04) names
 *  this logical Enter; `pane run` queues the text and Enter together, which presses while
 *  the line is still drawing. */
export const SUBMIT_ENTER = 'enter';

export async function typeTextAsync(
  pane: string,
  text: string,
  session?: string,
  options: HerdrReadOptions = {},
): Promise<boolean> {
  hostedCommit('herdr typeTextAsync');
  try {
    await execText(
      'herdr',
      [...(session ? ['--session', session] : []), 'pane', 'send-text', pane, text],
      { timeoutMs: 10_000, ...options },
    );
    return true;
  } catch {
    return false;
  }
}

export function pressEnter(pane: string, session?: string): boolean {
  hostedCommit('herdr pressEnter');
  return sendKey(pane, SUBMIT_ENTER, session);
}

/** One `herdr agent prompt`: the line is submitted by herdr, not typed into the pane and not
 *  followed by Enter. False when herdr did not take it. */
export async function agentPromptAsync(
  pane: string,
  line: string,
  session?: string,
  options: HerdrReadOptions = {},
): Promise<boolean> {
  hostedCommit('herdr agentPromptAsync');
  try {
    await execText(
      'herdr',
      [...(session ? ['--session', session] : []), 'agent', 'prompt', pane, line],
      { timeoutMs: 10_000, ...options },
    );
    return true;
  } catch {
    return false;
  }
}

export async function pressEnterAsync(
  pane: string,
  session?: string,
  options: HerdrReadOptions = {},
): Promise<boolean> {
  hostedCommit('herdr pressEnterAsync');
  return sendKeyAsync(pane, 'enter', session, options);
}

/** One key, by the name `herdr pane send-keys` takes. The same call `pressEnter` uses. */
export function sendKey(pane: string, key: string, session?: string): boolean {
  hostedCommit('herdr sendKey');
  try {
    inChildSlot(() => execFileSync('herdr', [...(session ? ['--session', session] : []), 'pane', 'send-keys', pane, key], { stdio: 'ignore', timeout: 10_000 }));
    return true;
  } catch {
    return false;
  }
}

export async function sendKeyAsync(
  pane: string,
  key: string,
  session?: string,
  options: HerdrReadOptions = {},
): Promise<boolean> {
  hostedCommit('herdr sendKeyAsync');
  try {
    await execText(
      'herdr',
      [...(session ? ['--session', session] : []), 'pane', 'send-keys', pane, key],
      { timeoutMs: 10_000, ...options },
    );
    return true;
  } catch {
    return false;
  }
}

// The status herdr reports for one pane's agent, or null.
export function agentStatus(pane: string, session?: string): string | null {
  return agentList(session)?.find((agent) => agent.pane === pane)?.status ?? null;
}

/** The same read, awaited: the child is killed at `timeoutMs` or at the loop's stop. */
export async function agentStatusAsync(
  pane: string,
  session: string | undefined,
  options: HerdrReadOptions = {},
): Promise<string | null> {
  return (await agentListAsync(session, options))?.find((agent) => agent.pane === pane)?.status ?? null;
}

export type HerdrAgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

export const HERDR_AGENT_STATUSES: readonly HerdrAgentStatus[] = [
  'idle',
  'working',
  'blocked',
  'done',
  'unknown',
];

export function isHerdrAgentStatus(value: unknown): value is HerdrAgentStatus {
  return (
    value === 'idle'
    || value === 'working'
    || value === 'blocked'
    || value === 'done'
    || value === 'unknown'
  );
}

export type HerdrWaitOutcome =
  | {
      outcome: 'changed';
      status: HerdrAgentStatus;
      pane: string;
      workspace?: string;
      agent?: string;
    }
  | { outcome: 'timeout' }
  | { outcome: 'error'; message: string };

export type HerdrWaitExec = (
  args: string[],
  signal?: AbortSignal,
  options?: ChildOptions,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

const shellWaitExec: HerdrWaitExec = async (args, signal, options) => {
  try {
    const stdout = await execText('herdr', args, { ...options, signal });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    if (signal?.aborted || wasAborted(error) || wasKilled(error)) {
      return { code: null, stdout: '', stderr: 'timed out waiting for agent status change' };
    }
    return { code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
      stderr: typeof failure.stderr === 'string' && failure.stderr !== '' ? failure.stderr : String(error) };
  }
};

let waitExec: HerdrWaitExec = shellWaitExec;

/** Swaps the async process runner `waitAgentStatus` uses; null restores the real `herdr` spawn. */
export function setHerdrWaitExec(exec: HerdrWaitExec | null): void {
  waitExec = exec ?? shellWaitExec;
}

/** Parses one `herdr agent wait` exit and output into a structured wait outcome.
 *  Probed against herdr 0.9.5 (`herdr wait agent-status`, the 0.7.1 form, is gone there):
 *  - match exits 0 and prints `{"result":{"agent":{"pane_id":"...","workspace_id":"...","agent_status":"done",...}}}`
 *    (0.7.1 printed the same fields under `data`, and both are read)
 *  - timeout exits 1 and prints `timed out waiting for agent status` (0.7.1 added ` change`)
 *  - invalid pane / unreachable daemon exits non-zero with a JSON error envelope or message. */
export function parseWaitAgentStatusOutput(
  code: number | null,
  stdout: string,
  stderr: string,
  fallbackPane: string,
  requestedStatus: HerdrAgentStatus,
): HerdrWaitOutcome {
  const trimmedOut = stdout.trim();
  const trimmedErr = stderr.trim();
  const combined = `${trimmedOut}\n${trimmedErr}`.toLowerCase();
  if (code !== 0 && combined.includes('timed out waiting for agent status')) {
    return { outcome: 'timeout' };
  }
  if (code === 0) {
    if (trimmedOut !== '') {
      try {
        type WaitData = { pane_id?: unknown; workspace_id?: unknown; agent_status?: unknown; agent?: unknown };
        const body = JSON.parse(trimmedOut) as HerdrEnvelope & { event?: unknown; data?: WaitData; result?: { agent?: WaitData } };
        if (isHerdrError(body)) {
          return { outcome: 'error', message: trimmedOut };
        }
        const data = body.data ?? body.result?.agent;
        const rawStatus = data?.agent_status;
        const status = isHerdrAgentStatus(rawStatus) ? rawStatus : requestedStatus;
        const pane = typeof data?.pane_id === 'string' && data.pane_id !== ''
          ? data.pane_id
          : fallbackPane;
        const workspace = typeof data?.workspace_id === 'string' && data.workspace_id !== ''
          ? data.workspace_id
          : undefined;
        const agent = typeof data?.agent === 'string' && data.agent !== ''
          ? data.agent
          : undefined;
        return {
          outcome: 'changed',
          status,
          pane,
          ...(workspace !== undefined ? { workspace } : {}),
          ...(agent !== undefined ? { agent } : {}),
        };
      } catch {
        return { outcome: 'error', message: `invalid json from herdr wait agent-status: ${trimmedOut}` };
      }
    }
    return { outcome: 'changed', status: requestedStatus, pane: fallbackPane };
  }
  return {
    outcome: 'error',
    message: trimmedErr || trimmedOut || 'herdr wait agent-status failed',
  };
}

/** Waits for `pane`'s agent status in `herdr` to reach `status` (or any of them) within `timeoutMs`.
 *  Read-only: never types or sends a key into any pane. */
export async function waitAgentStatus(
  pane: string,
  status: HerdrAgentStatus | readonly HerdrAgentStatus[],
  timeoutMs = 30_000,
  session?: string,
  signal?: AbortSignal,
): Promise<HerdrWaitOutcome> {
  const statuses = typeof status === 'string' ? [status] : status;
  const args = [
    ...(session && session !== 'default' ? ['--session', session] : []),
    'agent',
    'wait',
    pane,
    ...statuses.flatMap((one) => ['--until', one]),
    '--timeout',
    String(Math.max(1, Math.round(timeoutMs))),
  ];
  try {
    const { code, stdout, stderr } = await waitExec(args, signal, { timeoutMs: Math.max(1, Math.round(timeoutMs)), longPoll: true });
    return parseWaitAgentStatusOutput(code, stdout, stderr, pane, statuses[0]!);
  } catch (error) {
    return {
      outcome: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// The herdr versions this version of `team` was run with.
export const HERDR_TESTED = { from: '0.7.1', to: '0.9.5' };

// What `herdr --version` prints, without the name, or null when herdr can't be run.
export function herdrVersion(): string | null {
  try {
    const out = inChildSlot(() => execFileSync('herdr', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }));
    return out.trim().replace(/^herdr\s+/, '') || null;
  } catch {
    return null;
  }
}

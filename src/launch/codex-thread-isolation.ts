// Per-seat Codex thread isolation: seat-owned allowlist store under `<runtimeDir(home)>/codex/<key>/`
// (0700 dir, 0600 threads.json, outside Git) and pure WebSocket JSON-RPC relay filter/gate.
//
// Credentials stay untouched in the owner's existing store (`codex app-server` keeps its default
// `CODEX_HOME`); this module never reads, copies, or symlinks `~/.codex` or any credential file.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { runtimeDir, machineConfigDir } from '../daemon/paths.ts';
import { openSync, unlinkSync, fchmodSync, renameSync, writeSync } from '../host/guarded-fs.ts';
import { makeOneFolder, octalMode, OWN_FOLDER_MODE, systemFolderOps, tightenOwnFolder } from '../own-folder.ts';

export const CODEX_FOREIGN_THREAD_ERROR_CODE = -32001 as const;
export const CODEX_FOREIGN_THREAD_ERROR_MESSAGE = 'thread is not owned by this seat' as const;

type ThreadsRecord = {
  version: 1;
  threads: string[];
};

export type AllowlistRead =
  | { ok: true; threads: Set<string> }
  | { ok: false; why: string };

export type RelayAction = {
  toUpstream: string[];
  toClient: string[];
};

export type CodexThreadRelayFilter = {
  onClientFrame(frame: string): RelayAction;
  onUpstreamFrame(frame: string): RelayAction;
};

function physical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function outsideGit(path: string): void {
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    if (lstatSync(join(ancestor, '.git'), { throwIfNoEntry: false }) !== undefined) {
      throw new Error('the seat Codex state folder would be inside a Git checkout');
    }
    if (dirname(ancestor) === ancestor) return;
  }
}

/** Deterministic per-seat Codex state directory under TeamCLI's runtime home (`0700`, outside Git). */
export function seatCodexStateDir(home: string, root: string, session: string, seat: string): string {
  const account = physical(home);
  const checkout = physical(root);
  const key = createHash('sha256').update(JSON.stringify([checkout, session, seat])).digest('hex').slice(0, 20);
  return join(runtimeDir(account), 'codex', key);
}

/** Path to a seat's private `threads.json` allowlist (`0600` inside its `0700` state directory). */
export function seatCodexThreadsFile(home: string, root: string, session: string, seat: string): string {
  return join(seatCodexStateDir(home, root, session, seat), 'threads.json');
}

function ensurePrivateDir(path: string, requireOwnMode: boolean): void {
  const uid = process.getuid?.();
  let st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) {
    makeOneFolder(path, OWN_FOLDER_MODE, systemFolderOps);
    st = lstatSync(path);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`${path} is not a real directory`);
  }
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`${path} belongs to uid ${String(st.uid)}, not uid ${String(uid)}`);
  }
  const mode = st.mode & 0o777;
  if ((mode & 0o022) !== 0) {
    throw new Error(`${path} has group/world write bits (${octalMode(st.mode)})`);
  }
  if (requireOwnMode && (mode & 0o077) !== 0) {
    tightenOwnFolder(path, 0o077, systemFolderOps);
    const after = lstatSync(path);
    if ((after.mode & 0o077) !== 0) {
      throw new Error(`${path} could not be tightened to 0700`);
    }
  }
}

/** Creates and proves `<runtimeDir(home)>/codex/<key>` (`0700`, owner-only, non-symlink, outside Git). */
export function prepareSeatCodexStateDir(home: string, root: string, session: string, seat: string): string {
  const account = physical(home);
  const dir = seatCodexStateDir(account, root, session, seat);
  outsideGit(dir);
  const configDir = join(account, '.config');
  const teamDir = machineConfigDir(account);
  const rtDir = runtimeDir(account);
  const codexRoot = join(rtDir, 'codex');
  ensurePrivateDir(configDir, false);
  ensurePrivateDir(teamDir, false);
  ensurePrivateDir(rtDir, true);
  ensurePrivateDir(codexRoot, true);
  ensurePrivateDir(dir, true);
  return dir;
}

/** Strict fail-closed reader for a seat's `threads.json` allowlist (plain file, owner-only `0600`). */
export function readSeatThreadAllowlist(file: string): AllowlistRead {
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, why: 'threads allowlist is not a regular file' };
    }
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) {
      return { ok: false, why: 'threads allowlist does not belong to this account' };
    }
    if ((st.mode & 0o077) !== 0) {
      return { ok: false, why: 'threads allowlist is accessible to group or other accounts' };
    }
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<ThreadsRecord>;
    if (
      typeof parsed !== 'object'
      || parsed === null
      || parsed.version !== 1
      || !Array.isArray(parsed.threads)
      || !parsed.threads.every((item) => typeof item === 'string' && item.trim() !== '')
    ) {
      return { ok: false, why: 'threads allowlist has an invalid schema' };
    }
    return { ok: true, threads: new Set(parsed.threads) };
  } catch (error) {
    return { ok: false, why: error instanceof Error ? error.message : 'threads allowlist could not be read' };
  }
}

function writeThreadsFileAtomic(file: string, threads: readonly string[]): void {
  const dir = dirname(file);
  const dirStat = lstatSync(dir);
  const uid = process.getuid?.();
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()
    || (uid !== undefined && dirStat.uid !== uid)
    || (dirStat.mode & 0o077) !== 0) {
    throw new Error('seat Codex state directory failed ownership/privacy proof');
  }
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('threads allowlist path is not a regular file');
  }
  const payload: ThreadsRecord = { version: 1, threads: [...threads] };
  const temp = join(dir, `.${basename(file)}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(temp, 'wx', 0o600);
    fchmodSync(fd, 0o600);
    writeSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
    closeSync(fd);
    fd = null;
    renameSync(temp, file);
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    try { unlinkSync(temp); } catch { /* already renamed or absent */ }
  }
}

/** Prepares the seat's `0700` state folder and atomically records allowed thread IDs in `0600` `threads.json`. */
export function recordSeatAllowedThreads(
  home: string,
  root: string,
  session: string,
  seat: string,
  threadIds: readonly string[],
): string {
  const dir = prepareSeatCodexStateDir(home, root, session, seat);
  const file = join(dir, 'threads.json');
  const ordered: string[] = [];
  const seen = new Set<string>();
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing !== undefined) {
    const read = readSeatThreadAllowlist(file);
    if (!read.ok) throw new Error(read.why);
    for (const id of read.threads) {
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
  }
  for (const raw of threadIds) {
    const id = raw.trim();
    if (id !== '' && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  writeThreadsFileAtomic(file, ordered);
  return file;
}

/** Appends a newly created/forked thread ID to an existing, proven `threads.json` allowlist. */
export function appendAllowedThreadToFile(file: string, threadId: string): boolean {
  const id = threadId.trim();
  if (id === '') return false;
  const read = readSeatThreadAllowlist(file);
  if (!read.ok) return false;
  if (read.threads.has(id)) return true;
  try {
    writeThreadsFileAtomic(file, [...read.threads, id]);
    return true;
  } catch {
    return false;
  }
}

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

type PendingList = {
  clientId: string | number | null;
  hasJsonRpc: boolean;
  baseParams: Record<string, unknown>;
  requestedLimit: number | undefined;
  collected: unknown[];
  seenIds: Set<string>;
  pagesFetched: number;
};

function idKey(id: string | number | null | undefined): string | null {
  if (typeof id === 'string') return `s:${id}`;
  if (typeof id === 'number') return `n:${String(id)}`;
  return null;
}

function threadIdFromParams(method: string, params: Record<string, unknown> | undefined): string | null {
  if (!params || typeof params !== 'object') return null;
  if (typeof params.threadId === 'string' && params.threadId.trim() !== '') return params.threadId;
  if (typeof params.thread_id === 'string' && params.thread_id.trim() !== '') return params.thread_id;
  if (method.startsWith('thread/') && typeof params.id === 'string' && params.id.trim() !== '') return params.id;
  const nested = params.thread;
  if (typeof nested === 'object' && nested !== null && typeof (nested as { id?: unknown }).id === 'string') {
    const id = (nested as { id: string }).id;
    if (id.trim() !== '') return id;
  }
  return null;
}

function isThreadScopedMethod(method: string, params: Record<string, unknown> | undefined): boolean {
  if (method === 'thread/start' || method === 'thread/list' || method === 'thread/loaded/list') return false;
  if (method.startsWith('thread/') || method.startsWith('turn/')) return true;
  return params !== undefined && (typeof params.threadId === 'string' || typeof params.thread_id === 'string');
}

function createdThreadIdFromResult(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const r = result as Record<string, unknown>;
  const thread = r.thread;
  if (typeof thread === 'object' && thread !== null && typeof (thread as { id?: unknown }).id === 'string') {
    const id = (thread as { id: string }).id.trim();
    if (id !== '') return id;
  }
  if (typeof r.threadId === 'string' && r.threadId.trim() !== '') return r.threadId.trim();
  if (typeof r.id === 'string' && r.id.trim() !== '') return r.id.trim();
  return null;
}

function itemThreadId(item: unknown): string | null {
  if (typeof item === 'string' && item.trim() !== '') return item;
  if (typeof item !== 'object' || item === null) return null;
  const rec = item as Record<string, unknown>;
  if (typeof rec.id === 'string' && rec.id.trim() !== '') return rec.id;
  if (typeof rec.threadId === 'string' && rec.threadId.trim() !== '') return rec.threadId;
  return null;
}

function envelope(hasJsonRpc: boolean, body: Record<string, unknown>): string {
  return JSON.stringify(hasJsonRpc ? { jsonrpc: '2.0', ...body } : body);
}

/**
 * Stateful per-connection JSON-RPC relay filter enforcing per-seat Codex thread isolation:
 * - Filters `thread/list` responses down to the seat's `threads.json` allowlist, following
 *   `nextCursor` pagination internally so the seat's own threads are found even behind foreign ones.
 * - Filters `thread/loaded/list` responses down to the seat's allowlist.
 * - Refuses any client request targeting a foreign or unknown `threadId` with `-32001` across all
 *   `thread/*` and `turn/*` methods, never forwarding it upstream.
 * - Appends new thread IDs minted by `thread/start` and owned `thread/fork` to `threads.json`.
 * - Drops upstream notifications targeting foreign threads.
 */
export function createCodexThreadRelayFilter(options: {
  threadsFile: string;
  maxListPages?: number;
}): CodexThreadRelayFilter {
  const { threadsFile } = options;
  const maxListPages = options.maxListPages ?? 50;
  let internalSeq = 0;
  const pendingLists = new Map<string, PendingList>();
  const pendingLoadedLists = new Set<string>();
  const pendingThreadCreates = new Set<string>();

  const onClientFrame = (frame: string): RelayAction => {
    let msg: JsonRpcMessage;
    try {
      const parsed = JSON.parse(frame);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { toUpstream: [frame], toClient: [] };
      }
      msg = parsed as JsonRpcMessage;
    } catch {
      return { toUpstream: [frame], toClient: [] };
    }

    const method = typeof msg.method === 'string' ? msg.method : undefined;
    if (method === undefined) return { toUpstream: [frame], toClient: [] };

    const hasJsonRpc = msg.jsonrpc === '2.0';
    const hasId = msg.id !== undefined;
    const params = typeof msg.params === 'object' && msg.params !== null && !Array.isArray(msg.params)
      ? msg.params
      : undefined;

    if (method === 'thread/list') {
      const allow = readSeatThreadAllowlist(threadsFile);
      if (!allow.ok) {
        return {
          toUpstream: [],
          toClient: hasId ? [envelope(hasJsonRpc, { id: msg.id, result: { data: [], nextCursor: null } })] : [],
        };
      }
      const internalId = `__teamcli_thread_list_${String(++internalSeq)}`;
      const baseParams: Record<string, unknown> = params ? { ...params } : {};
      const requestedLimit = typeof baseParams.limit === 'number' && Number.isFinite(baseParams.limit) && baseParams.limit > 0
        ? Math.floor(baseParams.limit)
        : undefined;
      pendingLists.set(internalId, {
        clientId: msg.id ?? null,
        hasJsonRpc,
        baseParams,
        requestedLimit,
        collected: [],
        seenIds: new Set(),
        pagesFetched: 0,
      });
      return {
        toUpstream: [envelope(hasJsonRpc, { id: internalId, method: 'thread/list', params: baseParams })],
        toClient: [],
      };
    }

    if (method === 'thread/loaded/list') {
      const allow = readSeatThreadAllowlist(threadsFile);
      if (!allow.ok) {
        return {
          toUpstream: [],
          toClient: hasId ? [envelope(hasJsonRpc, { id: msg.id, result: { data: [], nextCursor: null } })] : [],
        };
      }
      const key = idKey(msg.id);
      if (key !== null) pendingLoadedLists.add(key);
      return { toUpstream: [frame], toClient: [] };
    }

    if (method === 'thread/start') {
      const key = idKey(msg.id);
      if (key !== null) pendingThreadCreates.add(key);
      return { toUpstream: [frame], toClient: [] };
    }

    if (isThreadScopedMethod(method, params)) {
      const targetId = threadIdFromParams(method, params);
      const allow = readSeatThreadAllowlist(threadsFile);
      if (!allow.ok || targetId === null || !allow.threads.has(targetId)) {
        return {
          toUpstream: [],
          toClient: hasId
            ? [envelope(hasJsonRpc, {
                id: msg.id,
                error: { code: CODEX_FOREIGN_THREAD_ERROR_CODE, message: CODEX_FOREIGN_THREAD_ERROR_MESSAGE },
              })]
            : [],
        };
      }
      if (method === 'thread/fork') {
        const key = idKey(msg.id);
        if (key !== null) pendingThreadCreates.add(key);
      }
      return { toUpstream: [frame], toClient: [] };
    }

    return { toUpstream: [frame], toClient: [] };
  };

  const onUpstreamFrame = (frame: string): RelayAction => {
    let msg: JsonRpcMessage;
    try {
      const parsed = JSON.parse(frame);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { toUpstream: [], toClient: [frame] };
      }
      msg = parsed as JsonRpcMessage;
    } catch {
      return { toUpstream: [], toClient: [frame] };
    }

    // Intercept paginated internal `thread/list` replies.
    if (typeof msg.id === 'string' && pendingLists.has(msg.id)) {
      const state = pendingLists.get(msg.id)!;
      pendingLists.delete(msg.id);
      if (msg.error !== undefined && msg.error !== null) {
        return {
          toUpstream: [],
          toClient: [envelope(state.hasJsonRpc, { id: state.clientId, error: msg.error })],
        };
      }
      const allow = readSeatThreadAllowlist(threadsFile);
      if (!allow.ok) {
        return {
          toUpstream: [],
          toClient: [envelope(state.hasJsonRpc, { id: state.clientId, result: { data: [], nextCursor: null } })],
        };
      }
      const resultObj = typeof msg.result === 'object' && msg.result !== null && !Array.isArray(msg.result)
        ? (msg.result as Record<string, unknown>)
        : {};
      const listKey = Array.isArray(resultObj.data) ? 'data'
        : Array.isArray(resultObj.threads) ? 'threads'
        : Array.isArray(resultObj.items) ? 'items'
        : 'data';
      const rows = Array.isArray(resultObj[listKey]) ? (resultObj[listKey] as unknown[]) : [];
      for (const row of rows) {
        const tid = itemThreadId(row);
        if (tid !== null && allow.threads.has(tid) && !state.seenIds.has(tid)) {
          state.seenIds.add(tid);
          state.collected.push(row);
        }
      }
      state.pagesFetched += 1;
      const rawNext = resultObj.nextCursor ?? resultObj.next_cursor;
      const nextCursor = typeof rawNext === 'string' && rawNext !== '' ? rawNext : null;
      const needMore = nextCursor !== null
        && state.pagesFetched < maxListPages
        && (state.requestedLimit === undefined || state.collected.length < state.requestedLimit);
      if (needMore) {
        const nextId = `__teamcli_thread_list_${String(++internalSeq)}`;
        pendingLists.set(nextId, state);
        return {
          toUpstream: [envelope(state.hasJsonRpc, {
            id: nextId,
            method: 'thread/list',
            params: { ...state.baseParams, cursor: nextCursor },
          })],
          toClient: [],
        };
      }
      const reachedLimit = state.requestedLimit !== undefined && state.collected.length >= state.requestedLimit;
      const finalItems = state.requestedLimit !== undefined
        ? state.collected.slice(0, state.requestedLimit)
        : state.collected;
      const outCursor = reachedLimit && nextCursor !== null ? nextCursor : null;
      return {
        toUpstream: [],
        toClient: [envelope(state.hasJsonRpc, {
          id: state.clientId,
          result: { ...resultObj, [listKey]: finalItems, nextCursor: outCursor },
        })],
      };
    }

    const key = idKey(msg.id);

    // Filter `thread/loaded/list` responses.
    if (key !== null && pendingLoadedLists.has(key)) {
      pendingLoadedLists.delete(key);
      if (msg.error !== undefined && msg.error !== null) {
        return { toUpstream: [], toClient: [frame] };
      }
      const allow = readSeatThreadAllowlist(threadsFile);
      const resultObj = typeof msg.result === 'object' && msg.result !== null && !Array.isArray(msg.result)
        ? (msg.result as Record<string, unknown>)
        : {};
      const rows = Array.isArray(resultObj.data) ? (resultObj.data as unknown[]) : [];
      const kept = allow.ok
        ? rows.filter((row) => {
            const tid = itemThreadId(row);
            return tid !== null && allow.threads.has(tid);
          })
        : [];
      return {
        toUpstream: [],
        toClient: [envelope(msg.jsonrpc === '2.0', {
          id: msg.id,
          result: { ...resultObj, data: kept, nextCursor: null },
        })],
      };
    }

    // Record newly created or forked thread IDs before delivering the response to the client.
    if (key !== null && pendingThreadCreates.has(key)) {
      pendingThreadCreates.delete(key);
      if (msg.error === undefined || msg.error === null) {
        const created = createdThreadIdFromResult(msg.result);
        if (created !== null) appendAllowedThreadToFile(threadsFile, created);
      }
      return { toUpstream: [], toClient: [frame] };
    }

    // Drop unsolicited upstream notifications targeting foreign threads.
    if (msg.id === undefined && typeof msg.method === 'string') {
      const params = typeof msg.params === 'object' && msg.params !== null && !Array.isArray(msg.params)
        ? msg.params
        : undefined;
      const noteThreadId = threadIdFromParams(msg.method, params);
      if (noteThreadId !== null) {
        const allow = readSeatThreadAllowlist(threadsFile);
        if (!allow.ok || !allow.threads.has(noteThreadId)) {
          return { toUpstream: [], toClient: [] };
        }
      }
    }

    return { toUpstream: [], toClient: [frame] };
  };

  return { onClientFrame, onUpstreamFrame };
}

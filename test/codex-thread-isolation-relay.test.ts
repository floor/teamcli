import { afterEach, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mintPresenceBinding } from '../src/daemon/presence/contract.ts';
import { startCodexTurnRelay } from '../src/launch/codex-live-effort.ts';
import { endpointSocketOf, processStartOf } from '../src/launch/codex-endpoint.ts';
import {
  CODEX_FOREIGN_THREAD_ERROR_CODE,
  createCodexThreadRelayFilter,
  prepareSeatCodexStateDir,
  readSeatThreadAllowlist,
  recordSeatAllowedThreads,
  seatCodexStateDir,
  seatCodexThreadsFile,
} from '../src/launch/codex-thread-isolation.ts';
import { codexRpcSession } from '../src/launch/codex-thread-release.ts';
import { emptySession, updateState } from '../src/state.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-iso-relay-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(root, { recursive: true });
  return { base, home, root };
}

test('seat allowlist lives under runtimeDir/codex/<key>/threads.json (0700/0600, outside Git, refuses symlinks)', () => {
  const f = fixture();
  const dirA = seatCodexStateDir(f.home, f.root, 'team-a', 'builder-1');
  const dirB = seatCodexStateDir(f.home, f.root, 'team-a', 'builder-2');
  expect(dirA).not.toBe(dirB);
  expect(dirA.startsWith(join(f.home, '.config', 'team', 'runtime', 'codex'))).toBe(true);

  const fileA = recordSeatAllowedThreads(f.home, f.root, 'team-a', 'builder-1', ['thr-own-1', 'thr-own-2']);
  expect(fileA).toBe(seatCodexThreadsFile(f.home, f.root, 'team-a', 'builder-1'));
  expect(lstatSync(dirA).mode & 0o777).toBe(0o700);
  expect(lstatSync(fileA).mode & 0o777).toBe(0o600);

  const read = readSeatThreadAllowlist(fileA);
  expect(read.ok).toBe(true);
  if (read.ok) expect([...read.threads].sort()).toEqual(['thr-own-1', 'thr-own-2']);

  // Symlinked threads.json is refused (fail closed).
  const decoy = join(f.base, 'decoy.json');
  writeFileSync(decoy, JSON.stringify({ version: 1, threads: ['thr-foreign'] }));
  const badFile = join(f.base, 'link.json');
  symlinkSync(decoy, badFile);
  expect(readSeatThreadAllowlist(badFile).ok).toBe(false);

  // World-readable threads.json is refused (fail closed).
  chmodSync(fileA, 0o644);
  expect(readSeatThreadAllowlist(fileA).ok).toBe(false);

  // Inside a Git checkout is refused.
  mkdirSync(join(f.root, '.git'), { recursive: true });
  expect(() => prepareSeatCodexStateDir(f.root, f.root, 'team-a', 'builder-1')).toThrow(/Git checkout/i);
});

test('relay filters thread/list across nextCursor pagination down to seat-owned threads only', () => {
  const f = fixture();
  const threadsFile = recordSeatAllowedThreads(f.home, f.root, 'team-a', 'builder-1', ['thr-own-2', 'thr-own-5']);
  const filter = createCodexThreadRelayFilter({ threadsFile });

  const toUpstream: string[] = [];
  const toClient: string[] = [];
  const deliver = (out: { toUpstream: string[]; toClient: string[] }) => {
    toUpstream.push(...out.toUpstream);
    toClient.push(...out.toClient);
  };

  // Client requests page 1 of thread/list.
  deliver(filter.onClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'thread/list', params: { limit: 10 } })));
  expect(toClient).toHaveLength(0);
  expect(toUpstream).toHaveLength(1);
  const req1 = JSON.parse(toUpstream.shift()!);
  expect(req1.method).toBe('thread/list');

  // Upstream page 1 contains only foreign threads and a nextCursor.
  deliver(filter.onUpstreamFrame(JSON.stringify({
    jsonrpc: '2.0',
    id: req1.id,
    result: {
      data: [{ id: 'thr-foreign-1', title: 'other seat 1' }, { id: 'thr-foreign-2', title: 'other seat 2' }],
      nextCursor: 'cursor-p2',
    },
  })));
  expect(toClient).toHaveLength(0);
  expect(toUpstream).toHaveLength(1);
  const req2 = JSON.parse(toUpstream.shift()!);
  expect(req2.method).toBe('thread/list');
  expect(req2.params.cursor).toBe('cursor-p2');

  // Upstream page 2 contains one owned and one foreign thread, plus nextCursor.
  deliver(filter.onUpstreamFrame(JSON.stringify({
    jsonrpc: '2.0',
    id: req2.id,
    result: {
      data: [{ id: 'thr-own-2', title: 'mine 1' }, { id: 'thr-foreign-3', title: 'other seat 3' }],
      nextCursor: 'cursor-p3',
    },
  })));
  expect(toClient).toHaveLength(0);
  expect(toUpstream).toHaveLength(1);
  const req3 = JSON.parse(toUpstream.shift()!);
  expect(req3.params.cursor).toBe('cursor-p3');

  // Upstream page 3 has the second owned thread and nextCursor: null.
  deliver(filter.onUpstreamFrame(JSON.stringify({
    jsonrpc: '2.0',
    id: req3.id,
    result: {
      data: [{ id: 'thr-foreign-4', title: 'other seat 4' }, { id: 'thr-own-5', title: 'mine 2' }],
      nextCursor: null,
    },
  })));
  expect(toUpstream).toHaveLength(0);
  expect(toClient).toHaveLength(1);
  const reply = JSON.parse(toClient.shift()!);
  expect(reply.id).toBe(7);
  expect(reply.result.data.map((row: { id: string }) => row.id)).toEqual(['thr-own-2', 'thr-own-5']);
  expect(reply.result.nextCursor).toBeNull();
});

test('relay refuses every foreign thread and turn method with -32001 and never forwards upstream', () => {
  const f = fixture();
  const threadsFile = recordSeatAllowedThreads(f.home, f.root, 'team-a', 'builder-1', ['thr-own-1']);
  const filter = createCodexThreadRelayFilter({ threadsFile });

  const methods = [
    'thread/resume',
    'thread/read',
    'thread/fork',
    'thread/archive',
    'thread/unarchive',
    'thread/setName',
    'thread/name/set',
    'thread/compact/start',
    'thread/rollback',
    'thread/metadata/update',
    'thread/inject_items',
    'thread/unsubscribe',
    'thread/delete',
    'turn/start',
    'turn/steer',
    'turn/interrupt',
  ];

  for (const [index, method] of methods.entries()) {
    const out = filter.onClientFrame(JSON.stringify({
      jsonrpc: '2.0',
      id: 100 + index,
      method,
      params: { threadId: 'thr-foreign-99' },
    }));
    expect(out.toUpstream, `${method} must not reach upstream`).toHaveLength(0);
    expect(out.toClient).toHaveLength(1);
    const err = JSON.parse(out.toClient[0]!);
    expect(err.id).toBe(100 + index);
    expect(err.error.code).toBe(CODEX_FOREIGN_THREAD_ERROR_CODE);
    expect(err.error.code).toBe(-32001);
  }

  // Owned thread passes through cleanly.
  const okOut = filter.onClientFrame(JSON.stringify({
    jsonrpc: '2.0',
    id: 200,
    method: 'thread/resume',
    params: { threadId: 'thr-own-1' },
  }));
  expect(okOut.toClient).toHaveLength(0);
  expect(okOut.toUpstream).toHaveLength(1);
});

test('relay records new thread IDs from thread/start and owned thread/fork, filters thread/loaded/list, and drops foreign notifications', () => {
  const f = fixture();
  const threadsFile = recordSeatAllowedThreads(f.home, f.root, 'team-a', 'builder-1', ['thr-own-1']);
  const filter = createCodexThreadRelayFilter({ threadsFile });

  // thread/start creates a new thread and adds it to threads.json.
  const startReq = filter.onClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'thread/start', params: {} }));
  expect(startReq.toUpstream).toHaveLength(1);
  const startRes = filter.onUpstreamFrame(JSON.stringify({ jsonrpc: '2.0', id: 10, result: { thread: { id: 'thr-new-2' } } }));
  expect(startRes.toClient).toHaveLength(1);
  const readAfterStart = readSeatThreadAllowlist(threadsFile);
  expect(readAfterStart.ok && readAfterStart.threads.has('thr-new-2')).toBe(true);

  // Subsequent turn/start on the newly created thread is admitted.
  const turnOnNew = filter.onClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'turn/start', params: { threadId: 'thr-new-2' } }));
  expect(turnOnNew.toUpstream).toHaveLength(1);
  expect(turnOnNew.toClient).toHaveLength(0);

  // Owned thread/fork records the forked thread ID too.
  const forkReq = filter.onClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'thread/fork', params: { threadId: 'thr-own-1' } }));
  expect(forkReq.toUpstream).toHaveLength(1);
  const forkRes = filter.onUpstreamFrame(JSON.stringify({ jsonrpc: '2.0', id: 12, result: { thread: { id: 'thr-fork-3' } } }));
  expect(forkRes.toClient).toHaveLength(1);
  const readAfterFork = readSeatThreadAllowlist(threadsFile);
  expect(readAfterFork.ok && readAfterFork.threads.has('thr-fork-3')).toBe(true);

  // thread/loaded/list strips foreign IDs.
  const loadedReq = filter.onClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'thread/loaded/list', params: {} }));
  expect(loadedReq.toUpstream).toHaveLength(1);
  const loadedRes = filter.onUpstreamFrame(JSON.stringify({
    jsonrpc: '2.0',
    id: 13,
    result: { data: ['thr-foreign-1', 'thr-own-1', 'thr-new-2'], nextCursor: null },
  }));
  expect(JSON.parse(loadedRes.toClient[0]!).result.data).toEqual(['thr-own-1', 'thr-new-2']);

  // Foreign notification is dropped; owned notification passes.
  const foreignNote = filter.onUpstreamFrame(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-foreign-1' } }));
  expect(foreignNote.toClient).toHaveLength(0);
  const ownNote = filter.onUpstreamFrame(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-own-1' } }));
  expect(ownNote.toClient).toHaveLength(1);
});

test('unreadable threads.json fails closed for both thread/list and thread RPCs', () => {
  const f = fixture();
  const missingFile = join(f.base, 'does-not-exist.json');
  const filter = createCodexThreadRelayFilter({ threadsFile: missingFile });

  const resumeOut = filter.onClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/resume', params: { threadId: 'thr-any' } }));
  expect(resumeOut.toUpstream).toHaveLength(0);
  expect(JSON.parse(resumeOut.toClient[0]!).error.code).toBe(-32001);

  const listReq = filter.onClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/list', params: {} }));
  expect(listReq.toUpstream).toHaveLength(0);
  expect(JSON.parse(listReq.toClient[0]!).result).toEqual({ data: [], nextCursor: null });
});

test('real codex-turn-relay-main process filters paginated thread/list and blocks foreign threadId end-to-end over unix socket', async () => {
  const f = fixture();
  const stateDir = join(f.root, '.agents');
  const binding = mintPresenceBinding();
  const sockInfo = endpointSocketOf(stateDir, 'team-a', 'builder-1', binding);
  expect(sockInfo.kind).toBe('ok');
  if (sockInfo.kind !== 'ok') return;
  mkdirSync(join(sockInfo.path, '..'), { recursive: true, mode: 0o700 });
  const upstreamSock = sockInfo.path;
  const upstreamSeen: Array<{ method: string; params?: Record<string, unknown> }> = [];

  const pages: Record<string, { data: Array<{ id: string }>; nextCursor: string | null }> = {
    '': { data: [{ id: 'thr-foreign-1' }], nextCursor: 'p2' },
    p2: { data: [{ id: 'thr-own-1' }, { id: 'thr-foreign-2' }], nextCursor: 'p3' },
    p3: { data: [{ id: 'thr-own-2' }], nextCursor: null },
  };

  const server = Bun.serve({
    unix: upstreamSock,
    fetch(req, srv) {
      if (new URL(req.url).pathname === '/rpc' && srv.upgrade(req)) return;
      return new Response(null, { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        if (msg.method) upstreamSeen.push({ method: msg.method, params: msg.params });
        if (msg.method === 'initialize') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
        } else if (msg.method === 'thread/list') {
          const cursor = typeof msg.params?.cursor === 'string' ? msg.params.cursor : '';
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: pages[cursor] ?? { data: [], nextCursor: null } }));
        } else if (msg.method === 'thread/start') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-created-3' } } }));
        } else if (msg.method === 'thread/resume') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params?.threadId } } }));
        }
      },
    },
  });

  let relayPid: number | undefined;
  try {
    const startedMs = processStartOf(process.pid);
    expect(startedMs).not.toBeNull();
    const url = `unix://${upstreamSock}`;
    updateState(stateDir, (state) => {
      const sess = state.sessions['team-a'] ??= emptySession();
      sess.seats['builder-1'] = {
        stage: 'launched',
        presence_binding: binding,
        codex_endpoint: {
          url,
          binding,
          pid: process.pid,
          started_at: new Date(startedMs!).toISOString(),
          config: [],
        },
      };
    });

    const threadsFile = recordSeatAllowedThreads(f.home, f.root, 'team-a', 'builder-1', ['thr-own-1', 'thr-own-2']);
    const attachUrl = await startCodexTurnRelay({ dir: stateDir, session: 'team-a', seat: 'builder-1' }, url, { threadsFile });
    const expectedRelaySock = `${upstreamSock.slice(0, -'.sock'.length)}.rpcx`;
    expect(attachUrl).toBe(`unix://${expectedRelaySock}`);
    const relaySock = attachUrl!.slice('unix://'.length);

    // 1. thread/list returns ONLY owned threads across all 3 pages.
    const listed = await codexRpcSession(relaySock, [{ method: 'thread/list', params: { limit: 10 } }], 3000);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const reply = listed.replies[0]!;
      expect(reply.ok).toBe(true);
      if (reply.ok) {
        const res = reply.result as { data: Array<{ id: string }>; nextCursor: string | null };
        expect(res.data.map((r) => r.id)).toEqual(['thr-own-1', 'thr-own-2']);
        expect(res.nextCursor).toBeNull();
      }
    }

    // 2. Foreign thread/resume is refused with -32001 and never reaches upstream.
    upstreamSeen.length = 0;
    const denied = await codexRpcSession(relaySock, [{ method: 'thread/resume', params: { threadId: 'thr-foreign-1' } }], 3000);
    expect(denied.ok).toBe(false);
    expect(denied.ok ? '' : denied.why).toContain('thread is not owned by this seat');
    expect(upstreamSeen.some((u) => u.method === 'thread/resume')).toBe(false);

    // 3. thread/start mints thr-created-3, persists it, and subsequent thread/resume succeeds.
    const started = await codexRpcSession(relaySock, [
      { method: 'thread/start', params: {} },
      { method: 'thread/resume', params: { threadId: 'thr-created-3' } },
    ], 3000);
    expect(started.ok).toBe(true);
    const allowAfter = readSeatThreadAllowlist(threadsFile);
    expect(allowAfter.ok && allowAfter.threads.has('thr-created-3')).toBe(true);
  } finally {
    const state = (await import('../src/state.ts')).readState(stateDir);
    relayPid = state.sessions['team-a']?.seats['builder-1']?.codex_turn_relay?.pid;
    if (relayPid !== undefined) {
      try { process.kill(relayPid, 'SIGTERM'); } catch { /* already exited */ }
    }
    server.stop(true);
    try { rmSync(upstreamSock, { force: true }); } catch { /* already gone */ }
    try { rmSync(`${upstreamSock.slice(0, -'.sock'.length)}.rpcx`, { force: true }); } catch { /* already gone */ }
  }
});

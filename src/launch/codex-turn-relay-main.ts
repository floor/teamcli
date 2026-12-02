import { hostedCommit } from '../host/request-scope.ts';
import { readProcessParent } from '../process-parent-adapter.ts';
import { readStateShared, updateState } from '../state.ts';
import { isSocketFile, ownedSocketPath, processStartOf, recordStartMatches } from './codex-endpoint.ts';
import { activeNativeEffort, confirmNativeEffort, relaySocket, withNativeEffort, type NativeEffortRequest } from './codex-live-effort.ts';
import { codexRpcSession } from './codex-thread-release.ts';

type Client = {
  data: Connection;
  send(bytes: string | Uint8Array): number;
  close(code?: number): void;
};
type Connection = {
  upstream?: WebSocket;
  waiting: Array<string | Uint8Array>;
  bytes: number;
  overridden: Map<string | number, NativeEffortRequest>;
};
type Server = { upgrade(request: Request, options: { data: Connection }): boolean; stop(close?: boolean): void };
type Serve = (options: {
  unix: string;
  fetch(request: Request, server: Server): Response | undefined;
  websocket: {
    idleTimeout: number; backpressureLimit: number; maxPayloadLength: number; closeOnBackpressureLimit: boolean;
    open(client: Client): void; message(client: Client, bytes: string | Uint8Array): void; close(client: Client): void;
  };
}) => Server;

const [dir, session, seat, binding] = process.argv.slice(2);
if (!dir || !session || !seat || !binding || process.platform !== 'linux') process.exit(2);
const target = { dir, session, seat };
const stateOf = () => readStateShared(dir).sessions[session]?.seats[seat];
const endpoint = stateOf()?.codex_endpoint;
const born = readProcessParent(process.pid)?.birth;
if (endpoint?.binding !== binding || born === undefined) process.exit(2);
const endpointStart = processStartOf(endpoint.pid);
const endpointBirth = readProcessParent(endpoint.pid)?.birth;
if (endpointStart === null || endpointBirth === undefined || !recordStartMatches(endpoint, endpointStart)) process.exit(2);
const upstreamSocket = ownedSocketPath(dir, session, seat, endpoint)?.path;
const path = relaySocket(endpoint.url);
if (!path || !upstreamSocket) process.exit(2);
const current = (): boolean => {
  try {
    const state = stateOf();
    return state?.presence_binding === binding && state.codex_endpoint?.url === endpoint.url && state.codex_endpoint.pid === endpoint.pid
      && readProcessParent(endpoint.pid)?.birth === endpointBirth && isSocketFile(upstreamSocket);
  } catch { return false; }
};
if (!current() || !(await codexRpcSession(upstreamSocket, [], 700)).ok) process.exit(2);

async function readBack(wanted: NativeEffortRequest): Promise<void> {
  for (let attempt = 0; attempt < 4 && current(); attempt += 1) {
    const result = await codexRpcSession(upstreamSocket!, [{ method: 'thread/resume', params: { threadId: wanted.thread } }], 700);
    const reply = result.ok && result.replies[0];
    if (reply && reply.ok) {
      const observed = reply.result as { thread?: { id?: unknown }; reasoningEffort?: unknown } | null;
      if (observed?.thread?.id !== wanted.thread) return;
      if (observed.reasoningEffort === wanted.effort) confirmNativeEffort(target, wanted);
      return;
    }
    await new Promise<void>((done) => setTimeout(done, 400));
  }
}

const runtime = globalThis as unknown as { Bun: { serve: Serve } };
const send = (client: Client, bytes: string | Uint8Array): void => {
  if (!current()) { client.close(1012); return; }
  const upstream = client.data.upstream;
  if (!upstream || upstream.readyState !== WebSocket.OPEN) { client.close(1011); return; }
  if (typeof bytes === 'string' && bytes.includes('turn/start')) {
    const wanted = activeNativeEffort(target, binding);
    const next = withNativeEffort(bytes, wanted);
    if (next.id !== null && wanted !== null && client.data.overridden.size < 16) {
      client.data.overridden.set(next.id, wanted);
      upstream.send(next.frame);
      return;
    }
  }
  upstream.send(bytes);
};

process.umask(0o077);
hostedCommit('Bun.serve');
const server = runtime.Bun.serve({
  unix: path,
  fetch(request, server) {
    if (new URL(request.url).pathname !== '/rpc' || !current()) return new Response(null, { status: 404 });
    if (server.upgrade(request, { data: { waiting: [], bytes: 0, overridden: new Map() } })) return;
    return new Response(null, { status: 400 });
  },
  websocket: {
    idleTimeout: 0, maxPayloadLength: 16 * 1024 * 1024, backpressureLimit: 16 * 1024 * 1024, closeOnBackpressureLimit: true,
    open(client) {
      const ws = new WebSocket(`ws+unix://${upstreamSocket}:/rpc`);
      client.data.upstream = ws;
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        for (const bytes of client.data.waiting) send(client, bytes);
        client.data.waiting = [];
        client.data.bytes = 0;
      };
      ws.onerror = () => client.close(1011);
      ws.onclose = () => client.close();
      ws.onmessage = ({ data }) => {
        client.send(typeof data === 'string' ? data : new Uint8Array(data));
        if (typeof data !== 'string' || client.data.overridden.size === 0) return;
        try {
          const value = JSON.parse(data);
          const wanted = client.data.overridden.get(value.id);
          if (wanted === undefined) return;
          client.data.overridden.delete(value.id);
          if (value.result?.turn?.id && !value.error) void readBack(wanted).catch(() => {});
        } catch { /* forwarding an unfamiliar message never confirms an effort */ }
      };
    },
    message(client, bytes) {
      if (client.data.upstream?.readyState === WebSocket.CONNECTING) {
        client.data.bytes += Buffer.byteLength(bytes);
        if (client.data.bytes > 256 * 1024) { client.close(1009); return; }
        client.data.waiting.push(bytes);
      } else send(client, bytes);
    },
    close(client) { client.data.upstream?.close(); },
  },
});

const claimed = updateState(dir, (state) => {
  const live = state.sessions[session]?.seats[seat];
  if (live?.presence_binding !== binding || live.codex_endpoint?.url !== endpoint.url) return false;
  live.codex_turn_relay = { binding, pid: process.pid, birth: born };
  return true;
}, { writeWhen: (wrote) => wrote });
const stop = () => { server.stop(true); process.exit(0); };
if (!claimed) stop();
setInterval(() => { if (!current()) stop(); }, 1000).unref();
process.on('SIGTERM', stop);

// TalkyAI's hub, as the daemon sees it: one client on its Unix socket. TalkyAI stores and carries
// every message, between machines too; this module only asks it, and stores nothing. The
// interface is TalkyAI's protocol 0 (its spec/http-v0.md), plus optional connection-bound presence.
import { spawn } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';

export interface HubMessage {
  messageId: string;
  seq: number;
  kind: 'message' | 'notice';
  from: string;
  to: string;
  text: string;
  sentAt: string;
  replyTo?: string;
}

/** What the hub did for one recipient: `push` is `notified`, `in-turn`, `held`, `none`, or for another machine `forwarded` or `queued`. */
export interface Recipient {
  seat: string;
  state: string;
  push: string;
  away?: string | null;
}

export type HubEvent =
  | { type: 'ready' }
  | { type: 'message'; seat: string; messageId: string; from: string; kind: string }
  | { type: 'read'; seat: string; unread: number };

export interface HubCapabilities {
  connection_bound_presence?: boolean;
}

export interface HubHealth {
  protocol: number;
  capabilities?: HubCapabilities;
}

export interface PresenceBinding {
  readonly seat: string;
  readonly epoch: number;
  readonly sessionId: string;
  /** Resolves once the underlying Unix socket closes or errors. */
  readonly closed: Promise<void>;
  /** Destroys the underlying Unix socket immediately (sending EOF to the hub). Idempotent. */
  close(): void;
}

/** Presence words of the hub. A seat's own machine says them. */
export type Presence = 'working' | 'idle' | 'blocked' | 'offline';

export class HubError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** Where the hub of this account lives: TALKYAI_HOME, else ~/.talkyai. */
export const hubHome = (env: Record<string, string | undefined> = process.env): string =>
  env.TALKYAI_HOME ?? join(env.HOME ?? '', '.talkyai');

const CALL_MS = 10_000;
const MAX_STREAM_HEADER_BYTES = 16 * 1024;
const MAX_ERROR_BODY_BYTES = 16 * 1024;

export class Hub {
  readonly socket: string;
  /** The seats this process speaks for. `join` is null for a seat it only borrows. */
  readonly #joined = new Map<string, { epoch: number; join: Record<string, unknown> | null }>();
  /** Presence changes of one seat are ordered by this number within an epoch. */
  #n = 0;

  constructor(home: string) {
    this.socket = join(home, 'hub.sock');
  }

  async #raw(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return fetch(`http://talky${path}`, {
      method, unix: this.socket, signal: signal ?? AbortSignal.timeout(CALL_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    } as RequestInit);
  }

  async #call<T>(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<T> {
    const response = await this.#raw(method, path, body);
    if (response.status === 204) return {} as T;
    const answer = await response.json() as { error?: { code: string; message: string } };
    if (answer.error !== undefined) throw new HubError(answer.error.code, answer.error.message, response.status);
    if (!response.ok) throw new HubError('http_error', `${method} ${path} answered ${response.status}`, response.status);
    return answer as T;
  }

  /** A call made as a seat. An epoch the hub no longer knows is joined again, once. */
  async #as<T>(seat: string, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}): Promise<T> {
    const once = async (): Promise<T> => {
      const epoch = this.#joined.get(seat)?.epoch;
      if (epoch === undefined) throw new HubError('unknown_address', `${seat} has not joined TalkyAI`);
      if (method === 'POST') return this.#call<T>(method, path, { ...body, seat, epoch });
      const query = new URLSearchParams({ ...Object.fromEntries(Object.entries(body).map(([key, value]) => [key, String(value)])), seat, epoch: String(epoch) });
      return this.#call<T>(method, `${path}?${query}`);
    };
    try {
      return await once();
    } catch (error) {
      const known = this.#joined.get(seat);
      if (!(error instanceof HubError) || !['stale_epoch', 'unknown_address'].includes(error.code) || known === undefined) throw error;
      if (known.join === null) await this.borrow(seat);
      else await this.join(seat, known.join);
      return once();
    }
  }

  async health(): Promise<HubHealth | null> {
    try {
      const answer = await this.#call<{ protocol?: number; capabilities?: HubCapabilities }>('GET', '/v0/health');
      if (typeof answer.protocol !== 'number') return null;
      return {
        protocol: answer.protocol,
        ...(answer.capabilities !== undefined ? { capabilities: answer.capabilities } : {}),
      };
    } catch {
      return null;
    }
  }

  async running(): Promise<boolean> {
    return (await this.health())?.protocol === 0;
  }

  /** True when the hub advertises protocol 0 and `capabilities.connection_bound_presence === true`. */
  async supportsBoundPresence(): Promise<boolean> {
    const info = await this.health();
    return info?.protocol === 0 && info.capabilities?.connection_bound_presence === true;
  }

  /** Starts `talky hub` if none answers. False when it cannot: TeamCLI then works without TalkyAI. */
  async start(talky: string, env: Record<string, string>): Promise<boolean> {
    if (await this.running()) return true;
    spawn(talky, ['hub'], { env, stdio: 'ignore', detached: true }).unref();
    for (const end = Date.now() + 5000; Date.now() < end; await Bun.sleep(50)) if (await this.running()) return true;
    return false;
  }

  /** The seats this process has joined, not those it borrows. */
  seats(): string[] {
    return [...this.#joined].flatMap(([seat, held]) => (held.join === null ? [] : [seat]));
  }

  /** The current owned epoch of `seat`, or null if not joined by this process (borrowed seats return null). */
  epochOf(seat: string): number | null {
    const known = this.#joined.get(seat);
    return known !== undefined && known.join !== null ? known.epoch : null;
  }

  /**
   * Speaks for a seat that another process holds, such as a terminal seat joined by its own hook,
   * with the epoch of its row, as `talky send --as` does. False when it has no row.
   */
  async borrow(seat: string): Promise<boolean> {
    const epoch = (await this.who(seat))?.epoch;
    if (typeof epoch !== 'number') return false;
    this.#joined.set(seat, { epoch, join: null });
    return true;
  }

  /** Holds `seat` for this process. Joining again gives a new epoch and keeps the messages. */
  async join(seat: string, info: Record<string, unknown>): Promise<void> {
    const join = { cli: 'teamcli', cliVersion: '1.0', ...info, seat };
    const { epoch } = await this.#call<{ epoch: number }>('POST', '/v0/join', join);
    this.#joined.set(seat, { epoch, join });
  }

  async leave(seat: string): Promise<void> {
    if (!this.#joined.has(seat)) return;
    await this.#as(seat, 'POST', '/v0/leave').catch(() => {});
    this.#joined.delete(seat);
  }

  async send(from: string, message: { messageId: string; to: string; text: string; kind: 'message' | 'notice'; replyTo?: string | null }): Promise<{
    message: HubMessage; recipients: Recipient[]; pendingHubs?: string[];
  }> {
    const { replyTo, ...rest } = message;
    return this.#as(from, 'POST', '/v0/send', { ...rest, ...(replyTo ? { replyTo } : {}) });
  }

  async unread(seat: string): Promise<HubMessage[]> {
    return (await this.#as<{ messages?: HubMessage[] }>(seat, 'GET', '/v0/unread')).messages ?? [];
  }

  async read(seat: string, messageIds: string[]): Promise<void> {
    if (messageIds.length > 0) await this.#as(seat, 'POST', '/v0/receipt', { messageIds, event: 'read' });
  }

  async presence(seat: string, state: Presence, options?: { sessionId?: string }): Promise<void> {
    this.#n += 1;
    const n = this.#n;
    const since = new Date().toISOString();
    if (options?.sessionId !== undefined) {
      // Bound presence writes must stay pinned to the exact bound epoch + session_id (never silently
      // rejoin and replay a stale session_id on a new epoch).
      const known = this.#joined.get(seat);
      if (known === undefined || known.join === null) {
        throw new HubError('unknown_address', `${seat} has not joined TalkyAI`);
      }
      await this.#call('POST', '/v0/presence', {
        seat,
        epoch: known.epoch,
        state,
        since,
        source: 'hook',
        n,
        session_id: options.sessionId,
      });
      return;
    }
    await this.#as(seat, 'POST', '/v0/presence', { state, since, source: 'hook', n });
  }

  /**
   * Opens one dedicated long-lived Unix HTTP/1.1 stream (`GET /v0/presence/stream`) outside Bun's
   * `fetch` connection pool so working-turn bindings never starve RPC calls. Validates an existing
   * owned join, never advances epoch, waits for the immediate `{"type":"bound",...}` NDJSON frame,
   * and keeps the socket open with zero idle timeout and zero periodic reads until closed or EOF.
   */
  async bindPresence(seat: string, sessionId: string, signal?: AbortSignal): Promise<PresenceBinding> {
    const known = this.#joined.get(seat);
    if (known === undefined || known.join === null) {
      throw new HubError('unknown_address', `${seat} is not owned by this process`);
    }
    const epoch = known.epoch;
    if (signal?.aborted) throw new HubError('aborted', `presence bind for ${seat} was aborted`);

    const query = new URLSearchParams({ seat, epoch: String(epoch), session_id: sessionId });
    const reqPath = `/v0/presence/stream?${query}`;
    const requestText = `GET ${reqPath} HTTP/1.1\r\nHost: talky\r\nConnection: close\r\n\r\n`;

    return new Promise<PresenceBinding>((resolveBind, rejectBind) => {
      const socket: Socket = createConnection(this.socket);
      socket.setTimeout(0);

      let settled = false;
      let closedResolved = false;
      let resolveClosed!: () => void;
      const closed = new Promise<void>((r) => { resolveClosed = r; });

      let headersParsed = false;
      let statusCode = 0;
      let isChunked = false;
      let contentLength: number | null = null;
      let errorBytes = 0;
      let rawBuf: Buffer = Buffer.alloc(0);
      const decoder = new TextDecoder();
      let lineBuf = '';
      let errorBody = '';

      const finishClosed = (): void => {
        if (closedResolved) return;
        closedResolved = true;
        resolveClosed();
      };

      const closeSocket = (): void => {
        if (!socket.destroyed) socket.destroy();
      };

      const onAbort = (): void => {
        closeSocket();
        fail(new HubError('aborted', `presence bind for ${seat} was aborted`));
      };

      const clearConnectGuards = (): void => {
        clearTimeout(connectTimer);
      };

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearConnectGuards();
        signal?.removeEventListener('abort', onAbort);
        closeSocket();
        finishClosed();
        rejectBind(error);
      };

      const succeed = (): void => {
        if (settled) return;
        settled = true;
        clearConnectGuards();
        resolveBind({
          seat,
          epoch,
          sessionId,
          closed,
          close: () => {
            signal?.removeEventListener('abort', onAbort);
            closeSocket();
          },
        });
      };

      const connectTimer = setTimeout(() => {
        fail(new HubError('timeout', `presence stream for ${seat} did not confirm bound within ${CALL_MS} ms`));
      }, CALL_MS);
      (connectTimer as { unref?: () => void }).unref?.();

      signal?.addEventListener('abort', onAbort, { once: true });

      const parseHttpError = (status: number, bodyText: string): HubError => {
        try {
          const parsed = JSON.parse(bodyText) as { error?: { code?: string; message?: string } };
          if (typeof parsed.error?.code === 'string') {
            return new HubError(parsed.error.code, parsed.error.message ?? parsed.error.code, status);
          }
        } catch { /* non-JSON error body */ }
        const fallbackCode = status === 404 ? 'unsupported' : status === 409 ? 'stale_session' : 'stream';
        return new HubError(fallbackCode, `presence stream answered ${status}${bodyText.trim() ? `: ${bodyText.trim().slice(0, 200)}` : ''}`, status);
      };

      const handleBodyBytes = (bytes: Buffer): void => {
        if (statusCode !== 200) {
          errorBytes += bytes.byteLength;
          if (errorBody.length < MAX_ERROR_BODY_BYTES) {
            errorBody += decoder.decode(bytes, { stream: true });
          }
          if (!isChunked && contentLength !== null && errorBytes >= contentLength) {
            errorBody += decoder.decode();
            fail(parseHttpError(statusCode, errorBody));
          }
          return;
        }
        if (settled) return; // passive drain after confirmation; zero periodic reads
        lineBuf += decoder.decode(bytes, { stream: true });
        for (let nl = lineBuf.indexOf('\n'); nl >= 0; nl = lineBuf.indexOf('\n')) {
          const line = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (line === '') continue;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(line) as Record<string, unknown>;
          } catch {
            fail(new HubError('protocol', `invalid JSON on presence stream for ${seat}`));
            return;
          }
          if (
            frame.type !== 'bound'
            || frame.seat !== seat
            || frame.epoch !== epoch
            || frame.session_id !== sessionId
          ) {
            fail(new HubError('protocol', `unexpected presence stream handshake for ${seat}: ${line.slice(0, 200)}`));
            return;
          }
          succeed();
          return;
        }
      };

      const drainChunked = (): void => {
        while (rawBuf.length > 0) {
          const lineEnd = rawBuf.indexOf('\r\n');
          if (lineEnd === -1) return;
          const sizeSpec = rawBuf.subarray(0, lineEnd).toString('ascii').split(';')[0]!.trim();
          const size = Number.parseInt(sizeSpec, 16);
          if (!Number.isFinite(size) || size < 0) {
            fail(new HubError('protocol', `invalid chunked frame on presence stream for ${seat}`));
            return;
          }
          if (size === 0) {
            rawBuf = Buffer.alloc(0);
            if (!settled) {
              if (statusCode !== 200) {
                errorBody += decoder.decode();
                fail(parseHttpError(statusCode, errorBody));
              } else {
                fail(new HubError('stream', `presence stream for ${seat} closed before bound`));
              }
            } else {
              closeSocket();
              finishClosed();
            }
            return;
          }
          const frameEnd = lineEnd + 2 + size + 2;
          if (rawBuf.length < frameEnd) return;
          const payload = rawBuf.subarray(lineEnd + 2, lineEnd + 2 + size);
          rawBuf = rawBuf.subarray(frameEnd);
          handleBodyBytes(payload);
        }
      };

      const onData = (chunk: Buffer): void => {
        if (!headersParsed) {
          rawBuf = rawBuf.length === 0 ? chunk : Buffer.concat([rawBuf, chunk]);
          const sep = rawBuf.indexOf('\r\n\r\n');
          if (sep === -1) {
            if (rawBuf.length > MAX_STREAM_HEADER_BYTES) {
              fail(new HubError('protocol', `presence stream headers too large for ${seat}`));
            }
            return;
          }
          const headerText = rawBuf.subarray(0, sep).toString('latin1');
          rawBuf = rawBuf.subarray(sep + 4);
          const lines = headerText.split('\r\n');
          const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(lines[0] ?? '');
          if (statusMatch === null) {
            fail(new HubError('protocol', `invalid HTTP response on presence stream for ${seat}`));
            return;
          }
          statusCode = Number(statusMatch[1]);
          for (const headerLine of lines.slice(1)) {
            const colon = headerLine.indexOf(':');
            if (colon === -1) continue;
            const key = headerLine.slice(0, colon).trim().toLowerCase();
            const val = headerLine.slice(colon + 1).trim().toLowerCase();
            if (key === 'transfer-encoding' && val.includes('chunked')) isChunked = true;
            if (key === 'content-length') {
              const parsedLen = Number(val);
              if (Number.isInteger(parsedLen) && parsedLen >= 0) contentLength = parsedLen;
            }
          }
          headersParsed = true;
          if (statusCode !== 200 && !isChunked && contentLength === 0) {
            fail(parseHttpError(statusCode, ''));
            return;
          }
          if (rawBuf.length === 0) return;
          if (isChunked) drainChunked();
          else {
            const body = rawBuf;
            rawBuf = Buffer.alloc(0);
            handleBodyBytes(body);
          }
          return;
        }
        if (isChunked) {
          rawBuf = rawBuf.length === 0 ? chunk : Buffer.concat([rawBuf, chunk]);
          drainChunked();
        } else {
          handleBodyBytes(chunk);
        }
      };

      socket.on('connect', () => {
        socket.write(requestText);
      });
      socket.on('data', onData);
      socket.on('error', (error) => {
        if (!settled) fail(error);
        else {
          signal?.removeEventListener('abort', onAbort);
          finishClosed();
        }
      });
      socket.on('end', () => {
        if (!settled) {
          if (headersParsed && statusCode !== 200) {
            errorBody += decoder.decode();
            fail(parseHttpError(statusCode, errorBody));
          } else {
            fail(new HubError('stream', `presence stream for ${seat} closed before bound`));
          }
        }
      });
      socket.on('close', () => {
        signal?.removeEventListener('abort', onAbort);
        if (!settled) {
          if (headersParsed && statusCode !== 200) {
            errorBody += decoder.decode();
            fail(parseHttpError(statusCode, errorBody));
          } else {
            fail(new HubError('stream', `presence stream for ${seat} closed before bound`));
          }
        }
        finishClosed();
      });
    });
  }

  async away(seat: string, reason: string | null): Promise<void> {
    await this.#as(seat, 'POST', '/v0/away', { reason });
  }

  /** The hub's rows for these seats: presence, unread count, away. */
  async who(seat: string): Promise<Record<string, unknown> | null> {
    const { seats } = await this.#call<{ seats?: Record<string, unknown>[] }>('GET', `/v0/who?${new URLSearchParams({ seat })}`);
    return seats?.find((row) => row.seat === seat) ?? null;
  }

  /** The hub's event stream, one event at a time, until it closes or `signal` stops it. */
  async *events(signal: AbortSignal): AsyncGenerator<HubEvent> {
    const response = await this.#raw('GET', '/v0/events', undefined, signal);
    if (!response.ok || response.body === null) throw new HubError('stream', `the event stream answered ${response.status}`);
    const decoder = new TextDecoder();
    let rest = '';
    for await (const chunk of response.body) {
      rest += decoder.decode(chunk, { stream: true });
      for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n')) {
        const line = rest.slice(0, end).trim();
        rest = rest.slice(end + 1);
        if (line !== '') yield JSON.parse(line) as HubEvent;
      }
    }
  }
}

// Where a client bridge hands a reply. Two sinks, one wire:
//
// - `signed-outbox` drops the signed record into a connector's outbox folder. The connector carries
//   it to the front's inbox, whose webhook wakes the client. This is the route with no new bus: the
//   record is the one the front already stores, and its nonce makes a repeat harmless.
// - `http` posts the same signed record to a URL. A 2xx means the receiver accepted it, which is not
//   the same as the client having read it, and the words the bridge logs keep that apart.
//
// An `http` sink authenticates the way its secret's prefix says: `whsec_` is a Standard Webhooks
// signing secret (a stable id, and a fresh timestamp and signature on every post), `crsr_` a Bearer
// key, and anything else the raw value in the configured header.
//
// A sink file holds a location and, for `http`, the path of a secret file: it is private to the
// owner, and neither the URL nor the secret is ever logged (a webhook URL can carry a token).

import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { linkSync, openSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { inboxAliasOk, type InboxRecord } from './bridge-wire.ts';

const MAX_SINK_FILE_BYTES = 16_384;
const MAX_SECRET_BYTES = 4_096;
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DEFAULT_ALIAS = 'teamcli';
const DEFAULT_PING_HOURS = 24;
const POST_TIMEOUT_MS = 20_000;
const DRAIN_WAIT_MS = 15_000;
const DRAIN_POLL_MS = 100;

/** Errors raised before a request can have reached the receiver: retrying these cannot double it. */
const NEVER_ARRIVED = new Set([
  'ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'FailedToOpenSocket',
]);

/** The HMAC key of a `whsec_` secret, or null unless the part after the prefix is canonical base64
 *  in one alphabet. Node's decoder accepts bad padding silently, so the bytes must encode back. */
export function standardWebhookKey(secret: string): Buffer | null {
  const parts = /^([A-Za-z0-9+/_-]+)(={0,2})$/.exec(secret.slice('whsec_'.length));
  if (parts === null) return null;
  const [, text = '', padding = ''] = parts;
  if (padding.length > 0 && (text.length + padding.length) % 4 !== 0) return null;
  const urlSafe = /[-_]/.test(text);
  if (urlSafe && /[+/]/.test(text)) return null;
  const encoding = urlSafe ? 'base64url' : 'base64';
  const key = Buffer.from(text, encoding);
  return key.length > 0 && key.toString(encoding).replace(/=+$/, '') === text ? key : null;
}

/** `v1,<base64 HMAC-SHA256>` over `{id}.{timestamp}.{raw body}`. */
export function standardWebhookSignature(key: Buffer, id: string, timestamp: number, body: string): string {
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`, 'utf8').digest('base64')}`;
}

function authHeaders(input: { header: string; secret: string | null }, nonce: string, body: string, nowMs: number): Record<string, string> {
  const secret = input.secret;
  if (secret === null) return {};
  if (secret.startsWith('crsr_')) return { Authorization: `Bearer ${secret}` };
  if (!secret.startsWith('whsec_')) return { [input.header]: secret };
  const id = `msg_${nonce}`;
  const timestamp = Math.floor(nowMs / 1000);
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': standardWebhookSignature(standardWebhookKey(secret) as Buffer, id, timestamp, body),
  };
}

export type SinkItem = { id: string; record: InboxRecord; text: string };

/**
 * - `accepted`: the sink took it. For `http` that is a 2xx; for `signed-outbox` the record is durable
 *   in the outbox, and `detail` says whether the connector has already carried it.
 * - `rejected`: the sink said no, or could not be reached. Nothing was delivered, so it is retried.
 * - `unknown`: the request may have arrived. It is never retried on a sink that cannot dedupe.
 */
export type SinkOutcome = { state: 'accepted' | 'rejected' | 'unknown'; detail: string };

export type BridgeSink = {
  kind: 'http' | 'signed-outbox';
  /** True when posting the same item twice leaves one message at the far end. */
  idempotent: boolean;
  alias: string;
  pingHours: number;
  post(item: SinkItem): Promise<SinkOutcome>;
};

export type SinkDeps = {
  fetchImpl?: typeof fetch;
  drainWaitMs?: number;
  drainPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
};

type SinkRead = { ok: true; sink: BridgeSink } | { ok: false; why: string };

/** A plain file of this user with no group or other bits, read whole. */
function privateFile(path: string, label: string, max: number): { ok: true; text: string } | { ok: false; why: string } {
  if (!isAbsolute(path)) return { ok: false, why: `the ${label} "${path}" is not an absolute path` };
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, why: `the ${label} "${path}" is not a plain file` };
    if (process.getuid !== undefined && stat.uid !== process.getuid()) return { ok: false, why: `the ${label} "${path}" belongs to another user` };
    if ((stat.mode & 0o077) !== 0) return { ok: false, why: `the ${label} "${path}" is readable by a group or another user; it must be mode 600` };
    if (stat.size > max) return { ok: false, why: `the ${label} "${path}" is too large` };
    return { ok: true, text: readFileSync(path, 'utf8') };
  } catch {
    return { ok: false, why: `the ${label} "${path}" cannot be read` };
  }
}

function privateFolderProblem(path: string, label: string): string | null {
  if (!isAbsolute(path)) return `the ${label} "${path}" is not an absolute path`;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return `the ${label} "${path}" is not a plain folder`;
    if (process.getuid !== undefined && stat.uid !== process.getuid()) return `the ${label} "${path}" belongs to another user`;
    if ((stat.mode & 0o777) !== 0o700) return `the ${label} "${path}" must be mode 700`;
    return null;
  } catch {
    return `the ${label} "${path}" cannot be read`;
  }
}

/** The error's short code, and nothing of its message: a message can quote the URL. */
function errorCode(error: unknown): string {
  const fields = error as { code?: unknown; name?: unknown };
  const raw = typeof fields?.code === 'string' ? fields.code : typeof fields?.name === 'string' ? fields.name : 'error';
  return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'error';
}

function httpSink(input: { url: URL; header: string; secret: string | null; alias: string; pingHours: number }, deps: SinkDeps): BridgeSink {
  const fetcher = deps.fetchImpl ?? fetch;
  return {
    kind: 'http',
    idempotent: false,
    alias: input.alias,
    pingHours: input.pingHours,
    async post(item) {
      hostedCommit('client-bridge.post');
      const body = JSON.stringify({ id: item.id, from: item.record.seat_alias, ...item.record });
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'idempotency-key': item.record.nonce,
        ...authHeaders(input, item.record.nonce, body, (deps.nowMs ?? Date.now)()),
      };
      try {
        // A redirect is an answer, not a route: following one would carry the secret elsewhere.
        const response = await fetcher(input.url.href, {
          method: 'POST',
          redirect: 'manual',
          headers,
          body,
          signal: AbortSignal.timeout(POST_TIMEOUT_MS),
        });
        try {
          await response.arrayBuffer();
        } catch {
          // The status is the answer; a body that cannot be drained changes nothing.
        }
        return { state: response.ok ? 'accepted' : 'rejected', detail: `http-${response.status}` };
      } catch (error) {
        const code = errorCode(error);
        return { state: NEVER_ARRIVED.has(code) ? 'rejected' : 'unknown', detail: `error-${code}` };
      }
    },
  };
}

function outboxSink(input: { dir: string; alias: string; pingHours: number }, deps: SinkDeps): BridgeSink {
  const drainWait = deps.drainWaitMs ?? DRAIN_WAIT_MS;
  const drainPoll = deps.drainPollMs ?? DRAIN_POLL_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // Once the connector has left a record waiting, later records in the pass do not wait for it too.
  let connectorIdle = true;
  return {
    kind: 'signed-outbox',
    idempotent: true,
    alias: input.alias,
    pingHours: input.pingHours,
    async post(item) {
      const problem = privateFolderProblem(input.dir, 'connector outbox');
      if (problem !== null) return { state: 'rejected', detail: 'outbox-unusable' };
      const target = join(input.dir, `${item.record.nonce}.json`);
      if (existsSync(`${target}.invalid`)) return { state: 'rejected', detail: 'connector-refused' };
      // The temporary's name does not end in `.json`, so the connector never picks it up half-written.
      const temporary = join(input.dir, `.${item.record.nonce}.${randomBytes(6).toString('hex')}.tmp`);
      try {
        const fd = openSync(temporary, 'wx', 0o600);
        try {
          writeSync(fd, item.text);
        } finally {
          closeSync(fd);
        }
        try {
          linkSync(temporary, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        } finally {
          try {
            unlinkSync(temporary);
          } catch {
            // Only this call's own temporary; the record itself is already placed or refused.
          }
        }
      } catch {
        return { state: 'rejected', detail: 'outbox-write-failed' };
      }
      const deadline = Date.now() + (connectorIdle ? drainWait : 0);
      for (;;) {
        if (!existsSync(target)) {
          connectorIdle = true;
          if (existsSync(`${target}.invalid`)) return { state: 'rejected', detail: 'connector-refused' };
          return { state: 'accepted', detail: 'connector-sent' };
        }
        if (Date.now() >= deadline) {
          connectorIdle = false;
          return { state: 'accepted', detail: 'connector-queued' };
        }
        await sleep(drainPoll);
      }
    },
  };
}

function isLoopback(url: URL): boolean {
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
}

/** Reads and checks one sink file. No value from it appears in a refusal except its own path. */
export function readBridgeSink(path: string, deps: SinkDeps = {}): SinkRead {
  const file = privateFile(path, 'sink file', MAX_SINK_FILE_BYTES);
  if (!file.ok) return file;
  let raw: unknown;
  try {
    raw = JSON.parse(file.text);
  } catch {
    return { ok: false, why: `the sink file "${path}" is not whole JSON` };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, why: `the sink file "${path}" is not an object` };
  const fields = raw as Record<string, unknown>;
  if (fields.format !== 1) return { ok: false, why: `the sink file "${path}" is not format 1` };
  const alias = fields.from === undefined ? DEFAULT_ALIAS : fields.from;
  if (typeof alias !== 'string' || !inboxAliasOk(alias)) return { ok: false, why: `the sink file's "from" is not a lowercase name` };
  const pingHours = fields.self_ping_hours === undefined ? DEFAULT_PING_HOURS : fields.self_ping_hours;
  if (typeof pingHours !== 'number' || !Number.isInteger(pingHours) || pingHours < 0 || pingHours > 720) {
    return { ok: false, why: `the sink file's "self_ping_hours" is a whole number from 0 to 720` };
  }
  if (fields.kind === 'signed-outbox') {
    if (typeof fields.dir !== 'string') return { ok: false, why: `the sink file needs "dir", the connector's outbox folder` };
    const problem = privateFolderProblem(fields.dir, 'connector outbox');
    if (problem !== null) return { ok: false, why: problem };
    return { ok: true, sink: outboxSink({ dir: fields.dir, alias, pingHours }, deps) };
  }
  if (fields.kind === 'http') {
    if (typeof fields.url !== 'string') return { ok: false, why: 'the sink file needs "url"' };
    let url: URL;
    try {
      url = new URL(fields.url);
    } catch {
      return { ok: false, why: `the sink file's "url" is not a URL` };
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) {
      return { ok: false, why: `the sink file's "url" must be https (plain http only to this machine)` };
    }
    const header = fields.header === undefined ? 'Authorization' : fields.header;
    if (typeof header !== 'string' || !HEADER_TOKEN.test(header)) return { ok: false, why: `the sink file's "header" is not an HTTP header name` };
    let secret: string | null = null;
    if (fields.secret_file !== undefined) {
      if (typeof fields.secret_file !== 'string') return { ok: false, why: `the sink file's "secret_file" is not a path` };
      const held = privateFile(fields.secret_file, 'secret file', MAX_SECRET_BYTES);
      if (!held.ok) return held;
      secret = held.text.trim();
      if (secret.length === 0) return { ok: false, why: `the secret file "${fields.secret_file}" is empty` };
      if (secret.startsWith('whsec_') && standardWebhookKey(secret) === null) {
        return { ok: false, why: `the secret file "${fields.secret_file}" holds a signing secret that does not decode` };
      }
    }
    return { ok: true, sink: httpSink({ url, header, secret, alias, pingHours }, deps) };
  }
  return { ok: false, why: `the sink file's "kind" is "signed-outbox" or "http"` };
}

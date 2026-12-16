// TalkyAI 0.0.2 carrier bridge (Slice 1):
// - Strictly injective ADDR-1 mapping (`toTalkyPart`, reserved `z-` prefix + 64-bit SHA-256 suffix)
// - Shared high-confidence unanchored body secret scan (`scanBodyForSecret`, matching hub rules)
// - Single wire-form per-seat launch bearer token (64 lowercase hex chars, mode-0600 file)
// - Unix-socket HTTP v0 client gated on `protocol === 0` + `capabilities.tokenAuth && capabilities.secretGuard`
// - Fail-closed on hub-down when carrier is active (`talky hub unreachable`, zero fallback)
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmodSync, mkdirSync, writeFileSync } from '../host/guarded-fs.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { isLite } from '../lite.ts';

export const TALKY_PROTOCOL = 0;

/** Generates an RFC 9562 UUIDv7 (48-bit ms timestamp + version 7 + variant 10xx + 74 random bits). */
export function randomUUIDv7(nowMs: number = Date.now()): string {
  const bytes = randomBytes(16);
  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const ADDR1_PART = /^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/;
const HEX64 = /^[0-9a-f]{64}$/;

export type SecretGuardRule = 'token-prefix' | 'pem-private-key' | 'authorization-header';

const BODY_SECRET_PATTERNS: ReadonlyArray<{ rule: SecretGuardRule; pattern: RegExp }> = [
  {
    rule: 'token-prefix',
    pattern: /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,})/,
  },
  {
    rule: 'pem-private-key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    rule: 'authorization-header',
    pattern: /\bAuthorization:\s*(?:Bearer|Basic)\s+\S{8,}/i,
  },
];

/** Default TalkyAI Unix socket path for a machine home (`~/.talkyai/hub.sock` unless overridden). */
export function defaultTalkySocket(home = homedir(), env: Record<string, string | undefined> = process.env): string {
  if (env.TALKYAI_HOME && env.TALKYAI_HOME.trim() !== '') {
    return join(env.TALKYAI_HOME.trim(), 'hub.sock');
  }
  return join(home, '.talkyai', 'hub.sock');
}

/**
 * Strictly injective mapping from any TeamCLI seat/team/entity name into TalkyAI ADDR-1
 * (`^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$`, 1..32 chars, no `--`).
 * Prefix `z-` is reserved exclusively for encoded names with a 64-bit (16-hex) SHA-256 suffix so
 * pass-through names (`!startsWith('z-')`) and hashed names are strictly disjoint.
 */
export function toTalkyPart(raw: string): string {
  if (ADDR1_PART.test(raw) && !raw.includes('--') && !raw.startsWith('z-')) {
    return raw;
  }
  const hash = createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex').slice(0, 16);
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 12)
    .replace(/-+$/g, '');
  return base === '' ? `z-${hash}` : `z-${base}-${hash}`;
}

export function talkySeatAddress(seat: string, team: string): string {
  return `${toTalkyPart(seat)}@${toTalkyPart(team)}`;
}

export function talkyGroupAddress(group: string): string {
  return `@${toTalkyPart(group)}`;
}

/**
 * High-confidence body secret scan shared identically with TalkyAI 0.0.2's hub guard.
 * Matches anywhere in the body; returns only the rule name (never the matched substring).
 */
export function scanBodyForSecret(text: string): { ok: true } | { ok: false; rule: SecretGuardRule } {
  for (const entry of BODY_SECRET_PATTERNS) {
    if (entry.pattern.test(text)) return { ok: false, rule: entry.rule };
  }
  return { ok: true };
}

export function seatTokenPath(root: string, session: string, seat: string): string {
  const safeSession = session.replace(/[^A-Za-z0-9._-]+/g, '-');
  const safeSeat = seat.replace(/[^A-Za-z0-9._-]+/g, '-');
  return join(root, '.agents', 'seat-tokens', safeSession, `${safeSeat}.token`);
}

export function seatEpochPath(root: string, session: string, seat: string): string {
  const safeSession = session.replace(/[^A-Za-z0-9._-]+/g, '-');
  const safeSeat = seat.replace(/[^A-Za-z0-9._-]+/g, '-');
  return join(root, '.agents', 'seat-tokens', safeSession, `${safeSeat}.epoch`);
}

export function writeSeatEpochFile(root: string, session: string, seat: string, epoch: number): string {
  const path = seatEpochPath(root, session, seat);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${epoch}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort */ }
  return path;
}

export function readSeatEpoch(root: string, session: string, seat: string): number | null {
  const path = seatEpochPath(root, session, seat);
  if (!existsSync(path)) return null;
  try {
    const raw = Number(readFileSync(path, 'utf8').trim());
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function hashSeatToken(token: string): string {
  return createHash('sha256').update(Buffer.from(token, 'utf8')).digest('hex');
}

/** Writes a 64-hex bearer token to a mode-0600 per-seat file. */
function writeSeatTokenFile(root: string, session: string, seat: string, token: string): string {
  const path = seatTokenPath(root, session, seat);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort */ }
  return path;
}

/** Mints a 32-byte random bearer token as 64 lowercase hex chars in a mode-0600 per-seat file. */
export function mintSeatToken(root: string, session: string, seat: string): { token: string; tokenHash: string; path: string } {
  const token = randomBytes(32).toString('hex');
  const tokenHash = hashSeatToken(token);
  const path = writeSeatTokenFile(root, session, seat, token);
  return { token, tokenHash, path };
}

export function readSeatToken(root: string, session: string, seat: string): string | null {
  const path = seatTokenPath(root, session, seat);
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, 'utf8').trim();
    return HEX64.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export type TalkyReceipt = {
  messageId: string;
  seat: string;
  sentAt: string;
  deliveredAt: string | null;
  notifiedAt: string | null;
  readAt: string | null;
};

export type TalkyMessage = {
  seq: number;
  messageId: string;
  from: string;
  to: string;
  kind: string;
  text: string;
  replyTo?: string;
  sentAt: string;
  proven?: 'seat' | 'account';
};

export type TalkyHealthResult =
  | { ok: true; protocol: number; tokenAuth: boolean; secretGuard: boolean }
  | { ok: false; kind: 'unreachable' | 'incompatible'; reason: string };

export type TalkyCarrier = {
  sockPath: string;
  checkCapabilities(): Promise<TalkyHealthResult>;
  join(input: {
    seat: string;
    cli: string;
    cwd: string;
    machine?: string;
    pid?: number;
    tokenHash?: string;
    bearerToken?: string;
    hook?: boolean;
  }): Promise<{ ok: true; epoch: number } | { ok: false; code: string; message: string }>;
  leave(input: {
    seat: string;
    epoch: number;
    bearerToken?: string;
  }): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  send(input: {
    from: string;
    epoch: number;
    messageId: string;
    to: string;
    text: string;
    kind?: string;
    replyTo?: string;
    bearerToken?: string;
  }): Promise<
    | { ok: true; messageId: string; proven: 'seat' | 'account'; receipts: TalkyReceipt[] }
    | { ok: false; code: string; message: string }
  >;
  receipts(messageId: string): Promise<{ ok: true; receipts: TalkyReceipt[] } | { ok: false; code: string; message: string }>;
  who(seat?: string): Promise<{ ok: true; seats: Array<{ seat: string; epoch: number }> } | { ok: false; code: string; message: string }>;
  unread(seat: string, epoch: number, bearerToken?: string): Promise<{ ok: true; messages: TalkyMessage[] } | { ok: false; code: string; message: string }>;
  markReceipt(
    seat: string,
    epoch: number,
    messageIds: readonly string[],
    event: 'delivered' | 'notified' | 'read',
    at?: string,
    bearerToken?: string,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  history(seat: string, epoch: number, bearerToken?: string): Promise<{ ok: true; messages: TalkyMessage[] } | { ok: false; code: string; message: string }>;
};

async function unixJson(
  sockPath: string,
  urlPath: string,
  init: { method?: string; body?: unknown; bearerToken?: string } = {},
): Promise<{ ok: true; status: number; data: Record<string, unknown> } | { ok: false; code: string; message: string }> {
  if (!existsSync(sockPath)) {
    return { ok: false, code: 'unreachable', message: 'talky hub unreachable' };
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (init.bearerToken !== undefined) {
    headers.Authorization = `Bearer ${init.bearerToken}`;
  }
  // Recheck the hosted client and latch the request before the carrier can act.
  // Keep the guard outside the transport catch: a refusal is never a hub failure.
  hostedCommit('fetch');
  let res: Response;
  try {
    res = await fetch(`http://localhost${urlPath}`, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      unix: sockPath,
    } as RequestInit);
  } catch {
    return { ok: false, code: 'unreachable', message: 'talky hub unreachable' };
  }
  if (res.status === 204) return { ok: true, status: 204, data: {} };
  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'bad_response', message: `talky hub returned HTTP ${res.status}` };
  }
  if (!res.ok) {
    const errObj = data.error as { code?: unknown; message?: unknown } | undefined;
    return {
      ok: false,
      code: typeof errObj?.code === 'string' ? errObj.code : `http_${res.status}`,
      message: typeof errObj?.message === 'string' ? errObj.message : `talky hub returned HTTP ${res.status}`,
    };
  }
  return { ok: true, status: res.status, data };
}

export function createTalkyCarrier(sockPath: string, opts?: { lite?: boolean }): TalkyCarrier {
  const lite = opts?.lite ?? isLite({ env: process.env });
  return {
    sockPath,

    async checkCapabilities(): Promise<TalkyHealthResult> {
      const res = await unixJson(sockPath, '/v0/health');
      if (!res.ok) return { ok: false, kind: 'unreachable', reason: 'talky hub unreachable' };
      const protocol = res.data.protocol;
      const caps = res.data.capabilities as { tokenAuth?: unknown; secretGuard?: unknown } | undefined;
      if (protocol !== TALKY_PROTOCOL) {
        return {
          ok: false,
          kind: 'incompatible',
          reason: `talky hub protocol ${String(protocol)} does not match required protocol ${TALKY_PROTOCOL}`,
        };
      }
      if (caps?.tokenAuth === true && caps?.secretGuard === true) {
        return { ok: true, protocol: TALKY_PROTOCOL, tokenAuth: true, secretGuard: true };
      }
      if (lite && res.data.ok === true) {
        return { ok: true, protocol: TALKY_PROTOCOL, tokenAuth: false, secretGuard: false };
      }
      return {
        ok: false,
        kind: 'incompatible',
        reason: lite
          ? 'talky hub health did not report ok: true for protocol 0'
          : 'talky hub lacks required 0.0.2 capabilities (tokenAuth and secretGuard)',
      };
    },

    async join(input) {
      const res = await unixJson(sockPath, '/v0/join', {
        method: 'POST',
        bearerToken: input.bearerToken,
        body: {
          seat: input.seat,
          cli: input.cli,
          cwd: input.cwd,
          machine: input.machine ?? hostname(),
          pid: input.pid ?? process.pid,
          ...(input.tokenHash === undefined ? {} : { tokenHash: input.tokenHash }),
          ...(input.hook === true ? { hook: true } : {}),
        },
      });
      if (!res.ok) return res;
      return { ok: true, epoch: Number(res.data.epoch ?? 1) };
    },

    async leave(input) {
      const res = await unixJson(sockPath, '/v0/leave', {
        method: 'POST',
        bearerToken: input.bearerToken,
        body: { seat: input.seat, epoch: input.epoch },
      });
      return res.ok ? { ok: true } : res;
    },

    async send(input) {
      // TeamCLI core scan runs before any network write
      const scan = scanBodyForSecret(input.text);
      if (!scan.ok) {
        return {
          ok: false,
          code: 'secret_in_body',
          message: `Message body matches a credential pattern (${scan.rule})`,
        };
      }
      const res = await unixJson(sockPath, '/v0/send', {
        method: 'POST',
        bearerToken: input.bearerToken,
        body: {
          seat: input.from,
          epoch: input.epoch,
          messageId: input.messageId,
          to: input.to,
          kind: input.kind ?? 'message',
          text: input.text,
          ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
        },
      });
      if (!res.ok) return res;
      return {
        ok: true,
        messageId: String(res.data.messageId ?? input.messageId),
        proven: res.data.proven === 'seat' ? 'seat' : 'account',
        receipts: Array.isArray(res.data.receipts) ? (res.data.receipts as TalkyReceipt[]) : [],
      };
    },

    async receipts(messageId) {
      const res = await unixJson(sockPath, `/v0/receipts/${encodeURIComponent(messageId)}`);
      if (!res.ok) return res;
      return { ok: true, receipts: Array.isArray(res.data.receipts) ? (res.data.receipts as TalkyReceipt[]) : [] };
    },

    async who(seat) {
      const query = seat === undefined ? '' : `?seat=${encodeURIComponent(seat)}`;
      const res = await unixJson(sockPath, `/v0/who${query}`);
      if (!res.ok) return res;
      const rawSeats = Array.isArray(res.data.seats) ? res.data.seats : [];
      const seats: Array<{ seat: string; epoch: number }> = [];
      for (const entry of rawSeats) {
        if (entry && typeof entry === 'object') {
          const row = entry as { seat?: unknown; epoch?: unknown };
          if (typeof row.seat === 'string' && typeof row.epoch === 'number' && Number.isInteger(row.epoch) && row.epoch > 0) {
            seats.push({ seat: row.seat, epoch: row.epoch });
          }
        }
      }
      return { ok: true, seats };
    },

    async unread(seat, epoch, bearerToken) {
      const res = await unixJson(sockPath, `/v0/unread?seat=${encodeURIComponent(seat)}&epoch=${encodeURIComponent(String(epoch))}`, {
        ...(bearerToken === undefined ? {} : { bearerToken }),
      });
      if (!res.ok) return res;
      return { ok: true, messages: Array.isArray(res.data.messages) ? (res.data.messages as TalkyMessage[]) : [] };
    },

    async markReceipt(seat, epoch, messageIds, event, at, bearerToken) {
      const res = await unixJson(sockPath, '/v0/receipt', {
        method: 'POST',
        ...(bearerToken === undefined ? {} : { bearerToken }),
        body: { seat, epoch, messageIds, event, at: at ?? new Date().toISOString() },
      });
      return res.ok ? { ok: true } : res;
    },

    async history(seat, epoch, bearerToken) {
      const res = await unixJson(sockPath, `/v0/history?seat=${encodeURIComponent(seat)}&epoch=${encodeURIComponent(String(epoch))}`, {
        ...(bearerToken === undefined ? {} : { bearerToken }),
      });
      if (!res.ok) return res;
      return { ok: true, messages: Array.isArray(res.data.messages) ? (res.data.messages as TalkyMessage[]) : [] };
    },
  };
}

/**
 * Commit 2 seam: mints a per-seat bearer token and registers its SHA-256 hash on the TalkyAI hub
 * via `POST /v0/join`, gated strictly on 0.0.2 hub capabilities (`tokenAuth && secretGuard`).
 * When no 0.0.2 hub is present, returns `{ kind: 'gated-off' }` without affecting legacy launches.
 */
export async function registerSeatWithTalky(input: {
  sockPath: string;
  root: string;
  session: string;
  team: string;
  seat: string;
  cli: string;
  cwd: string;
  pid?: number;
  lite?: boolean;
}): Promise<
  | { kind: 'registered'; address: string; epoch: number; token: string; tokenHash: string; tokenPath: string }
  | { kind: 'gated-off'; reason: string }
  | { kind: 'failed'; why: string }
> {
  const carrier = createTalkyCarrier(input.sockPath, { ...(input.lite === undefined ? {} : { lite: input.lite }) });
  const health = await carrier.checkCapabilities();
  if (!health.ok) return { kind: 'gated-off', reason: health.reason };

  const prevToken = readSeatToken(input.root, input.session, input.seat);
  const token = randomBytes(32).toString('hex');
  const tokenHash = hashSeatToken(token);
  const address = talkySeatAddress(input.seat, input.team);
  const joined = await carrier.join({
    seat: address,
    cli: input.cli,
    cwd: input.cwd,
    ...(input.pid === undefined ? {} : { pid: input.pid }),
    tokenHash,
    ...(prevToken === null ? {} : { bearerToken: prevToken }),
  });
  if (!joined.ok) return { kind: 'failed', why: `${joined.code}: ${joined.message}` };
  const tokenPath = writeSeatTokenFile(input.root, input.session, input.seat, token);
  writeSeatEpochFile(input.root, input.session, input.seat, joined.epoch);
  return {
    kind: 'registered',
    address,
    epoch: joined.epoch,
    token,
    tokenHash,
    tokenPath,
  };
}

/**
 * Commit 3 gated send seam: routes through TalkyAI only when the hub advertises 0.0.2 capabilities
 * (`tokenAuth && secretGuard`). When `carrierRequired` is true and the hub is down, fails closed
 * with `talky hub unreachable` (zero fallback to legacy legs). When `carrierRequired` is false and
 * the hub is absent or lacks 0.0.2 capabilities, returns `{ kind: 'gated-off' }` so existing legs stay active.
 */
export async function tryTalkyCarrierSend(input: {
  sockPath: string;
  carrierRequired: boolean;
  from: string;
  epoch: number;
  messageId: string;
  to: string;
  text: string;
  kind?: string;
  replyTo?: string;
  bearerToken?: string;
  lite?: boolean;
}): Promise<
  | { kind: 'sent'; messageId: string; proven: 'seat' | 'account'; receipts: TalkyReceipt[] }
  | { kind: 'gated-off'; reason: string }
  | { kind: 'refused'; code: string; why: string }
> {
  const carrier = createTalkyCarrier(input.sockPath, { ...(input.lite === undefined ? {} : { lite: input.lite }) });
  const health = await carrier.checkCapabilities();
  if (!health.ok) {
    if (input.carrierRequired) {
      return { kind: 'refused', code: health.kind, why: health.reason };
    }
    return { kind: 'gated-off', reason: health.reason };
  }
  const sent = await carrier.send({
    from: input.from,
    epoch: input.epoch,
    messageId: input.messageId,
    to: input.to,
    text: input.text,
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
    ...(input.bearerToken === undefined ? {} : { bearerToken: input.bearerToken }),
  });
  if (!sent.ok) return { kind: 'refused', code: sent.code, why: sent.message };
  return { kind: 'sent', messageId: sent.messageId, proven: sent.proven, receipts: sent.receipts };
}

/** Gated ack seam for TalkyAI carrier. */
export async function tryTalkyCarrierAck(input: {
  sockPath: string;
  carrierRequired: boolean;
  seat: string;
  epoch: number;
  messageIds: readonly string[];
  at?: string;
  bearerToken?: string;
  lite?: boolean;
}): Promise<{ kind: 'acked' } | { kind: 'gated-off'; reason: string } | { kind: 'refused'; code: string; why: string }> {
  const carrier = createTalkyCarrier(input.sockPath, { ...(input.lite === undefined ? {} : { lite: input.lite }) });
  const health = await carrier.checkCapabilities();
  if (!health.ok) {
    return input.carrierRequired
      ? { kind: 'refused', code: health.kind, why: health.reason }
      : { kind: 'gated-off', reason: health.reason };
  }
  const res = await carrier.markReceipt(input.seat, input.epoch, input.messageIds, 'read', input.at, input.bearerToken);
  return res.ok ? { kind: 'acked' } : { kind: 'refused', code: res.code, why: res.message };
}

/** Gated unread-drops seam for TalkyAI carrier. */
export async function tryTalkyCarrierDrops(input: {
  sockPath: string;
  carrierRequired: boolean;
  seat: string;
  epoch: number;
  bearerToken?: string;
  lite?: boolean;
}): Promise<
  | { kind: 'unread'; messages: TalkyMessage[] }
  | { kind: 'gated-off'; reason: string }
  | { kind: 'refused'; code: string; why: string }
> {
  const carrier = createTalkyCarrier(input.sockPath, { ...(input.lite === undefined ? {} : { lite: input.lite }) });
  const health = await carrier.checkCapabilities();
  if (!health.ok) {
    return input.carrierRequired
      ? { kind: 'refused', code: health.kind, why: health.reason }
      : { kind: 'gated-off', reason: health.reason };
  }
  const res = await carrier.unread(input.seat, input.epoch, input.bearerToken);
  return res.ok ? { kind: 'unread', messages: res.messages } : { kind: 'refused', code: res.code, why: res.message };
}

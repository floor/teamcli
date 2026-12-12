// In-process fake Unix-socket TalkyAI 0.0.2 hub implementing briefs/teamcli-notes/talkyai-needs-slice1.md (v2).
// Used by TeamCLI Slice 1 tests until a pinned TalkyAI 0.0.2 binary ships.
import { createHash, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';

export type FakeHubCapabilities = { tokenAuth: boolean; secretGuard: boolean };

type SeatRow = {
  seat: string;
  cli: string;
  cwd: string;
  machine: string;
  pid: number;
  epoch: number;
  groups: string[];
  tokenHash: string | null;
};

type StoredMessage = {
  seq: number;
  messageId: string;
  from: string;
  to: string;
  kind: string;
  text: string;
  replyTo?: string;
  sentAt: string;
  proven: 'seat' | 'account';
};

type Receipt = {
  messageId: string;
  seat: string;
  sentAt: string;
  deliveredAt: string | null;
  notifiedAt: string | null;
  readAt: string | null;
};

const HEX64 = /^[0-9a-f]{64}$/;
const SECRET_RULES: ReadonlyArray<{ rule: 'token-prefix' | 'pem-private-key' | 'authorization-header'; pattern: RegExp }> = [
  { rule: 'token-prefix', pattern: /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,})/ },
  { rule: 'pem-private-key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'authorization-header', pattern: /\bAuthorization:\s*(?:Bearer|Basic)\s+\S{8,}/i },
];

function sha256Digest(raw: string): Buffer {
  return createHash('sha256').update(Buffer.from(raw, 'utf8')).digest();
}

function bearerMatches(req: Request, storedHashHex: string): boolean {
  const header = req.headers.get('authorization');
  if (!header || !header.startsWith('Bearer ')) return false;
  const presented = header.slice('Bearer '.length);
  if (!HEX64.test(presented)) return false;
  const actual = sha256Digest(presented);
  const expected = Buffer.from(storedHashHex, 'hex');
  return actual.length === 32 && expected.length === 32 && timingSafeEqual(actual, expected);
}

function scanHubSecret(text: string): string | null {
  for (const entry of SECRET_RULES) {
    if (entry.pattern.test(text)) return entry.rule;
  }
  return null;
}

function jsonErr(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function publicSeatRow(row: SeatRow) {
  return {
    seat: row.seat,
    cli: row.cli,
    cwd: row.cwd,
    machine: row.machine,
    pid: row.pid,
    epoch: row.epoch,
    groups: row.groups,
  };
}

export type FakeTalkyHub = {
  sockPath: string;
  messages(): StoredMessage[];
  logs(): string[];
  close(): void;
};

export function startFakeTalkyHub(
  sockPath: string,
  options: { capabilities?: FakeHubCapabilities; protocol?: number; enforceEpoch?: boolean } = {},
): FakeTalkyHub {
  const protocol = options.protocol ?? 0;
  const enforceEpoch = options.enforceEpoch === true;
  const capabilities: FakeHubCapabilities | undefined = options.capabilities ?? { tokenAuth: true, secretGuard: true };
  const seats = new Map<string, SeatRow>();
  const stored: StoredMessage[] = [];
  const receipts = new Map<string, Receipt[]>();
  const logs: string[] = [];
  let seq = 0;

  const server = Bun.serve({
    unix: sockPath,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/v0/health') {
        return Response.json({
          protocol,
          time: new Date().toISOString(),
          ...(capabilities ? { capabilities } : {}),
        });
      }

      if (req.method === 'GET' && url.pathname === '/v0/who') {
        const filterSeat = url.searchParams.get('seat');
        const rows = [...seats.values()]
          .filter((s) => !filterSeat || s.seat === filterSeat)
          .map(publicSeatRow);
        return Response.json({ seats: rows });
      }

      if (req.method === 'POST' && url.pathname === '/v0/join') {
        const body = (await req.json()) as Record<string, unknown>;
        const seat = String(body.seat ?? '');
        if (!seat || !seat.includes('@')) return jsonErr('bad_request', `Invalid seat address: ${seat}`, 400);
        const tokenHash = body.tokenHash;
        if (tokenHash !== undefined && (typeof tokenHash !== 'string' || !HEX64.test(tokenHash))) {
          return jsonErr('bad_request', 'Invalid tokenHash', 400);
        }
        const hook = body.hook === true;
        const existing = seats.get(seat);
        let nextHash: string | null;
        if (existing?.tokenHash) {
          if (hook) {
            nextHash = existing.tokenHash;
          } else {
            if (!bearerMatches(req, existing.tokenHash)) {
              return jsonErr('invalid_token', 'Current seat token required to replace or clear tokenHash', 403);
            }
            nextHash = typeof tokenHash === 'string' ? tokenHash : null;
          }
        } else {
          nextHash = typeof tokenHash === 'string' ? tokenHash : null;
        }
        const row: SeatRow = {
          seat,
          cli: String(body.cli ?? 'claude-code'),
          cwd: String(body.cwd ?? '.'),
          machine: String(body.machine ?? 'local'),
          pid: Number(body.pid ?? 0),
          epoch: (existing?.epoch ?? 0) + 1,
          groups: existing?.groups ?? [seat.slice(seat.indexOf('@'))],
          tokenHash: nextHash,
        };
        seats.set(seat, row);
        logs.push(`join ${seat} epoch=${row.epoch}`);
        return Response.json({ row: publicSeatRow(row), epoch: row.epoch, topic: null });
      }

      if (req.method === 'POST' && url.pathname === '/v0/leave') {
        const body = (await req.json()) as Record<string, unknown>;
        const seat = String(body.seat ?? '');
        const existing = seats.get(seat);
        if (!existing) return jsonErr('unknown_address', `Unknown seat: ${seat}`, 404);
        if (existing.tokenHash && !bearerMatches(req, existing.tokenHash)) {
          return jsonErr('invalid_token', 'Current seat token required to leave', 403);
        }
        seats.delete(seat);
        logs.push(`leave ${seat}`);
        return Response.json({ ok: true });
      }

      if (req.method === 'POST' && url.pathname === '/v0/send') {
        const body = (await req.json()) as Record<string, unknown>;
        const from = String(body.seat ?? body.from ?? '');
        const sender = seats.get(from);
        if (!sender) return jsonErr('unknown_address', `Unknown sender: ${from}`, 404);
        if (enforceEpoch && Number(body.epoch) !== sender.epoch) {
          return jsonErr('stale_epoch', `Stale epoch for ${from}`, 409);
        }

        // Token check MUST run before messageId replay and before insert
        let proven: 'seat' | 'account' = 'account';
        if (sender.tokenHash !== null) {
          if (!bearerMatches(req, sender.tokenHash)) {
            return jsonErr('invalid_token', 'Invalid or missing seat token', 403);
          }
          proven = 'seat';
        }

        const messageId = String(body.messageId ?? '');
        const text = String(body.text ?? '');
        const to = String(body.to ?? '');
        const existingMsg = stored.find((m) => m.messageId === messageId);
        if (existingMsg) {
          return Response.json({
            message: existingMsg,
            messageId: existingMsg.messageId,
            proven,
            receipts: receipts.get(existingMsg.messageId) ?? [],
          });
        }

        if (capabilities?.secretGuard) {
          const hit = scanHubSecret(text);
          if (hit !== null) {
            logs.push(`refused secret_in_body rule=${hit}`);
            return jsonErr('secret_in_body', `Message body matches a credential pattern (${hit})`, 400);
          }
        }

        const recipient = seats.get(to);
        if (!recipient) return jsonErr('unknown_address', `Unknown recipient: ${to}`, 404);

        seq += 1;
        const sentAt = new Date().toISOString();
        const msg: StoredMessage = {
          seq,
          messageId,
          from,
          to,
          kind: String(body.kind ?? 'message'),
          text,
          ...(typeof body.replyTo === 'string' ? { replyTo: body.replyTo } : {}),
          sentAt,
          proven,
        };
        stored.push(msg);
        const rec: Receipt = {
          messageId,
          seat: to,
          sentAt,
          deliveredAt: sentAt,
          notifiedAt: sentAt,
          readAt: null,
        };
        receipts.set(messageId, [rec]);
        logs.push(`send ${messageId} from=${from} to=${to} proven=${proven}`);
        return Response.json({ message: msg, messageId, proven, receipts: [rec] });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/v0/receipts/')) {
        const id = decodeURIComponent(url.pathname.slice('/v0/receipts/'.length));
        const list = receipts.get(id);
        if (!list) return jsonErr('unknown_message', `Unknown message: ${id}`, 404);
        return Response.json({ messageId: id, receipts: list });
      }

      if (req.method === 'GET' && url.pathname === '/v0/unread') {
        const seat = url.searchParams.get('seat') ?? '';
        const row = seats.get(seat);
        if (enforceEpoch && row !== undefined && Number(url.searchParams.get('epoch')) !== row.epoch) {
          return jsonErr('stale_epoch', `Stale epoch for ${seat}`, 409);
        }
        const unread = stored.filter((m) => {
          const list = receipts.get(m.messageId) ?? [];
          return list.some((r) => r.seat === seat && r.readAt === null);
        });
        return Response.json({ messages: unread });
      }

      if (req.method === 'POST' && url.pathname === '/v0/receipt') {
        const body = (await req.json()) as Record<string, unknown>;
        const seat = String(body.seat ?? '');
        const row = seats.get(seat);
        if (enforceEpoch && row !== undefined && Number(body.epoch) !== row.epoch) {
          return jsonErr('stale_epoch', `Stale epoch for ${seat}`, 409);
        }
        const ids = Array.isArray(body.messageIds) ? (body.messageIds as string[]) : [];
        const event = String(body.event ?? '');
        const at = String(body.at ?? new Date().toISOString());
        for (const id of ids) {
          for (const rec of receipts.get(id) ?? []) {
            if (rec.seat !== seat) continue;
            if (event === 'delivered' && !rec.deliveredAt) rec.deliveredAt = at;
            if (event === 'notified' && !rec.notifiedAt) rec.notifiedAt = at;
            if (event === 'read' && !rec.readAt) rec.readAt = at;
          }
        }
        return Response.json({ ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/v0/history') {
        const seat = url.searchParams.get('seat') ?? '';
        const row = seats.get(seat);
        if (enforceEpoch && row !== undefined && Number(url.searchParams.get('epoch')) !== row.epoch) {
          return jsonErr('stale_epoch', `Stale epoch for ${seat}`, 409);
        }
        const mine = stored.filter((m) => m.from === seat || m.to === seat);
        return Response.json({ messages: mine });
      }

      return jsonErr('bad_request', `Unknown route: ${url.pathname}`, 404);
    },
  });

  return {
    sockPath,
    messages: () => [...stored],
    logs: () => [...logs],
    close() {
      server.stop(true);
      try { rmSync(sockPath, { force: true }); } catch { /* best effort */ }
    },
  };
}

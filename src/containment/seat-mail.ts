// The scratch mail transport carries two operations and no placement claims. The host chooses
// the seat at reservation, then proves a connection belongs to that generation before delivery.
import { chmodSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { peerReader, type PeerCredentials, type PeerProcess } from '../host/peer.ts';
import type { Io } from '../io.ts';
import { dialing, serving, socketRuntime } from '../runtime/bun-socket.ts';
import type { ContainmentSupervisor, Reservation } from './supervisor.ts';

export const SEAT_MAIL_NAME = 'team.sock';
export const SEAT_MAIL_PATH = '/run/team-seat/team.sock';
const MAX_REQUEST = 64 * 1024;
const MAX_ANSWER = 1024 * 1024;
const MAX_CONNECTIONS = 8;
const DEADLINE = 10_000;

type Request = { op: 'inbox' } | { op: 'send'; to: string; text: string };
type Answer = { code: number; stdout: string; stderr: string };
type Exchange = (request: Request, current: () => boolean) => Promise<Answer>;

function sendRequest(to: unknown, text: unknown): Request | null {
  if (typeof to !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./@-]{0,255}$/.test(to)
    || typeof text !== 'string' || text.length === 0 || text.startsWith('-') || text.includes('\0')) return null;
  const request = { op: 'send' as const, to, text };
  return Buffer.byteLength(JSON.stringify(request)) < MAX_REQUEST ? request : null;
}

export function seatMailRequest(argv: readonly string[]): Request | null {
  if (argv.length === 2 && argv[0] === 'drops' && argv[1] === '--read') return { op: 'inbox' };
  return argv.length === 3 && argv[0] === 'send' ? sendRequest(argv[1], argv[2]) : null;
}

function readRequest(frame: string): Request | null {
  let value: unknown;
  try { value = JSON.parse(frame); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const fields = value as Record<string, unknown>;
  if (fields.op === 'inbox' && Object.keys(fields).length === 1) return { op: 'inbox' };
  return fields.op === 'send' && Object.keys(fields).length === 3 ? sendRequest(fields.to, fields.text) : null;
}

export function sameWallPeer(
  uid: number, peer: PeerCredentials, first: PeerProcess, now: PeerProcess | null, inWall: boolean,
): boolean {
  return inWall && peer.uid === uid && first.uid === uid && now?.uid === uid
    && first.ppid === now.ppid && first.startSec === now.startSec && first.startUsec === now.startUsec;
}

/** Start while the host's staging folder is private. The socket refuses requests before wall
 * publication and after retirement. The host callback must check current() before any effect. */
export function serveSeatMail(
  supervisor: ContainmentSupervisor, generation: Reservation, staging: string, exchange: Exchange,
): () => void {
  const reader = peerReader();
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || reader === null || uid === undefined
    || !supervisor.holdsWalledReservation(generation)) throw new Error('seat mail needs a private Linux wall reservation');
  const path = join(staging, SEAT_MAIL_NAME);
  const Bun = socketRuntime();
  let retired = false;
  let handling = false;
  let connections = 0;
  const listener = Bun.listen(serving(path, (socket) => {
    const peer = socket.fd === null ? null : reader.credentials(socket.fd);
    const first = peer === null ? null : reader.process(peer.pid);
    const current = () => !retired && !socket.destroyed && peer !== null && first !== null
      && sameWallPeer(uid, peer, first, reader.process(peer.pid), supervisor.matchesPeer(generation, peer.pid));
    if (connections >= MAX_CONNECTIONS || !current()) { socket.destroy(); return {}; }
    connections++;
    const timer = setTimeout(() => socket.destroy(), DEADLINE);
    socket.onClose(() => {
      connections--;
      clearTimeout(timer);
    });
    let frame = '';
    let bytes = 0;
    let taken = false;
    return {
      text(chunk) {
        if (taken) return;
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_REQUEST) { socket.destroy(); return; }
        frame += chunk;
        const end = frame.indexOf('\n');
        if (end < 0) return;
        taken = true;
        const request = end === frame.length - 1 ? readRequest(frame.slice(0, end)) : null;
        if (request === null || handling || !current()) { socket.destroy(); return; }
        handling = true;
        void Promise.resolve().then(() => current() ? exchange(request, current) : null).then((answer) => {
          if (answer === null) { socket.destroy(); return; }
          const line = JSON.stringify(answer);
          if (!current() || Buffer.byteLength(line) >= MAX_ANSWER) { socket.destroy(); return; }
          socket.end(line + '\n');
        }).catch(() => socket.destroy()).finally(() => { handling = false; });
      },
    };
  }));
  try { chmodSync(path, 0o600); } catch (error) {
    listener.stop(true);
    throw error;
  }
  return () => {
    if (retired) return;
    retired = true;
    listener.stop(true);
  };
}

/** A disconnected exchange may already have run. It is never retried. */
export function callSeatMail(request: Request, path = SEAT_MAIL_PATH): Promise<Answer | null> {
  const Bun = socketRuntime();
  return new Promise((resolve) => {
    let frame = '';
    let bytes = 0;
    const finish = (answer: Answer | null) => {
      clearTimeout(timer);
      conn.destroy();
      resolve(answer);
    };
    const { conn, options, refused } = dialing(path, {
      close: () => finish(null),
      text(chunk) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_ANSWER) { finish(null); return; }
        frame += chunk;
        if (!frame.endsWith('\n')) return;
        try {
          const data = JSON.parse(frame) as Partial<Answer> | null;
          finish(data && typeof data.code === 'number' && Number.isInteger(data.code) && data.code >= 0
            && data.code <= 255 && typeof data.stdout === 'string' && typeof data.stderr === 'string'
            ? { code: data.code, stdout: data.stdout, stderr: data.stderr } : null);
        } catch { finish(null); }
      },
    });
    const timer = setTimeout(() => finish(null), DEADLINE);
    conn.write(JSON.stringify(request) + '\n');
    void Bun.connect(options).catch(refused);
  });
}

/** Only the reserved mount enables the scratch client. Once taken, a failed exchange is
 * ambiguous and never falls through to another send or read. */
export async function trySeatMail(argv: readonly string[], io: Io): Promise<number | null> {
  const request = seatMailRequest(argv);
  if (request === null) return null;
  try {
    if (!lstatSync(SEAT_MAIL_PATH).isSocket()) return null;
  } catch { return null; }
  const answer = await callSeatMail(request);
  if (answer === null) {
    io.stderr('team: the seat mail socket gave no answer; the request may have run\n');
    return 1;
  }
  if (answer.stdout !== '') io.stdout(answer.stdout);
  if (answer.stderr !== '') io.stderr(answer.stderr);
  return answer.code;
}

import { splitSeatAddress } from './record.ts';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { peerReader } from '../host/peer.ts';
import { dialing, socketRuntime, type Conn } from '../runtime/bun-socket.ts';
import { verifyLeadEnvelope } from './lead.ts';
import { queueLeadMessage } from './outbox.ts';
import type { LeadSealResult, LeadSignerClient, LeadSignerResult } from './lead-signer.ts';

export function leadSignerSocket(uid: number): string {
  return join('/var/run/teamcli-leads', `acct-${uid}`, 'sign.sock');
}

/** The socket path is set by the host. A seat-local process could otherwise answer a
 * fabricated success or request body content through a replacement socket. */
export function localLeadSigner(home: string): LeadSignerClient | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const path = leadSignerSocket(uid);
  let signerUid: number;
  try {
    const root = lstatSync(dirname(dirname(path)));
    const directory = lstatSync(dirname(path));
    const socket = lstatSync(path);
    if (!root.isDirectory() || root.uid !== 0 || (root.mode & 0o022) !== 0
      || !directory.isDirectory() || directory.uid === uid || (directory.mode & 0o022) !== 0
      || !socket.isSocket() || socket.uid !== directory.uid || (socket.mode & 0o007) !== 0) return undefined;
    signerUid = socket.uid;
  } catch {
    return undefined;
  }
  const reader = peerReader();
  if (reader === null) return undefined;
  return (request) => {
    const address = request.kind === 'send' ? splitSeatAddress(request.to) : null;
    if (request.kind === 'send' && address === null) return Promise.resolve({ ok: false as const, why: 'a remote lead address is required' });
    return new Promise<LeadSignerResult>((resolve) => {
      let done = false;
      let buffer = '';
      const finish = (conn: Conn, value: LeadSignerResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        conn.destroy();
        resolve(value);
      };
      const unavailable = () => ({ ok: false as const, why: 'the host lead signer did not return a signature; nothing was queued' });
      const { conn, options, refused } = dialing(path, {
        open(socket) {
          const peer = socket.fd === null ? null : reader.credentials(socket.fd);
          if (peer === null || peer.uid !== signerUid) return finish(socket, unavailable());
          socket.end(`${JSON.stringify(request)}\n`);
        },
        text(chunk) {
          buffer += chunk;
          const end = buffer.indexOf('\n');
          if (buffer.length > 512 * 1024) return finish(conn, unavailable());
          if (end < 0) return;
          try {
            const value = JSON.parse(buffer.slice(0, end)) as LeadSealResult;
            if (value.ok === false && typeof value.why === 'string') return finish(conn, value);
            if (value.ok === true) {
              const checked = verifyLeadEnvelope(value.packet, value.route);
              if (!checked.ok) return finish(conn, checked);
              const p = checked.message.payload;
              if (p.body !== request.body || (request.kind === 'send' && (address === null || address.seat !== p.to.seat || address.team !== p.to.team
                || (address.node !== undefined && address.node !== p.to.machine)))) {
                return finish(conn, { ok: false, why: 'the host signature answered a different request' });
              }
              const queued = queueLeadMessage(home, checked.message, value.route);
              return finish(conn, queued.ok ? { ...queued, to: p.to } : queued);
            }
          } catch { /* only a verified answer can be queued */ }
          finish(conn, unavailable());
        },
        close() { finish(conn, unavailable()); },
      });
      const timer = setTimeout(() => finish(conn, unavailable()), 3_000);
      const Bun = socketRuntime();
      Bun.connect(options).catch(refused);
    });
  };
}

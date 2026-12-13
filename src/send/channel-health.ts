import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { ensureStateDirectory, readStateFile, writeStateFile } from '../file-write.ts';
import { writeRuntimeNotice } from './endpoint-notice.ts';

export function channelReconnectHint(seat: string): string {
  return `restart ${seat} so its channel server reconnects (team restart ${seat})`;
}

/** One durable notice per loss, retried with the same id if its write was interrupted. A
 * serving listener ends the episode so a later loss can be reported again. */
export function noteMissingChannel(input: {
  home: string; root: string; session: string; seat: string; lead: string; at: string; missing: boolean;
}): boolean {
  try {
    const mark = join(input.root, '.agents', 'channel-listener-health', input.session, `${input.seat}.json`);
    let held: { id?: string; notified?: boolean } = {};
    try { held = JSON.parse(readStateFile(mark, 4096, input.root) ?? '{}') ?? {}; } catch { /* start a new episode */ }
    if (!input.missing) {
      if (held.id !== undefined) writeStateFile(mark, '{}\n', { root: input.root });
      return false;
    }
    if (held.notified === true) return false;
    ensureStateDirectory(dirname(mark), input.root);
    const id = typeof held.id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(held.id) ? held.id : randomUUID();
    writeStateFile(mark, JSON.stringify({ id, notified: false }) + '\n', { root: input.root });
    const wrote = writeRuntimeNotice({ ...input, id,
      body: `${input.seat}: drop only: no listener; ${channelReconnectHint(input.seat)}.` });
    if (!wrote.ok) return false;
    writeStateFile(mark, JSON.stringify({ id, notified: true }) + '\n', { root: input.root });
    return true;
  } catch { return false; }
}

import { createPublicKey } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { hostname } from 'node:os';
import type { Readable, Writable } from 'node:stream';
import { mkdirSync } from '../host/guarded-fs.ts';
import { alarmsForExport } from './export.ts';
import { ackAlarms, alarmOutboxDir, alarmPublicKeyPem, ALARM_PIN_STANDING, noteFetched } from './outbox.ts';
import { alarmAckIds, ALARM_ACK_ID, readAlarmFrames, writeAlarmFrame } from './protocol.ts';

/** Decision: retain 1024 recent ids (bounded replay memory); an eviction can only cause a
 * duplicate export. The receiver's existing durable identity still prevents duplicate delivery. */
const RECENT_IDS = 1024;

export async function followAlarms(input: {
  home: string; now: () => Date; stdin: Readable; stdout: Writable;
  log: (line: string) => void; signal?: AbortSignal;
}): Promise<number> {
  const { home, now } = input;
  const publicKey = alarmPublicKeyPem(home);
  const key = createPublicKey(publicKey);
  const folder = alarmOutboxDir(home);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const recent = new Set<string>();
  const changed = new Set<string>();
  let watcher: FSWatcher | null = null;
  let closed = false;
  let catchingUp = true;
  let run: Promise<void> | null = null;
  let finish!: (code: number) => void;
  const ended = new Promise<number>(resolve => { finish = resolve; });
  const stop = (code: number) => { if (!closed) { closed = true; watcher?.close(); input.stdin.destroy(); finish(code); } };
  const abort = () => stop(0);
  const outputFailed = () => stop(1);
  input.signal?.addEventListener('abort', abort, { once: true });
  input.stdout.on('error', outputFailed);
  const emit = async (ids?: readonly string[]) => {
    for (const alarm of alarmsForExport(home, now(), key, ids)) {
      if (closed) return;
      if (recent.has(alarm.payload.id)) continue;
      if (!await writeAlarmFrame(input.stdout, { v: 1, type: 'alarm', alarm })) {
        input.log('an alarm exceeds the stream line allowance; it remains unacknowledged for pull');
        continue;
      }
      recent.add(alarm.payload.id);
      if (recent.size > RECENT_IDS) recent.delete(recent.values().next().value!);
    }
    noteFetched(home, now());
  };
  const kick = () => {
    if (closed || catchingUp || run !== null) return;
    run = (async () => {
      while (!closed && changed.size > 0) {
        const ids = [...changed]; changed.clear(); await emit(ids);
      }
    })().catch(() => { input.log('the alarm follow could not drain its outbox'); stop(1); })
      .finally(() => { run = null; if (changed.size > 0) kick(); });
  };
  try {
    await writeAlarmFrame(input.stdout, { v: 1, type: 'hello', machine: hostname(), public_key: publicKey, standing: ALARM_PIN_STANDING });
    // Attach before draining: arrivals during the catch-up are buffered and deduped by id.
    watcher = watch(folder, (_event, file) => {
      const name = String(file ?? '');
      if (!name.endsWith('.json')) return;
      const id = name.slice(0, -5);
      if (ALARM_ACK_ID.test(id)) { changed.add(id); kick(); }
    });
    watcher.on('error', () => { input.log('the alarm outbox change feed stopped'); stop(1); });
    void readAlarmFrames(input.stdin, async frame => {
      if (closed) return;
      if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('invalid ack');
      const ack = frame as Record<string, unknown>;
      if (Object.keys(ack).sort().join(',') !== 'ids,type' || ack.type !== 'ack' || !alarmAckIds(ack.ids)) throw new Error('invalid ack');
      const count = ackAlarms(home, ack.ids, now());
      await writeAlarmFrame(input.stdout, { v: 1, type: 'acked', count });
    }).then(() => stop(0), () => { input.log('the alarm follow received an invalid acknowledgement'); stop(2); });
    await emit();
    while (!closed && changed.size > 0) { const ids = [...changed]; changed.clear(); await emit(ids); }
    if (!closed) await writeAlarmFrame(input.stdout, { v: 1, type: 'caught-up' });
    catchingUp = false;
    kick();
    if (input.signal?.aborted) stop(0);
    return await ended;
  } catch { stop(1); return 1; }
  finally {
    stop(0);
    await run;
    input.signal?.removeEventListener('abort', abort);
    input.stdout.off('error', outputFailed);
  }
}

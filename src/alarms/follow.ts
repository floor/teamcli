import { createPublicKey } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import { machineConfigDir } from '../daemon/paths.ts';
import { mainOutboxDir } from '../remote-main/outbox.ts';
import { remoteMainDir } from '../remote-main/record.ts';
import type { mainFollowSource } from '../remote-main/follow.ts';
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
  log: (line: string) => void; signal?: AbortSignal; main?: ReturnType<typeof mainFollowSource>;
}): Promise<number> {
  const { home, now } = input;
  const publicKey = alarmPublicKeyPem(home);
  const key = createPublicKey(publicKey);
  const folder = alarmOutboxDir(home);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const recent = new Set<string>();
  const changed = new Set<string>();
  const watchers: FSWatcher[] = [];
  const watched = new Set<string>();
  const mainChanged = new Set<string>();
  let allAlarmsChanged = false;
  let allMainChanged = false;
  let mainMetadata = input.main !== undefined;
  let closed = false;
  let catchingUp = true;
  let run: Promise<void> | null = null;
  let finish!: (code: number) => void;
  const ended = new Promise<number>(resolve => { finish = resolve; });
  const stop = (code: number) => { if (!closed) { closed = true; watchers.forEach(watcher => watcher.close()); input.stdin.destroy(); finish(code); } };
  const abort = () => stop(0);
  const outputFailed = () => stop(1);
  input.signal?.addEventListener('abort', abort, { once: true });
  input.stdout.on('error', outputFailed);
  const emit = async (ids?: readonly string[]) => {
    for (const alarm of alarmsForExport(home, now(), key, ids)) {
      if (closed) return;
      if (!alarmAckIds([alarm.payload.id])) { input.log('an alarm id cannot be acknowledged on the stream; it remains available for pull'); continue; }
      if (recent.has(`alarm:${alarm.payload.id}`)) continue;
      if (!await writeAlarmFrame(input.stdout, { v: 1, type: 'alarm', alarm })) {
        input.log('an alarm exceeds the stream line allowance; it remains unacknowledged for pull');
        continue;
      }
      recent.add(`alarm:${alarm.payload.id}`);
      if (recent.size > RECENT_IDS) recent.delete(recent.values().next().value!);
    }
    noteFetched(home, now());
  };
  const emitMain = async (ids?: readonly string[], metadata = false) => {
    if (input.main === undefined) return;
    for (const selector of input.main.selectors) {
      if (closed) return;
      try {
        const snapshot = input.main.snapshot(selector, ids);
        if (metadata) await writeAlarmFrame(input.stdout, { v: 1, type: 'main-state', entity: selector.entity,
          document: { ...snapshot, messages: [] } });
        for (const message of snapshot.messages) {
          if (!alarmAckIds([message.payload.id])) { input.log('a main message id cannot be acknowledged on the stream; it remains available for pull'); continue; }
          const id = `main:${selector.entity}:${message.payload.id}`;
          if (recent.has(id)) continue;
          if (!await writeAlarmFrame(input.stdout, { v: 1, type: 'main-message', entity: selector.entity, message })) {
            input.log('a main message exceeds the stream line allowance; it remains unacknowledged for pull'); continue;
          }
          recent.add(id);
          if (recent.size > RECENT_IDS) recent.delete(recent.values().next().value!);
        }
      } catch (error) {
        input.log(`a main-outbox read was refused: ${error instanceof Error ? error.message : String(error)}`);
        if (metadata) await writeAlarmFrame(input.stdout, { v: 1, type: 'main-state', entity: selector.entity,
          document: { allowed: false, messages: [] } });
      }
    }
  };
  const drainChanges = async (oneBatch = false) => {
    do {
      const ids = [...changed]; changed.clear();
      const allAlarms = allAlarmsChanged; allAlarmsChanged = false;
      if (allAlarms || ids.length > 0) await emit(allAlarms ? undefined : ids);
      const mainIds = [...mainChanged]; mainChanged.clear();
      const allMain = allMainChanged; allMainChanged = false;
      const metadata = mainMetadata; mainMetadata = false;
      if (metadata || allMain || mainIds.length > 0) await emitMain(metadata || allMain ? undefined : mainIds, metadata);
    } while (!oneBatch && !closed && hasChanges());
  };
  const hasChanges = () => changed.size > 0 || mainChanged.size > 0 || mainMetadata || allAlarmsChanged || allMainChanged;
  const kick = () => {
    if (closed || catchingUp || run !== null) return;
    run = (async () => {
      await drainChanges();
    })().catch(() => { input.log('the alarm follow could not drain its outbox'); stop(1); })
      .finally(() => { run = null; if (hasChanges()) kick(); });
  };
  try {
    await writeAlarmFrame(input.stdout, { v: 1, type: 'hello', machine: hostname(), public_key: publicKey, standing: ALARM_PIN_STANDING });
    // Attach before draining: arrivals during the catch-up are buffered and deduped by id.
    const attach = (path: string, callback: (file: string) => void) => {
      if (watched.has(path)) return;
      try {
        const watcher = watch(path, (_event, file) => callback(String(file ?? '')));
        watcher.on('error', () => { input.log('an outbox change feed stopped'); stop(1); });
        watchers.push(watcher); watched.add(path);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    };
    const noticeId = (name: string, target: Set<string>) => {
      // Missing filenames or a burst beyond the recent-id budget coalesce to a full scan.
      // Persisted records carry the backlog; the in-memory event queue remains bounded.
      if (name === '' || target.size >= RECENT_IDS) {
        target.clear();
        if (target === changed) allAlarmsChanged = true; else allMainChanged = true;
        kick(); return;
      }
      if (!name.endsWith('.json')) return;
      const id = name.slice(0, -5);
      if (ALARM_ACK_ID.test(id)) { target.add(id); kick(); }
    };
    attach(folder, name => noticeId(name, changed));
    if (input.main !== undefined) {
      mkdirSync(mainOutboxDir(home), { recursive: true, mode: 0o700 });
      attach(mainOutboxDir(home), name => noticeId(name, mainChanged));
      attach(remoteMainDir(home), () => { mainMetadata = true; kick(); });
      attach(machineConfigDir(home), name => {
        if (name === '' || name === 'teams.yaml' || name === basename(remoteMainDir(home))) {
          attach(remoteMainDir(home), () => { mainMetadata = true; kick(); });
          mainMetadata = true; kick();
        }
      });
    }
    void readAlarmFrames(input.stdin, async frame => {
      if (closed) return;
      if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('invalid ack');
      const ack = frame as Record<string, unknown>;
      if (ack.type !== 'ack' || !alarmAckIds(ack.ids)) throw new Error('invalid ack');
      let count: number;
      if (ack.stream === 'main') {
        if (Object.keys(ack).sort().join(',') !== 'entity,ids,stream,type' || typeof ack.entity !== 'string' || input.main === undefined) throw new Error('invalid main ack');
        count = input.main.ack(ack.entity, ack.ids);
      } else {
        if (Object.keys(ack).sort().join(',') !== 'ids,type') throw new Error('invalid ack');
        count = ackAlarms(home, ack.ids, now());
      }
      await writeAlarmFrame(input.stdout, { v: 1, type: 'acked', count });
    }).then(() => stop(0), () => {
      if (!closed) { input.log('the alarm follow received an invalid acknowledgement'); stop(2); }
    });
    await emit();
    mainMetadata = false; await emitMain(undefined, true);
    // One captured delta completes catch-up even while producers keep sending. Further
    // arrivals stay queued for the live pump instead of postponing caught-up indefinitely.
    await drainChanges(true);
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

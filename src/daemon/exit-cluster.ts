// Freeze one notice per exit minute and recipient before delivery. A crash retries the same
// id and body; completion is durable. Later exits join the seat evidence without another alarm.
import { join } from 'node:path';
import { machineConfigDir } from './paths.ts';
import { createExclusive } from '../queue/durable.ts';
import { readOwn } from '../queue/append.ts';
export type ExitClusterNotice = { id: string; text: string; at: string };
export function exitClusterDelivery(home: string) {
  const active = new Map<string, Promise<boolean>>();
  return (notice: ExitClusterNotice, send: (frozen: ExitClusterNotice) => Promise<boolean>): Promise<boolean> => {
    const held = active.get(notice.id); if (held) return held;
    const run = (async () => {
      const path = join(machineConfigDir(home), 'seat-exit-notices', `${notice.id}.json`);
      if (createExclusive(path, JSON.stringify(notice)) === 'failed') return false;
      const raw = readOwn(path); if (!raw) return false;
      let frozen: ExitClusterNotice;
      try {
        frozen = JSON.parse(raw);
        if (frozen.id !== notice.id || typeof frozen.text !== 'string' || frozen.text.length > 16_384
          || typeof frozen.at !== 'string' || !Number.isFinite(Date.parse(frozen.at))) return false;
      } catch { return false; }
      const done = readOwn(`${path}.done`);
      if (done === null) return false;
      if (done !== '') return done === notice.id;
      if (!await send(frozen)) return false;
      return createExclusive(`${path}.done`, notice.id) !== 'failed';
    })().finally(() => { active.delete(notice.id); });
    active.set(notice.id, run);
    return run;
  };
}

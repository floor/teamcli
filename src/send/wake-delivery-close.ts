// A verified read closes only its own delivery episode. Publication stays synchronous:
// a caller returning the body/ack must not leave the ledger failed until the next watch pass.
import { join } from 'node:path';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { withLock } from '../state.ts';
import { seatDropDir } from '../queue/mail-tree.ts';

export function closeWakeDeliveryAfterRead(root: string, session: string, seat: string, id: string): void {
  const folder = seatDropDir(root, session, seat);
  const path = join(folder, '.wake-delivery-notice.json');
  try {
    // Do not create a ledger or a lock for mail that never had a delivery failure.
    if (readStateFile(path, undefined, root) === null) return;
    withLock(join(folder, '.wake-delivery-notice-lock'), () => {
      const one = JSON.parse(readStateFile(path, undefined, root) ?? 'null') as Record<string, unknown> | null;
      if (one?.['message'] !== id || one['phase'] !== 'failed') return;
      one['phase'] = 'delivered';
      writeStateFile(path, `${JSON.stringify(one)}\n`, { root });
    }, { waitMs: 0 });
  } catch {
    // A competing writer cannot undo the read. Every failed attempt and typed leg
    // also rechecks the verified receipt before escalating or sending a key.
  }
}

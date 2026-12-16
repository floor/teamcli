// Delivery/read proof is independent of the route that supplied the body. An unsigned
// marker, a copied stamped body, or an earlier launch's receipt is never a read.
import { join } from 'node:path';
import { briefBindingOf, currentBriefClaim } from '../launch/general-brief.ts';
import { seatDropDir } from '../queue/mail-tree.ts';
import { readState } from '../state.ts';
import { messageKeyState } from '../store/keys.ts';
import { isRead, recordStampAt, stampedSettled } from './record.ts';

export function verifiedWakeRead(input: { home: string; root: string; session: string; seat: string; id: string }, extraFolder?: string): boolean {
  try {
    const key = messageKeyState(input.home);
    if (key.kind !== 'key') return false;
    const claim = currentBriefClaim(readState(join(input.root, '.agents')).sessions[input.session]?.briefs?.[input.seat]);
    const binding = claim?.id === input.id ? briefBindingOf(claim) : undefined;
    const context = { root: input.root, session: input.session, to: input.seat };
    const folders = [seatDropDir(input.root, input.session, input.seat), ...(extraFolder === undefined ? [] : [extraFolder])];
    return folders.some(folder => binding === undefined && recordStampAt(folder, input.id) !== false
      ? stampedSettled(folder, input.id, context, key.key)
      : isRead(folder, input.id, context, key.key, binding));
  } catch { return false; }
}

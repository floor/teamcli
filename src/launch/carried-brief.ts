// The read of a general brief a launch handed to the seat's conversation. The app-server accepted
// the brief in that thread's standing instructions, so no model turn is owed for it: the launch
// writes the same signed, claim-bound read receipt an `inbox_read` of the brief writes, naming
// itself as the reader. The receipt proves the conversation holds the text. It does not prove the
// model has acted on it.
import { currentBriefClaim, markBriefCarried } from './general-brief.ts';
import { readMessage } from '../mcp/inbox.ts';
import { seatDropDir } from '../queue/mail-tree.ts';
import { readState } from '../state.ts';

export const CARRIED_BRIEF_READ_BY = 'launch:standing-instructions';

export function recordCarriedBrief(input: { dir: string; root: string; session: string; seat: string; home: string }): boolean {
  if (!markBriefCarried(input.dir, input.session, input.seat)) return false;
  const claimNow = () => {
    try {
      return currentBriefClaim(readState(input.dir).sessions[input.session]?.briefs?.[input.seat]);
    } catch {
      return null;
    }
  };
  const claim = claimNow();
  if (claim === null) return false;
  try {
    const read = readMessage(
      { dropDir: seatDropDir(input.root, input.session, input.seat), root: input.root, session: input.session, seat: input.seat, readBy: CARRIED_BRIEF_READ_BY },
      claim.id,
      input.home,
      { claim: claimNow },
    );
    return read.ok || read.served === 'already-served';
  } catch {
    return false;
  }
}

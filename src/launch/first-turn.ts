// Whether a launch has real work for a seat's first turn. A fresh seat takes its rules as standing
// instructions and starts idle, so mail already waiting for it would sit until the next wake. Such
// a seat is launched with a short inbox prompt: its first turn is that mail.
import { GENERAL_BRIEF_FROM } from './general-brief.ts';
import { listUnread } from '../mcp/inbox.ts';
import { seatDropDir } from '../queue/mail-tree.ts';
import { rulesLineWithMail } from './rules-file.ts';

/** Whether anything other than the launch's own general brief waits in the seat's inbox. The brief
 *  travels in the seat's standing instructions. A folder that cannot be read counts as mail: the seat
 *  then takes a turn on its inbox, which loses nothing. */
export function mailWaits(root: string, session: string, seat: string, home: string): boolean {
  try {
    const waiting = listUnread(seatDropDir(root, session, seat), { to: seat, root, session }, home, undefined, undefined, { queue: 'skip' });
    return waiting.some((message) => message.from !== GENERAL_BRIEF_FROM);
  } catch {
    return true;
  }
}

/** A seat's rules delivery when mail waits: marked, and its typed line asks for that mail to be
 *  acted on, so a resumed seat, which takes that line as its first turn, does not answer `Ready.` */
export function withFirstTurn<T extends { rulesFile?: { path: string; line: string; firstTurn?: true; mailWaits?: true } }>(
  delivery: T,
  root: string,
  session: string,
  seat: string,
  home: string,
): T {
  if (delivery.rulesFile === undefined || !mailWaits(root, session, seat, home)) return delivery;
  return { ...delivery, rulesFile: { ...delivery.rulesFile, line: rulesLineWithMail(delivery.rulesFile.line), mailWaits: true } };
}

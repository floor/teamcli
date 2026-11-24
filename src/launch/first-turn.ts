// Whether a launch has real work for a seat's first turn. A fresh seat takes its rules as standing
// instructions and starts idle, so mail already waiting for it would sit until the next wake. Such
// a seat is launched with a short inbox prompt: its first turn is that mail.
import { GENERAL_BRIEF_FROM } from './general-brief.ts';
import { listUnread, peekMessage } from '../mcp/inbox.ts';
import { seatDropDir } from '../queue/mail-tree.ts';
import { RUNTIME_WAKE_MAX } from '../send/readable-wake.ts';
import { MAIL_FIRST_TURN, rulesLineWithMail } from './rules-file.ts';

/** The ids of the mail waiting in the seat's inbox, oldest first, other than the launch's own
 *  general brief, which travels in the seat's standing instructions. Null when the folder cannot
 *  be read. */
function waitingMail(root: string, session: string, seat: string, home: string): string[] | null {
  try {
    const waiting = listUnread(seatDropDir(root, session, seat), { to: seat, root, session }, home, undefined, undefined, { queue: 'skip' });
    return waiting.filter((message) => message.from !== GENERAL_BRIEF_FROM).map((message) => message.id);
  } catch {
    return null;
  }
}

/** Whether anything other than the launch's own general brief waits in the seat's inbox. A folder
 *  that cannot be read counts as mail: the seat then takes a turn on its inbox, which loses nothing. */
export function mailWaits(root: string, session: string, seat: string, home: string): boolean {
  const waiting = waitingMail(root, session, seat, home);
  return waiting === null || waiting.length > 0;
}

/**
 * The first turn for mail that waits when a launched seat is ready: the copy of each message that
 * the seat's own inbox read would show, so it can answer at once instead of spending model turns
 * finding and reading it. A copy is not a read: each message stays unread until the seat settles
 * it. Copies that would pass `limit` bytes, and any message that cannot be shown, are left in the
 * inbox, and the turn then ends by saying mail waits. Null when nothing waits.
 */
export function mailFirstTurn(root: string, session: string, seat: string, home: string, limit: number = RUNTIME_WAKE_MAX): string | null {
  const waiting = waitingMail(root, session, seat, home);
  if (waiting === null) return MAIL_FIRST_TURN;
  if (waiting.length === 0) return null;
  const target = { dropDir: seatDropDir(root, session, seat), root, seat, session };
  const copies: string[] = [];
  let left = false;
  for (const id of waiting) {
    const shown = peekMessage(target, id, home, []);
    if (!shown.ok) {
      left = true;
      continue;
    }
    if (Buffer.byteLength([...copies, shown.body].join('\n\n'), 'utf8') > limit) {
      left = true;
      break;
    }
    copies.push(shown.body);
  }
  if (!left) return copies.length === 0 ? MAIL_FIRST_TURN : copies.join('\n\n');
  // Something stays in the inbox: the turn says so, and drops copies until that line fits.
  while (copies.length > 0 && Buffer.byteLength([...copies, MAIL_FIRST_TURN].join('\n\n'), 'utf8') > limit) copies.pop();
  return [...copies, MAIL_FIRST_TURN].join('\n\n');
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

import { classifyComposer, readBox, readFoldMark, readScreen } from '../watch/screen.ts';

const POINTER = /^team: ([1-9][0-9]*) unread message(s?) waiting — read them all with: team drops --read --seat (\S+)$/;
const bare = (text: string): string => text.replace(/ \[w:[0-9a-f]{4}\]$/, '');

/** The exact canonical pointer's seat, including singular/plural agreement. No trimming. */
export function ownPointerSeat(text: string): string | null {
  const found = POINTER.exec(bare(text));
  return found !== null && (found[1] === '1') === (found[2] === '') ? found[3]! : null;
}

/** Existing wake-line identity, also used for recorded non-pointer triggers. */
export function isOwnWakeLine(text: string, seat: string, recorded: () => readonly string[]): boolean {
  const found = POINTER.exec(bare(text));
  if (found !== null) return found[3] === seat && (found[1] === '1') === (found[2] === '');
  return recorded().includes(bare(text));
}

/** The captured Codex pointer frame: one complete input row and at most its one extra empty
 *  padding row. Content proof only: callers must separately refuse working/dialog screens
 *  before a key. Other CLIs and wrapped, folded or incomplete boxes gain no exception. */
export function ownPointerInBox(cli: string, seat: string, screen: string | null | undefined): string | null {
  if (cli !== 'codex' || !screen || readFoldMark(cli, screen)) return null;
  const kind = readScreen(cli, screen).kind;
  if (kind !== 'unsent' && !(kind === 'working' && classifyComposer(cli, screen.split('\n')).kind === 'unsent')) return null;
  const box = readBox(cli, screen);
  // Codex's measured prompt is at column zero, with its one separator before text. Extra
  // leading characters/spaces are a draft, even though readBox strips the input indent.
  if (box === null || box.indent !== 2 || box.rows.length > 1 || box.rows.some((row) => row !== '')) return null;
  return ownPointerSeat(box.first) === seat ? box.first : null;
}

/** Exact expected pointer, with the same observation proof used by clear and restart. */
export function holdsOwnPointer(cli: string, line: string, screen: string | null | undefined): boolean {
  const seat = ownPointerSeat(line);
  return seat !== null && ownPointerInBox(cli, seat, screen) === line;
}

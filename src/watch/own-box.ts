// Text in a seat's box that TeamCLI itself typed, never a person's draft. A typed line whose Enter
// did not land stays in the box; the watch and `team status` must not call it somebody's unsent
// input, and the watch takes it back out (src/watch/unread.ts).
//
// Each kind is proven, never guessed from loose words:
// - `exit`: exactly the profile's exit text, which only a typed stop ever put there (stops no
//   longer type: src/launch/stop-signal.ts);
// - `wake`: exactly this seat's pointer line, or a wake line the seat's wake attempts recorded
//   (`sentWakeLines`), with or without its attempt token (`isOwnWakeLine`);
// - `rules`: exactly the rules line TeamCLI types at a launch, naming a rules file whose SHA-256
//   still begins with the hash the line names: the file on disk is the record of that line.
// Any other text, or the same words with anything before or after them, is a draft.
import { readFileSync } from 'node:fs';
import { profileFor } from '../profiles/profile.ts';
import { captureDraft } from '../send/deliver.ts';
import { isOwnWakeLine } from '../send/typed-wake.ts';
import { rulesFileHash } from '../launch/rules-file.ts';

export type OwnBox = 'exit' | 'wake' | 'rules';

const RULES_LINE = /^Read (\/\S+) \(sha256 ([0-9a-f]{12})\): your standing rules for this session[;.]/;

function rulesLineProven(text: string): boolean {
  const found = RULES_LINE.exec(text);
  if (found === null) return false;
  try {
    return rulesFileHash(readFileSync(found[1]!, 'utf8')) === found[2];
  } catch {
    return false;
  }
}

/** What TeamCLI typed that the box holds whole, or null for a draft, an empty box, or a box that
 *  cannot be read. `recorded` lists the wake lines this seat's attempts recorded. */
export function ownBoxText(cli: string, seat: string, screen: string | null | undefined, recorded: () => readonly string[] = () => []): { kind: OwnBox; text: string } | null {
  if (screen === null || screen === undefined || screen === '') return null;
  const drawn = captureDraft(cli, screen);
  if (!('text' in drawn)) return null;
  const text = drawn.text.trim();
  if (text === '') return null;
  const exit = profileFor(cli)?.exit ?? null;
  if (exit !== null && text === exit) return { kind: 'exit', text };
  if (isOwnWakeLine(text, seat, recorded)) return { kind: 'wake', text };
  if (rulesLineProven(text)) return { kind: 'rules', text };
  return null;
}

/** The words a report or a status row uses for it. */
export function ownBoxWords(kind: OwnBox): string {
  if (kind === 'exit') return "TeamCLI's own exit text, left by an earlier typed stop";
  if (kind === 'wake') return "TeamCLI's own wake line, not submitted";
  return "TeamCLI's own rules line, not submitted";
}

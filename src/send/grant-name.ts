// The default name of a send grant, one pure function: `team grant --send` names the record with
// it when no --name is given, and the owner's card reads it to tell a default name from a chosen
// one (src/client/approval-card.ts). No file, key or grant code is read here.

/** The default name of a send grant: the pair as one slug, `seat-at-team-to-seat-at-team`, with
 *  the file-name alphabet and the 64-character cap. A pair whose slug empties falls back to a
 *  fixed word; the writer still checks it against the folder. */
export function sendGrantNameOf(from: string, to: string): string {
  const slug = (side: string): string =>
    side
      .trim()
      .toLowerCase()
      .replace(/@/g, '-at-')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const joined = `${slug(from)}-to-${slug(to)}`.replace(/-+$/g, '');
  if (joined === '' || joined === '-to-') return 'send-grant';
  return joined.slice(0, 64).replace(/-+$/g, '') || 'send-grant';
}

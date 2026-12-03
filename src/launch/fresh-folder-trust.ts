import { plainText } from './plain.ts';

/** Claude Code's measured startup question for the exact workspace path. Any other option,
 * missing path or footer, or content below the confirmation is a different screen. */
export function freshFolderTrustChoice(screen: string | null, folder: string, home?: string): 'exit' | 'trust' | null {
  if (screen === null) return null;
  const rows = plainText(screen).split('\n').map((row) => row.trim()).filter(Boolean);
  if (rows.at(-1) !== 'Enter to confirm · Esc to cancel') return null;
  const header = rows.lastIndexOf('Accessing workspace:');
  if (header < 0 || header + 3 >= rows.length) return null;
  const labelled = rows[header + 1];
  const short = home !== undefined && folder.startsWith(home + '/') ? '~' + folder.slice(home.length) : folder;
  if (labelled !== folder && labelled !== short) return null;
  const body = rows.slice(header + 2, -3).join(' ');
  if (!body.startsWith('Quick safety check: Is this a project you created or one you trust?')
    || !/Claude Code'll be able to read, edit, and execute files here\. Security guide$/.test(body)
    || rows.slice(header + 2, -3).some((row) => /^❯|^(?:\d+\.\s|Yes,|No,)/.test(row))) return null;
  const no = rows.at(-3);
  const yes = rows.at(-2);
  if (no === '❯ No, exit' && yes === 'Yes, I trust this folder') return 'exit';
  if (no === 'No, exit' && yes === '❯ Yes, I trust this folder') return 'trust';
  return null;
}

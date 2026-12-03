import { plainText } from './plain.ts';

/** Claude Code's measured startup question for the exact workspace path. Any other option,
 * missing path or footer, or content below the confirmation is a different screen. */
export function freshFolderTrustChoice(screen: string | null, folder: string, home?: string, cli = 'claude-code'): 'exit' | 'trust' | null {
  if (screen === null) return null;
  const rows = plainText(screen).split('\n').map((row) => row.trim()).filter(Boolean);
  const short = home !== undefined && folder.startsWith(home + '/') ? '~' + folder.slice(home.length) : folder;
  if (cli === 'codex') return codexTrustChoice(rows, folder, short);
  if (cli !== 'claude-code') return null;
  if (rows.at(-1) !== 'Enter to confirm · Esc to cancel') return null;
  const header = rows.lastIndexOf('Accessing workspace:');
  if (header < 0 || header + 3 >= rows.length) return null;
  const labelled = rows[header + 1];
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

const CODEX_QUESTION = 'Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. '
  + 'Folder settings can run code automatically, even without a model request. Continue only if you trust these files. '
  + 'Your trust decision will be saved.';

/** The Codex folder-only prompt read on both hosts. The path is one row and Trust is already
 * selected. Only the warning paragraph wraps differently with the pane width. */
function codexTrustChoice(rows: string[], folder: string, short: string): 'trust' | null {
  if (rows.at(-3) !== '› 1. Trust and continue') return null;
  const end = rows.slice(-2).join('\n');
  if (end !== '2. Back to Agent Command Center\nenter continue · esc back'
    && end !== '2. Quit\nenter continue · esc quit') return null;
  const start = rows.findLastIndex((row) => row.startsWith('Trust this folder?'));
  if (start < 2 || rows[start - 2] !== 'Folder access'
    || (rows[start - 1] !== folder && rows[start - 1] !== short)) return null;
  return rows.slice(start, -3).join(' ') === CODEX_QUESTION ? 'trust' : null;
}

// Permission choice adapter, from the numbered options and footer in
// test/fixtures/claude-code/2.1.289/permission-create-{plain,ansi}.txt,
// 2.1.289/permission-read-wide-plain.txt, 2.1.299/permission.txt and
// test/fixtures/codex/0.167.0/permission.txt (explicit y/esc option keys).
// 2.1.346 permission-edit.txt, permission-bash.txt and permission-keys.json record each
// measured digit: edit 1/2/3 and Bash 1/2. The broader edit option 2 remains unanswerable.
// A key belongs to a specific option row; persistent approval has no permitted key.
import { createHash } from 'node:crypto';
import { plainLine, plainText } from '../launch/plain.ts';
import { readScreen } from '../watch/screen.ts';
import { stripSgr } from '../ansi.ts';

export type PermissionPrompt = {
  kind: 'permission' | 'login' | 'trust';
  question: string;
  /** Grok's displayed action and literal command, read separately without inferring scope. */
  action?: string;
  command?: string | null;
  selectedOption?: string | null;
  /** Choices with no printed number remain visible but have no invented number or key. */
  unnumberedOptions?: { label: string; selected: boolean }[];
  fingerprint: string;
  options: { option: string; label: string; key: string | null }[];
  target: string | null;
  complete: boolean;
};

/** Versions with real permission captures. A newer binary needs a captured record, never an
 * inferred key. These are deliberately independent of the model's version in the team file. */
export function permissionVersionSupported(cli: string, printed: string | null): boolean {
  if (printed === null) return false;
  const version = /(?:^|\s)(\d+\.\d+\.\d+)(?:\s|$)/.exec(printed)?.[1];
  const captured: Readonly<Record<string, readonly string[]>> = {
    'claude-code': ['2.1.289', '2.1.299', '2.1.302', '2.1.346'],
    codex: ['0.157.0', '0.161.0', '0.167.0'],
  };
  return version !== undefined && captured[cli]?.includes(version) === true;
}
/** Read-only excerpts have a hard cap; a cut block is never actionable. Fingerprints include
 * the displayed action/diff as well as the question and all options, not the turn above it. */
export function readPermissionPrompt(cli: string, screen: string | undefined, screenKind?: string): PermissionPrompt | null {
  if (screen === undefined) return null;
  const text = plainText(screen);
  const classified = screenKind ?? readScreen(cli, screen).kind;
  const kind = classified === 'login' ? 'login' : classified === 'trust' ? 'trust'
    : classified === 'permission' ? 'permission' : null;
  if (kind === null) return null;
  if (cli === 'grok' && kind === 'permission') return readGrokPermission(screen, text);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  // Captured numbered dialogs only. A CLI without this adapter is still reported, but receives
  // no key. The numbered rows and Esc footer are the Claude captures' own recorded vocabulary.
  const lines = text.split('\n').map(line => cli === 'claude-code' || cli === 'codex' ? line
    : line.replace(/^\s*│\s?/, '').replace(/\s*│\s*$/, ''));
  const firstOption = lines.findLastIndex(line => /^\s*[❯›>●]?\s*1\.\s/.test(line));
  const header = lines.slice(0, firstOption).findLastIndex(line => /^\s*[─━]{8,}\s*$/.test(line));
  const block = firstOption < 0 ? text : lines.slice(Math.max(0, header)).join('\n');
  const before = lines.slice(Math.max(0, header), firstOption);
  const question = (cli === 'codex' ? before.findLast(line => line.trim() === 'Would you like to run the following command?') : undefined)?.trim()
    ?? before.findLast(line => /\?\s*$/.test(line))?.trim()
    ?? (kind === 'login' ? 'Login, account or credential dialog' : kind === 'trust' ? 'Folder-trust dialog' : 'Unreadable permission question');
  const options: PermissionPrompt['options'] = [];
  const footer = (line: string) => /^(?:Esc to cancel · Tab to amend|tab to amend · esc to cancel|Press enter to confirm or esc to cancel)$/.test(line.trim());
  if (firstOption >= 0) {
    for (const line of lines.slice(firstOption)) {
      if (footer(line)) break;
      const match = /^\s*[❯›>●]?\s*([1-9])\.\s+(.+)$/.exec(line);
      if (match) {
        const label = match[2]!.trim();
        options.push({ option: match[1]!, label: plainLine(label).slice(0, 256),
          key: kind !== 'permission' ? null
            : cli === 'claude-code' && /^(Yes|No|Yes, but ask again next time|No, and ask again next time)$/.test(label) ? match[1]!
              : cli === 'codex' && label === 'Yes, proceed (y)' ? 'y'
                : cli === 'codex' && label === 'No, and tell Codex what to do differently (esc)' ? 'escape' : null });
      } else if (options.length && line.trim()) {
        const last = options.at(-1)!; last.label = plainLine(`${last.label} ${line.trim()}`).slice(0, 256); last.key = null;
      }
    }
  }
  const create = /^Do you want to create (.+)\?$/.exec(question);
  // A file-create dialog supplies both a header path and a question path. Both must agree.
  const at = before.findLastIndex(line => /^\s*Create file\s*$/.test(line));
  const shown = at < 0 ? null : before[at + 1]?.trim();
  const edit = /^Do you want to make this edit to (.+)\?$/.exec(question);
  const editAt = before.findLastIndex(line => /^\s*Edit file\s*$/.test(line));
  const edited = editAt < 0 ? null : before[editAt + 1]?.trim();
  const read = question === 'Allow this read outside the working directories?'
    ? before.map(line => /^\s*Read\(([^\n]+)\)\s*$/.exec(line)).filter(match => match !== null) : [];
  // The tool command capture names exactly one literal operand. Shell syntax, flags and any
  // other tool command prove no filesystem scope and receive no target here.
  const touch = cli === 'codex' && question === 'Would you like to run the following command?'
    ? before.map(line => /^\s*\$ touch ([A-Za-z0-9_./-]+)\s*$/.exec(line)).filter(match => match !== null) : [];
  const bashAt = before.findIndex(line => line.trim() === 'Bash command');
  const fences = before.flatMap((line, index) => index > bashAt && /^\s*╌{8,}\s*$/.test(line) ? [index] : []);
  const command = fences.length === 2 ? before.slice(fences[0]! + 1, fences[1]).map(line => line.trim()).filter(Boolean) : [];
  const bashTouch = cli === 'claude-code' && question === 'Do you want to proceed?' && bashAt === 1
    && lines.filter(line => line.trim() === 'Bash command').length === 1 && command.length === 1
    ? /^touch ([A-Za-z0-9_./-]+)$/.exec(command[0]!) : null;
  const target = create !== null && shown === create[1] ? create[1]!
    : edit !== null && edited === edit[1] ? edit[1]!
    : read.length === 1 ? read[0]![1]!
      : touch.length === 1 && !touch[0]![1]!.startsWith('-') ? touch[0]![1]!
        : bashTouch !== null && !bashTouch[1]!.startsWith('-') ? bashTouch[1]! : null;
  const complete = kind === 'permission' && (cli === 'claude-code' || cli === 'codex') && block.length <= 8192 && question.length <= 512
    && options.length >= 2 && options.length <= 9 && new Set(options.map(option => option.option)).size === options.length
    && options.every((option, index) => option.option === String(index + 1))
    && !before.some(line => /^\s*[❯›>●]?\s*[1-9]\.\s/.test(line))
    && footer(block.trim().split('\n').at(-1) ?? '')
    && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/u.test(stripSgr(screen));
  return { kind, question: plainLine(question).slice(0, 512), fingerprint: hash(`${cli}\0${kind}\0${block}`),
    options: options.slice(0, 9), target, complete };
}

/** Read Grok's command-approval frame, never its select counter as a choice or key. The
 * supplied synthetic layout proves text and selection only; answering still needs real key
 * captures and the existing scope/admission gates. A wrapped or partial command is incomplete. */
function readGrokPermission(raw: string, text: string): PermissionPrompt {
  const lines = text.split('\n');
  const title = /^\s*(?:[┃│]\s*)?›\s+(.+)$/;
  const commandRow = /^\s*(?:[┃│]\s*)?│ ?(.*)$/;
  const choice = /^\s*(?:[┃│]\s*)?(?:([1-9])\s+)?\(([○●])\)\s+(.+)$/;
  const footer = /^\s*(?:[┃│]\s*)?([1-9])\/([1-9]):select\s*│\s*Tab:next option(?:\s*│.*)?$/;
  const end = lines.findLastIndex(line => footer.test(line));
  const start = lines.slice(0, end < 0 ? undefined : end).findLastIndex(line => title.test(line));
  const block = lines.slice(Math.max(0, start), end < 0 ? undefined : end + 1).join('\n');
  const action = start < 0 ? '' : title.exec(lines[start]!)![1]!;
  const options: PermissionPrompt['options'] = [];
  const unnumberedOptions: NonNullable<PermissionPrompt['unnumberedOptions']> = [];
  const commands: string[] = []; const selected: (string | null)[] = [];
  let bodyComplete = start >= 0;
  for (const line of lines.slice(Math.max(0, start + 1), end < 0 ? undefined : end)) {
    if (/^\s*[┃│]?\s*$/.test(line)) continue;
    const option = choice.exec(line);
    if (option) {
      const label = plainLine(option[3]!).slice(0, 256);
      if (option[3]!.length > 256) bodyComplete = false;
      if (option[1]) options.push({ option: option[1], label, key: null });
      else unnumberedOptions.push({ label, selected: option[2] === '●' });
      if (option[2] === '●') selected.push(option[1] ?? null);
      continue;
    }
    if (options.length === 0 && unnumberedOptions.length === 0) {
      const command = commandRow.exec(line);
      if (command) { commands.push(command[1]!); continue; }
      if (/^\s*(?:[┃│]\s*)?←\s+.+$/.test(line)) continue;
    }
    bodyComplete = false;
  }
  const command = commands.length === 1 ? commands[0]! : null;
  const question = plainLine(action + (command === null ? '' : `: ${command}`));
  const visible = options.length + unnumberedOptions.length;
  const count = end < 0 ? null : footer.exec(lines[end]!);
  const complete = bodyComplete && command !== null && command.trim() !== '' && command.length <= 2048
    && action.length <= 512 && question.length <= 512 && block.length <= 8192
    && options.length >= 2 && visible <= 9 && count !== null && Number(count[2]) === visible
    && lines[end]!.includes('Ctrl+c:cancel') && lines.slice(end + 1).every(line => line.trim() === '')
    && selected.length === 1 && options.every((option, index) => index === 0 || Number(option.option) > Number(options[index - 1]!.option))
    && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/u.test(stripSgr(raw));
  return { kind: 'permission', question: (question || 'Unreadable permission question').slice(0, 512),
    action: plainLine(action).slice(0, 512), command: command === null ? null : command.slice(0, 2048),
    selectedOption: selected.length === 1 ? selected[0]! : null,
    unnumberedOptions: unnumberedOptions.slice(0, 9), options: options.slice(0, 9), target: null, complete,
    fingerprint: createHash('sha256').update(`grok\0permission\0${block}`).digest('hex') };
}

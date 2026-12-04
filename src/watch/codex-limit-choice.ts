import { stripSgr } from '../ansi.ts';

export const CODEX_MODEL_SWITCH = 'needs a choice: rate-limit model switch';

const CHOICE_ROWS = [
  /^Approaching rate limits$/,
  /^Switch to gpt-6-luna for lower credit usage\?$/,
  /^1\. Switch to gpt-6-luna\s+Fast and affordable model for easier tasks\.$/,
  /^2\. Keep current model$/,
  /^3\. Keep current model \(never show again\)\s+Hide future rate limit reminders about switching models$/,
  /^enter select · esc back$/,
];

/** The exact measured terminal chooser at the bottom of the viewport, with one selection. */
export function codexModelSwitchSelection(frame: string | null): number | null {
  if (frame === null) return null;
  const rows = stripSgr(frame).split('\n').map((row) => row.trim()).filter(Boolean).slice(-CHOICE_ROWS.length);
  if (rows.length !== CHOICE_ROWS.length) return null;
  let selected: number | null = null;
  for (const [index, rule] of CHOICE_ROWS.entries()) {
    const row = rows[index]!;
    if (row.startsWith('›')) {
      if (selected !== null || index < 2 || index > 4) return null;
      selected = index - 1;
    }
    if (!rule.test(row.replace(/^›\s*/, ''))) return null;
  }
  return selected;
}

/** Select the temporary Keep current model option. Only Enter on a freshly verified option
 *  2 can submit a choice. A changed frame or lost pane ownership stops the attempt. */
export async function keepCodexModel(input: {
  read(): Promise<string | null>;
  owns(): boolean;
  key(key: 'down' | 'enter'): Promise<boolean>;
  settle(): Promise<void>;
}): Promise<boolean> {
  const selected = codexModelSwitchSelection(await input.read());
  if (selected === null || selected === 3 || !input.owns()) return false;
  if (selected === 1) {
    if (!await input.key('down')) return false;
    await input.settle();
  }
  if (codexModelSwitchSelection(await input.read()) !== 2 || !input.owns()) return false;
  return input.key('enter');
}

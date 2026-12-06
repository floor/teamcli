import { stripSgr } from '../ansi.ts';
import type { Screen } from './screen.ts';

/** The reason the Codex profile's rate-limit rule gives its "Approaching rate limits" chooser
 *  (src/profiles/codex.yaml). */
export const CODEX_MODEL_SWITCH = 'needs a choice: rate-limit model switch';

/** Whether a classified screen is Codex's rate-limit model chooser: a prompt the seat's lead
 *  answers, not a quota wall. Only the Codex profile's rule gives this reason. */
export function isCodexModelChooser(screen: Screen): boolean {
  return screen.kind === 'rate limit' && screen.reason === CODEX_MODEL_SWITCH;
}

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

/** The answer a lead is told to choose: the temporary keep, which leaves the seat on the model
 *  its file declares and asks again at the next nudge. */
export const CODEX_KEEP_MODEL = '2. Keep current model';

/**
 * The one notice a seat at the chooser raises, to its lead alone. The watch never types into a
 * pane, so the chooser waits until someone answers it. A model chooser is not a permission, a
 * login or a trust prompt: a lead may choose the option in the seat's pane under the team rules.
 */
export function codexModelSwitchNotice(seat: string): string {
  return `${seat} waits at Codex's "Approaching rate limits" model chooser, and the watch does not answer it; recommended answer: ${CODEX_KEEP_MODEL}`;
}

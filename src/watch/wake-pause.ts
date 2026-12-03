// A paused seat, or a seat of a paused team, takes no typed wake. The pause says "finish the step
// you are on and take nothing new", so a pointer into its pane every pass only spends turns (and,
// on a seat that is out of quota or full, a failing turn each time). Its mail stays in the inbox
// and the next pass after `team resume` serves it as before.
//
// The team's lead and the entity's main orchestrator are not held by a team-wide pause: the lead
// is who resumes the team, and its own pane is where that word arrives. A lead paused on its own
// (`team pause <lead>`) is held like any other seat.
//
// The hold is said once per hold period in the team log, never once per pass: a dot-named record
// beside the seat's mail keeps the hold that was logged (the pause's instant, or the screen that
// holds the wake: a usage or context wall, a provider error), so a later hold is logged again.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import type { PauseRecord } from '../state.ts';

export type WakePause = { scope: 'seat' | 'team'; pause: PauseRecord };

/** The pause that holds this seat's typed wakes, or null. `exempt` names the seats a team-wide
 *  pause leaves wakeable: the lead and the main orchestrator. A seat's own pause always holds. */
export function wakePauseOf(
  state: { pause?: PauseRecord; seat_pauses?: Record<string, PauseRecord> } | null,
  seat: string,
  exempt: boolean,
): WakePause | null {
  if (state === null) return null;
  const own = state.seat_pauses?.[seat];
  if (own !== undefined) return { scope: 'seat', pause: own };
  if (state.pause !== undefined && !exempt) return { scope: 'team', pause: state.pause };
  return null;
}

/** The dot-named record of the hold last logged for this seat (a pause, or a screen that takes no
 *  wake): never read as a message. */
export function wakeHoldPath(dropDir: string): string {
  return join(dropDir, '.wake-hold.json');
}

/** True when this hold (`key`) has not been logged yet, and records it as logged. One record per
 *  seat: a different hold is logged again, and so is the same one after `endHold`. An unwritable
 *  record says the hold again next pass rather than never. */
export function firstHold(dropDir: string, key: string, name = '.wake-hold.json'): boolean {
  const path = join(dropDir, name);
  try {
    if ((JSON.parse(readFileSync(path, 'utf8')) as { hold?: unknown }).hold === key) return false;
  } catch {
    // No record yet, or one that cannot be read: this is the first hold.
  }
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, `${JSON.stringify({ hold: key })}\n`, { mode: 0o600 });
    renameSync(next, path);
  } catch {
    // Said again next pass.
  }
  return true;
}

/** The hold is over (the seat is wakeable again): the next hold is logged. */
export function endHold(dropDir: string): void {
  try {
    unlinkSync(wakeHoldPath(dropDir));
  } catch {
    // Nothing was held.
  }
}

/** True when this pause's hold has not been logged yet. A later pause (a new instant) is logged
 *  again. */
export function firstHoldOfPause(dropDir: string, held: WakePause): boolean {
  return firstHold(dropDir, `pause:${held.scope}:${held.pause.at}`);
}

/** The screens that hold a wake and are logged as held: a usage or context wall and a provider
 *  error. Dialogs and unrecognised screens have reports of their own. */
export function heldScreenKey(screen: { kind: string; reason?: string }): string | null {
  if (screen.kind !== 'rate limit' && screen.kind !== 'provider error') return null;
  return `screen:${screen.kind}:${screen.reason ?? ''}`;
}

/** The team-log line for a wake a screen held. */
export function wakeScreenWords(screen: { kind: string; reason?: string }, unread: number): string {
  const what = screen.reason === undefined ? screen.kind : `${screen.kind}: ${screen.reason}`;
  return `typed wakes held: the screen reads ${what}; ${String(unread)} unread message${unread === 1 ? ' stays' : 's stay'} in the inbox`;
}

/** The team-log line for a held wake. */
export function wakePauseWords(held: WakePause, unread: number): string {
  const whose = held.scope === 'seat' ? 'the seat is paused' : 'the team is paused';
  return `typed wakes held: ${whose} (paused since ${held.pause.at} by ${held.pause.by}); ${String(unread)} unread message${unread === 1 ? ' stays' : 's stay'} in the inbox until \`team resume\``;
}

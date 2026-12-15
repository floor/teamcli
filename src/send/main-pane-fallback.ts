// The owner's pane. The entity's main orchestrator runs in it, so a typed line there is the last
// resort of a message whose other routes did not reach it, and this module is the one place that
// says when. A `team send`, a reply and a daemon wake never type there: they keep the message and
// leave it to the watch, which alone can see that a push stayed unconfirmed past its bound.
//
// The line may go only when all of these hold: a push was tried and is unconfirmed past
// `MAIN_PANE_PUSH_BOUND_MS`; the screen reads as an empty idle prompt, so no dialog, permission or
// login prompt is up, no text is in the box and the screen could be read; this message has had no
// line; and fewer than `MAIN_PANE_LINES_PER_HOUR` lines went into this pane in the last hour. The
// attempt is written down before its first key and appears in `team trace`. The line is a pointer
// (`pointerLine`), never a body. No key clears, restores or submits anything else in this pane.
// A person's pane that is not the main orchestrator's takes no typed line at all.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTeamConfigForMail } from '../file/team-config.ts';
import type { TeamFile } from '../file/types.ts';
import { renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { readScreen } from '../watch/screen.ts';
import { skipsAllTypedWakes } from './idle-by-design.ts';
import type { HistoryEntry } from './history.ts';

/** How long a push may stay unconfirmed before the last resort: the channel's own overdue bound
 *  (`CHANNEL_OVERDUE_MS`), the point at which any other seat would be owed a pointer. */
export const MAIN_PANE_PUSH_BOUND_MS = 90_000;

/** The most last-resort lines one owner's pane takes in any hour. */
export const MAIN_PANE_LINES_PER_HOUR = 2;

const HOUR_MS = 60 * 60_000;

/** The legs that reach a seat without a key. */
const PUSH_LEGS: ReadonlySet<string> = new Set(['channel', 'socket', 'native', 'webhook', 'session']);

/** The entity's main orchestrator: the orchestrator of the team whose project is the entity,
 *  found by its role in the signed team file and never guessed from a pane. */
export function isMainOrchestrator(team: Pick<TeamFile, 'entity' | 'project' | 'orchestrator'>, seat: string): boolean {
  return team.entity !== null && team.project === team.entity && seat === team.orchestrator;
}

/**
 * The one question every path that would type into a seat asks first. A send, a reply and a
 * daemon wake call it and stop on any answer: only the watch's last-resort pointer below goes on
 * for the main orchestrator. A team file that cannot be read protects the pane.
 */
export function typedPaneRefusal(root: string, home: string, seat: string): string | null {
  let team: TeamFile;
  try {
    const loaded = readTeamConfigForMail(root, { home });
    if (!loaded.ok) return `${seat}: its team file cannot be read, so its pane is treated as protected; nothing was typed`;
    team = loaded.team;
  } catch {
    return `${seat}: its team file cannot be read, so its pane is treated as protected; nothing was typed`;
  }
  const declared = team.seats.find((one) => one.name === seat);
  if (declared?.human === true) return `${seat}: the pane is a person's; nothing was typed`;
  if (skipsAllTypedWakes(declared)) {
    const label = declared!.watchWake === false
      ? 'watch_wake: off'
      : declared!.assistant === true
        ? 'assistant'
        : declared!.parked === true
          ? 'parked'
          : declared!.role;
    return `${seat}: the seat is idle by design (${label}); only the daily digest applies, nothing was typed`;
  }
  if (isMainOrchestrator(team, seat)) {
    return `${seat}: the main orchestrator's pane takes a typed line only as the watch's last resort, once its push stays unconfirmed; nothing was typed`;
  }
  return null;
}

/** When a route other than a key was tried for this message: the time of its first history line,
 *  when that line names a push leg or a walk whose legs did not take it. Null: nothing was tried. */
export function pushTriedAtOf(line: Pick<HistoryEntry, 'ts' | 'via' | 'failed'> | undefined): number | null {
  if (line === undefined) return null;
  const pushed = (line.via !== undefined && PUSH_LEGS.has(line.via)) || (line.failed?.length ?? 0) > 0;
  if (!pushed) return null;
  const at = Date.parse(line.ts);
  return Number.isFinite(at) ? at : null;
}

type Ledger = { lines: { id: string; at: number }[] };

export function mainPaneLedgerPath(dropDir: string): string {
  return join(dropDir, '.main-pane-lines.json');
}

/** The ledger as written; empty when it does not exist, null when it cannot be trusted. */
function ledgerOf(dropDir: string): Ledger | null {
  let text: string;
  try {
    text = readFileSync(mainPaneLedgerPath(dropDir), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { lines: [] } : null;
  }
  try {
    const parsed = JSON.parse(text) as { lines?: unknown };
    if (!Array.isArray(parsed.lines)) return null;
    const lines: Ledger['lines'] = [];
    for (const one of parsed.lines as { id?: unknown; at?: unknown }[]) {
      if (typeof one?.id !== 'string' || typeof one.at !== 'number' || !Number.isFinite(one.at)) return null;
      lines.push({ id: one.id, at: one.at });
    }
    return { lines };
  } catch {
    return null;
  }
}

/** The refusal when the hourly cap alone holds a line back: every other condition held. */
export const MAIN_PANE_CAP_REFUSAL = `the hourly cap of ${String(MAIN_PANE_LINES_PER_HOUR)} lines is reached`;

/** The cap and where it comes from, as the team log says it: like the other wake limits, but
 *  fixed here rather than read from a policy. */
export const MAIN_PANE_CAP_WORDS = `the hourly cap of ${String(MAIN_PANE_LINES_PER_HOUR)} last-resort pointers (fixed for the main orchestrator's pane, not a policy)`;

/** Why the ledger refuses a line for this message now, or null. */
function ledgerRefusal(ledger: Ledger | null, id: string, nowMs: number): string | null {
  if (ledger === null) return 'the record of earlier lines cannot be read';
  if (ledger.lines.some((one) => one.id === id)) return 'this message already had its one line';
  const recent = ledger.lines.filter((one) => one.at > nowMs - HOUR_MS && one.at <= nowMs).length;
  if (recent >= MAIN_PANE_LINES_PER_HOUR) return MAIN_PANE_CAP_REFUSAL;
  return null;
}

export function mainPaneCapToldPath(dropDir: string): string {
  return join(dropDir, '.main-pane-cap-told.json');
}

/** Whether the cap's hold on this message is new: true once per message, when the record of told
 *  messages takes it. A record that cannot be read or written says nothing rather than repeating. */
export function noteCapHeld(dropDir: string, id: string, nowMs: number): boolean {
  const path = mainPaneCapToldPath(dropDir);
  let told: { id: string; at: number }[] = [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { told?: unknown };
    if (!Array.isArray(parsed.told)) return false;
    told = (parsed.told as { id?: unknown; at?: unknown }[]).filter((one): one is { id: string; at: number } => typeof one?.id === 'string' && typeof one.at === 'number');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  if (told.some((one) => one.id === id)) return false;
  const kept = told.filter((one) => one.at > nowMs - 7 * 24 * HOUR_MS);
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, `${JSON.stringify({ told: [...kept, { id, at: nowMs }] })}\n`, { mode: 0o600 });
    renameSync(next, path);
    return true;
  } catch {
    return false;
  }
}

export type LastResortInput = {
  cli: string;
  dropDir: string;
  id: string;
  /** The pane's screen as read now; null when it could not be read. */
  screen: string | null;
  /** `pushTriedAtOf` for this message. */
  pushTriedAt: number | null;
  nowMs: number;
};

/** Why the last-resort line may not go now, or null when every condition holds. */
export function lastResortRefusal(input: LastResortInput): string | null {
  if (input.pushTriedAt === null) return 'no push was tried for this message';
  if (input.nowMs - input.pushTriedAt < MAIN_PANE_PUSH_BOUND_MS) return 'its push is still inside its bound';
  if (input.screen === null) return 'the screen could not be read';
  const kind = readScreen(input.cli, input.screen).kind;
  if (kind === 'unsent') return 'the box holds text';
  if (kind !== 'idle') return `the screen reads ${kind}, not an empty idle prompt`;
  return ledgerRefusal(ledgerOf(input.dropDir), input.id, input.nowMs);
}

/**
 * Records the line before its first key, under the seat lock the caller holds. The record is
 * replaced whole, so a crash leaves the old one or the new one. False types nothing: an attempt
 * that cannot be recorded does not happen. A spent line stays spent even if its keys then fail.
 */
export function spendLastResort(dropDir: string, id: string, nowMs: number): boolean {
  const ledger = ledgerOf(dropDir);
  if (ledgerRefusal(ledger, id, nowMs) !== null || ledger === null) return false;
  // One line per message for as long as the message is kept: only other messages' old lines go.
  const kept = ledger.lines.filter((one) => one.at > nowMs - 7 * 24 * HOUR_MS);
  const path = mainPaneLedgerPath(dropDir);
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, `${JSON.stringify({ lines: [...kept, { id, at: nowMs }] })}\n`, { mode: 0o600 });
    renameSync(next, path);
    return true;
  } catch {
    return false;
  }
}

/** The rule of a seat-status notice. It reaches the main orchestrator through its channel only,
 *  so it never earns a last-resort line. */
export const SEAT_STATUS_RULE = "the daemon's seat-status notice";
export const SEAT_BLOCKED_RULE = "the daemon's blocked-episode notice";
export const STUCK_CHILD_RULE = "the daemon's stuck-child notice";

/** The note on the attempt's history line, which `team trace` prints. */
export const LAST_RESORT_NOTE = 'last-resort pointer to the main orchestrator: its push stayed unconfirmed';

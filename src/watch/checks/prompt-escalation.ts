import { createHash } from 'node:crypto';
import { EVENT_THRESHOLDS } from '../../policy/events.ts';
import { minutes, type Report, type SeatObservation, type TeamCheck } from '../check.ts';

// A prompt that does not clear is a team that stops: the seat waits, nobody below the lead can
// answer, and the lead's own report is one line in a pass. This check keeps the promise that a
// prompt never goes silent (OD-20261213-11): while any seat — worker or lead — stays at a dialog,
// the watch raises `seat.prompt-escalated` after `prompt_escalation_seconds` and re-notifies the
// entity's main orchestrator and the owner every 5 minutes (`DIALOG_RENOTIFY_MS`), carrying an
// incrementing attempt counter and a persistent episode id, until a fresh pane read proves the
// dialog cleared. A prompt that clears drops the spell so a later dialog starts a new episode.
// Nothing here types into a pane: a climb is a report and an event, never a keystroke.
type Prompt = 'permission' | 'plan approval' | 'confirmation' | 'question' | 'vendor notice' | 'rate limit';

/** Re-notification cadence while a seat stays held at a dialog (OD-20261213-11). */
export const DIALOG_RENOTIFY_MS = 5 * 60 * 1000;

/** Persistent episode identifier for one blocking-dialog spell, kept across re-notifications
 *  until a fresh pane read clears the dialog. */
export function dialogEpisodeId(seat: string, prompt: string, since: number): string {
  const safeSeat = seat.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'seat';
  const digest = createHash('sha256').update(`${seat}\0${prompt}\0${String(since)}`).digest('hex').slice(0, 10);
  return `dialog-${safeSeat}-${digest}`;
}

type Spell = {
  prompt: Prompt;
  since: number;
  episode: string;
  attempt: number;
  lastNotifiedAt?: number;
};

/** The prompt a seat is held at, in the words of the at-prompt event the watch publishes: a
 *  permission or trust dialog, the answerable dialogs — a plan approval, a confirmation and the
 *  agent's own question — the CLI's own vendor notice, and a usage limit the screen draws. The
 *  provider error is a block, not a prompt, and is not this check's. */
function promptOf(seat: SeatObservation): Prompt | null {
  if (!seat.running) return null;
  if (seat.attention === 'permission') return 'permission';
  if (seat.attention === 'plan approval') return 'plan approval';
  if (seat.attention === 'confirmation') return 'confirmation';
  if (seat.attention === 'question') return 'question';
  if (seat.attention === 'vendor notice') return 'vendor notice';
  if (!seat.working && seat.screen.kind === 'rate limit') return 'rate limit';
  return null;
}

export const promptEscalation: TeamCheck = {
  name: 'prompt-escalation',
  run(team, ctx) {
    const spells = ctx.memory<Record<string, Spell>>('prompt-escalation', () => ({}));
    const window = EVENT_THRESHOLDS.prompt_escalation_seconds * 1000;
    const leads = new Set<string>();
    // The team's lead as routing names it (`leadSeatsOf`): the file's orchestrator. The operator
    // is a lead for idle counting, not the rung above a worker's prompt, so it climbs on time.
    if (team.team.orchestrator !== '') leads.add(team.team.orchestrator);
    const reports: Report[] = [];
    const current = new Set<string>();
    for (const seat of team.seats) {
      const prompt = promptOf(seat);
      if (prompt === null) {
        delete spells[seat.name];
        continue;
      }
      current.add(seat.name);
      let spell = spells[seat.name];
      if (spell === undefined || spell.prompt !== prompt) {
        spell = {
          prompt,
          since: ctx.now,
          episode: dialogEpisodeId(seat.name, prompt, ctx.now),
          attempt: 0,
        };
        spells[seat.name] = spell;
      }
      const due = spell.attempt === 0
        ? ctx.now - spell.since >= window
        : ctx.now - (spell.lastNotifiedAt ?? spell.since) >= DIALOG_RENOTIFY_MS;
      if (!due) continue;
      spell.attempt += 1;
      spell.lastNotifiedAt = ctx.now;
      const elapsed = Math.max(minutes(window), minutes(ctx.now - spell.since));
      const who = leads.has(seat.name)
        ? "the seat is the team's lead, and the entity's lead and the owner are told"
        : "the team's lead has not cleared it, and the entity's lead and the owner are told";
      reports.push({
        key: `prompt-escalated:${seat.name}`,
        text: `${seat.name} is still at a ${prompt} prompt after ${elapsed} minutes (episode ${spell.episode}, attempt ${String(spell.attempt)}): ${who}`,
        to: 'owner',
      });
    }
    // A seat gone from the pass cannot still hold a prompt: its spell goes with it.
    for (const name of Object.keys(spells)) {
      if (!current.has(name)) delete spells[name];
    }
    return reports;
  },
};

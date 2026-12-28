// Who is told what, when a seat is in trouble or an account runs low. One episode, one alarm: the
// reason in the CLI's own words, what the seat holds, and what happens next.
import type { RunEvent } from './cli/adapter.ts';
import type { Config, Team } from './config.ts';
import type { Store, TurnRow } from './store.ts';

/** The share used that gives a warning, once per window. */

const address = (team: string, seat: string): string => `${seat}@${team}`;
/** Readings whose resets are closer than this are of one window (the shortest is five hours). */
const SAME_WINDOW_MS = 10 * 60_000;
export const clock = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export class Health {
  readonly #config: Config;
  readonly #store: Store;
  /** Sends a notice from TeamCLI's address in `from` to a seat's address, on this machine or another. */
  readonly #tell: (from: Team, to: string, text: string) => void;

  constructor(config: Config, store: Store, tell: (from: Team, to: string, text: string) => void) {
    this.#config = config;
    this.#store = store;
    this.#tell = tell;
  }

  /**
   * Tells those `alarm.to` names: the lead and the coordinator by default. The seat in trouble is
   * never told about itself, so a lead in trouble leaves the coordinator, and a coordinator in
   * trouble leaves only the event, which the webhook carries out.
   */
  notify(team: Team, about: string, text: string): void {
    const { coordinator } = this.#config.entity(team.entity);
    const words = this.#config.policy(team, about === '' ? null : about, 'alarm.to').value;
    const to = new Set(words.flatMap((word) => {
      if (word === 'lead') return [address(team.name, team.lead)];
      if (word === 'coordinator') return coordinator === undefined ? [] : [coordinator];
      return [word];
    }));
    to.delete(address(team.name, about));
    for (const one of to) this.#tell(team, one, text);
  }

  /** The alarm of an episode. `next` is what happens now, or the command someone must run. */
  alarm(team: Team, seat: string, state: string, reason: string, next: string): void {
    const waiting = this.#store.waiting(team.name, seat);
    const holds = waiting.length === 0 ? 'It holds no message.'
      : `It holds ${waiting.length} message${waiting.length === 1 ? '' : 's'}, the oldest from ${waiting[0]!.sender} at ${clock(waiting[0]!.at)}.`;
    this.notify(team, seat, `${address(team.name, seat)} is ${state}: ${reason}\n${holds}\nNext: ${next}`);
  }

  /**
   * Records a reading of an account. True when the account is at its wall: at 100%, or on paid
   * overage, which is the owner's to allow and never TeamCLI's.
   */
  usage(team: Team, turn: TurnRow, reading: Extract<RunEvent, { type: 'usage' }>): boolean {
    const { window, used, resetsAt: resets, overage } = reading;
    const before = this.#store.usage(turn.account).find((row) => row.window === window);
    // The same window: its reset moves by a second or so between readings, while a new window
    // moves it by the window's whole length.
    const same = before !== undefined && (before.resets === null || resets === null
      ? before.resets === resets : Math.abs(before.resets - resets) < SAME_WINDOW_MS);
    const point = (share: number | null): number | null => (share === null ? null : Math.floor(share * 100));
    const warn = used !== null && used >= this.#config.policy(team, turn.seat, 'quota.warn').value && !(same && before.warned === 1);
    this.#store.recordUsage({ account: turn.account, window, used, resets, warned: warn || (same && before.warned === 1) });
    if (!same || point(before.used) !== point(used)) {
      this.#store.event('usage', team.name, turn.seat, { account: turn.account, window, used, ...(resets === null ? {} : { resetsAt: new Date(resets).toISOString() }) });
    }
    // With quota.overage, which only the owner sets, the account goes on as paid: no wall.
    const wall = !this.#config.policy(team, turn.seat, 'quota.overage').value && (overage || (used !== null && used >= 1));
    if (warn && !wall) {
      const when = resets === null ? '' : `, until ${clock(resets)}`;
      this.notify(team, '', `The account ${turn.account} has used ${point(used)}% of its ${window.replaceAll('_', ' ')} limit${when}.`);
    }
    return wall;
  }

  /** The lead hears of each refused command once, so the role can be fixed. */
  denied(team: Team, turn: TurnRow, tool: string, input: string): void {
    const known = this.#store.deniedBefore(turn.team, turn.seat, tool, input);
    this.#store.event('seat.denied', turn.team, turn.seat, { turn: turn.id, tool, input });
    if (known) return;
    const role = team.seats[turn.seat]?.role;
    const text = `${address(turn.team, turn.seat)} was refused ${tool}: ${input.slice(0, 300)}\nThe turn went on. If its role should allow this, edit roles/${role}/role.yaml.`;
    if (turn.seat !== team.lead) this.#tell(team, address(team.name, team.lead), text);
    else this.notify(team, turn.seat, text);
  }
}

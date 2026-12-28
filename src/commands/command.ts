import type { StoredAttachment } from '../attachments.ts';
import type { SeatStatus } from '../seats.ts';
import { ago, short, table } from '../output.ts';

/** One command: what it takes, and how its answer reads. It never touches the store or a process. */
export interface Command {
  usage: string;
  summary: string;
  /** Optional extra paragraphs printed only for `team <command> --help`. */
  details?: string;
  options?: Record<string, { type: 'string' | 'boolean'; short?: string; multiple?: boolean }>;
  /** How many words it takes after its name. */
  words: [least: number, most: number];
  run(input: Input): Promise<void>;
}

export interface Input {
  words: string[];
  options: Record<string, string | boolean | string[] | undefined>;
  json?: boolean;
  call(command: string, args: Record<string, unknown>): Promise<unknown>;
  stream?(command: string, args: Record<string, unknown>, onItem: (item: unknown) => void): Promise<void>;
  attachSend?(options: {
    seat: string;
    text: string;
    attach: string[];
    legacy?: string | null;
    ownerInbox?: boolean;
    task?: boolean;
    now?: boolean;
  }): Promise<{ id: string; to: string; word: string; attachments: StoredAttachment[] }>;
  /** Prints the answer: the JSON itself with --json, else the text. */
  print(result: unknown, text: string): void;
}

export function seatTable(seats: SeatStatus[]): string {
  if (seats.length === 0) return 'no seats';
  return table([
    ['SEAT', 'MACHINE', 'STATE', 'SINCE', 'ROLE', 'RECIPE', 'CLI', 'MODEL LAB', 'MODEL', 'WAITING', ''],
    ...seats.map((seat) => [
      `${seat.seat}@${seat.team}`, seat.machine, seat.state, ago(seat.since), seat.role,
      seat.recipe, seat.cli ?? '-', seat.modelLab ?? '-', seat.model, String(seat.waiting),
      [seat.bypass ? 'bypass' : '', seat.oldBrief ? 'old brief' : '', short(seat.reason ?? '', 80)].filter((note) => note !== '').join(' · '),
    ]),
  ]);
}

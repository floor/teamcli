// The commands that run seats. Each one sends its words to the daemon and prints the answer.
import { UserError } from '../errors.ts';
import { displayPath, table } from '../output.ts';
import type { ModelChangeResult, ModelChoices, SeatStatus } from '../seats.ts';
import { seatTable, type Command } from './command.ts';

const TARGET = '[seat | seat@team | @team]';

export const init: Command = {
  usage: 'init <team> [--root <folder>] [--entity <name>] [--lab <lab>] [--project <name>] [--host <machine>]',
  summary: 'Creates a team with its lead, and its entity the first time',
  options: { root: { type: 'string' }, entity: { type: 'string' }, lab: { type: 'string' }, project: { type: 'string' }, host: { type: 'string' } },
  words: [1, 1],
  async run({ words, options, call, print }) {
    const made = await call('init', { team: words[0], ...options }) as { team: string; entity: string; root: string };
    print(made, `${made.team} is ready in ${made.entity}, for ${displayPath(made.root)}\nnext: team up @${made.team}`);
  },
};

export const up: Command = {
  usage: `up ${TARGET}`,
  summary: 'Starts a team or a seat',
  words: [0, 1],
  async run({ words, call, print }) {
    const seats = await call('up', { seat: words[0] }) as SeatStatus[];
    print(seats, seatTable(seats));
  },
};

export const down: Command = {
  usage: `down ${TARGET} [--now]`,
  summary: 'Stops it; keeps the conversation and the messages',
  options: { now: { type: 'boolean' } },
  words: [0, 1],
  async run({ words, options, call, print }) {
    const seats = await call('down', { seat: words[0], ...options }) as SeatStatus[];
    print(seats, seatTable(seats));
  },
};

export const add: Command = {
  usage: 'add <seat> --role <role> [--lab <lab>] [--effort <effort>] [--worktree <name>]',
  summary: 'Adds a seat and starts it',
  options: { role: { type: 'string' }, lab: { type: 'string' }, effort: { type: 'string' }, worktree: { type: 'string' } },
  words: [1, 1],
  async run({ words, options, call, print }) {
    const seat = await call('add', { seat: words[0], ...options }) as SeatStatus;
    print(seat, seatTable([seat]));
  },
};

export const remove: Command = {
  usage: 'remove <seat> [--successor <seat>]',
  summary: 'Removes a seat and keeps dirty worktrees. Only a lead needs --successor, naming another existing seat on this team',
  options: { successor: { type: 'string' } },
  words: [1, 1],
  async run({ words, options, call, print }) {
    if (options.successor === '') throw new UserError('--successor needs a seat name');
    const { kept } = await call('remove', { seat: words[0], ...options }) as { kept: string | null };
    print({ kept }, `${words[0]} is removed${kept === null ? '' : `; its worktree has changes and stays: ${kept}`}`);
  },
};

export const restart: Command = {
  usage: 'restart <seat> [--fresh] [--now]',
  summary: 'Starts it again with its current settings; --fresh begins a new conversation',
  options: { fresh: { type: 'boolean' }, now: { type: 'boolean' } },
  words: [1, 1],
  async run({ words, options, call, print }) {
    const { when } = await call('restart', { seat: words[0], ...options }) as { when: string };
    print({ when }, `${words[0]} restarts ${when}`);
  },
};

export const swap: Command = {
  usage: 'swap <seat> [--lab <lab>]',
  summary: 'Moves it to another lab, with a handover; without --lab, the next one of the team',
  options: { lab: { type: 'string' } },
  words: [1, 1],
  async run({ words, options, call, print }) {
    const { from, to } = await call('swap', { seat: words[0], ...options }) as { from: string; to: string };
    print({ from, to }, `${words[0]} moved from ${from} to ${to}`);
  },
};

export const model: Command = {
  usage: 'model <seat> <model> [--effort <level>] | model <seat> --list',
  summary: 'Lists or changes a seat\'s configured model and effort for the next launch without interrupting an active turn',
  options: { effort: { type: 'string' }, list: { type: 'boolean' } },
  words: [1, 2],
  async run({ words, options, call, print }) {
    if (options.list === true) {
      if (words.length > 1 || options.effort !== undefined) {
        throw new UserError('model --list takes only <seat>', 'usage: team model <seat> --list');
      }
      const listed = await call('model list', { seat: words[0] }) as ModelChoices;
      const rows = listed.choices.map((choice) => [
        choice.current ? '*' : '',
        choice.recipe,
        choice.model,
        choice.modelLab ?? '-',
        choice.efforts.join(','),
        choice.restarts ? 'restart (keeps history)' : choice.apply,
        choice.reason ?? '',
      ]);
      return print(listed, rows.length === 0 ? 'no configured models' : table([
        ['', 'RECIPE', 'MODEL', 'MODEL LAB', 'EFFORTS', 'APPLY', 'NOTE'],
        ...rows,
      ]));
    }
    if (words.length < 2) throw new UserError('model needs <seat> and <model>, or --list', 'usage: team model <seat> <model> [--effort <level>]');
    if (options.effort === '') throw new UserError('--effort needs a level');
    const changed = await call('model', {
      seat: words[0],
      model: words[1],
      ...(options.effort === undefined ? {} : { effort: options.effort }),
    }) as ModelChangeResult;
    const how = changed.restarts ? 'restarts the seat, keeps its history' : 'applies at next turn, keeps conversation';
    const effortNote = changed.to.effort ? ` (effort: ${changed.to.effort})` : '';
    print(changed, `${changed.seat}@${changed.team} -> ${changed.to.model}${effortNote}; ${how}`);
  },
};

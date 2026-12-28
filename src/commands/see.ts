// The commands that show the team, send a message, and look after the daemon.
import type { AccountUse } from '../usage.ts';
import { readFileSync } from 'node:fs';
import { UserError } from '../errors.ts';
import { placedSender } from '../legacy-sender.ts';
import { ago, displayPath, short, table } from '../output.ts';
import type { SeatStatus } from '../seats.ts';
import { shortId, type TurnRow } from '../store.ts';
import { usePollFallback, type LogStreamItem, type SendWaitState } from '../stream.ts';
import { seatTable, type Command, type Input } from './command.ts';

type FullTurn = TurnRow & { input: string; work: string[] };

export const status: Command = {
  usage: 'status [@team] [--all]',
  summary: 'Every seat: its state, since when, its model, and what waits',
  options: { all: { type: 'boolean' } },
  words: [0, 1],
  async run({ words, options, call, print }) {
    const seats = await call('status', { team: words[0]?.replace(/^@/, ''), ...options }) as SeatStatus[];
    const failing = await call('status clients', {}) as { name: string; failing: string; since: string }[];
    print(seats, [seatTable(seats), ...failing.map((client) => `The client ${client.name} is failing since ${client.since}: ${client.failing}`)].join('\n'));
  },
};

const FOLLOW_MS = 500;
const how = (turn: TurnRow): string => turn.outcome ?? (turn.started === null ? 'starting' : 'running');

/** Prints the work of each turn as it happens, until Ctrl-C. */
async function follow({ words, call, print }: Input): Promise<void> {
  const shown = new Map<number, { lines: number; ended: boolean }>();
  for (let first = true; ; first = false, await Bun.sleep(FOLLOW_MS)) {
    for (const turn of await call('log', { seat: words[0] }) as TurnRow[]) {
      const seen = shown.get(turn.id) ?? { lines: 0, ended: first && turn.ended !== null };
      if (!seen.ended) {
        if (!shown.has(turn.id)) {
          print(
            { type: 'start', turn: turn.id, team: turn.team, seat: turn.seat, lab: turn.lab },
            `--- turn ${turn.id} · ${turn.seat}@${turn.team} · ${turn.lab}`,
          );
        }
        const { work, outcome } = await call('log', { seat: `@${turn.team}`, turn: String(turn.id) }) as FullTurn;
        for (const line of work.slice(seen.lines)) {
          print({ type: 'work', turn: turn.id, team: turn.team, seat: turn.seat, line }, line);
        }
        seen.lines = work.length;
        if (outcome !== null) {
          seen.ended = true;
          print(
            { type: 'end', turn: turn.id, team: turn.team, seat: turn.seat, outcome },
            `--- turn ${turn.id} · ${outcome}`,
          );
        }
      }
      shown.set(turn.id, seen);
    }
  }
}

const formatLogStreamLine = (row: LogStreamItem): string =>
  row.type === 'start' ? `--- turn ${row.turn} · ${row.seat}@${row.team} · ${row.lab}`
    : row.type === 'work' ? row.line
      : `--- turn ${row.turn} · ${row.outcome}`;

export const log: Command = {
  usage: 'log [seat | @team] [-f] [--turn <id>] [--json]',
  summary: 'The turns of a seat, or one turn in full; -f follows the work; --json emits JSON (NDJSON with -f)',
  options: { follow: { type: 'boolean', short: 'f' }, turn: { type: 'string' } },
  words: [0, 1],
  async run(input) {
    const { words, options, json, call, stream, print } = input;
    if (options.follow) {
      if (options.turn !== undefined) throw new UserError('use either -f or --turn, not both');
      if (stream !== undefined && !usePollFallback()) {
        const target = words[0];
        const parts = target?.split('@');
        const exactSeatTeam = parts !== undefined && parts.length === 2 && parts[0] !== '' && parts[1] !== '';
        const streamArgs: Record<string, unknown> = exactSeatTeam
          ? { seat: parts[0], team: parts[1], ...(json === true ? {} : { localOnly: true }) }
          : { ...(target !== undefined ? { seat: target } : {}), localOnly: true };
        await stream('log follow', streamArgs, (item) => {
          const row = item as LogStreamItem;
          print(row, formatLogStreamLine(row));
        });
        return;
      }
      return follow(input);
    }
    if (options.turn !== undefined) {
      const turn = await call('log', { seat: words[0], turn: options.turn }) as FullTurn;
      return print(turn, [
        `turn ${turn.id} · ${turn.seat}@${turn.team} · ${turn.lab} · ${turn.model ?? 'no model yet'} · ${how(turn)}`,
        '', turn.input.trim(), '', '--- work', ...turn.work, '', '--- answer', turn.text,
      ].join('\n'));
    }
    const turns = await call('log', { seat: words[0] }) as TurnRow[];
    print(turns, turns.length === 0 ? 'no turns yet' : table([
      ['TURN', 'SEAT', 'BEGAN', 'TOOK', 'LAB', 'HOW', 'ANSWER'],
      ...turns.map((turn) => [
        String(turn.id), turn.seat, `${ago(turn.began)} ago`, ago(turn.began, turn.ended ?? Date.now()), turn.lab, how(turn), short(turn.text, 80),
      ]),
    ]));
  },
};

interface Event {
  id: number;
  at: string;
  type: string;
  team: string | null;
  seat: string | null;
  data: Record<string, unknown>;
}

const eventLine = ({ id, at, type, team, seat, data }: Event): string => [
  String(id).padStart(6), at.slice(0, 19).replace('T', ' '), type.padEnd(13), (seat ? `${seat}@${team}` : team ?? '-').padEnd(20),
  short(Object.entries(data).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' '), 120),
].join('  ');

export const events: Command = {
  usage: 'events [@team] [-f] [--after <id>] [--type <type>] [--json]',
  summary: 'What happened: states, turns, alarms, swaps, usage, commands; -f follows; --json emits NDJSON',
  options: { follow: { type: 'boolean', short: 'f' }, after: { type: 'string' }, type: { type: 'string' } },
  words: [0, 1],
  async run({ words, options, json, call, stream, print }) {
    let team: string | undefined;
    if (words[0] !== undefined) {
      if (!words[0].startsWith('@') || words[0].length < 2) {
        throw new UserError(`events takes an optional @<team> target, not "${words[0]}"`);
      }
      team = words[0].slice(1);
    }
    if (options.follow === true && stream !== undefined && !usePollFallback()) {
      const streamArgs: Record<string, unknown> = {
        ...(team !== undefined ? { team } : {}),
        after: options.after,
        type: options.type,
        ...(team !== undefined && json === true ? {} : { localOnly: true }),
      };
      await stream('events follow', streamArgs, (item) => {
        const event = item as Event;
        print(event, eventLine(event));
      });
      return;
    }
    let after = options.after as string | undefined;
    for (;;) {
      const found = await call('events', { ...(team !== undefined ? { team } : {}), after, type: options.type }) as Event[];
      // One event per line, in --json too, so a program reads them as they come.
      for (const event of found) print(event, eventLine(event));
      if (!options.follow) return;
      after = String(found.at(-1)?.id ?? after ?? 0);
      if (found.length === 0) await Bun.sleep(FOLLOW_MS);
    }
  },
};

/** The text of a message: the words, or a file, or standard input with `--file -`. */
function textOf(words: string[], file: string | undefined): string {
  if (file !== undefined && words.length > 0) throw new UserError('give a text or a --file, not both');
  const text = file === undefined ? words.join(' ') : readFileSync(file === '-' ? 0 : file, 'utf8');
  if (text.trim() === '') throw new UserError('the message is empty');
  return text;
}

export const send: Command = {
  usage: 'send <seat[@team]> <text> [--attach <file> ...] [--task] [--owner-inbox] [--now] [--wait] [--file <path | ->]',
  summary: 'Sends a message; --attach attaches files (up to 10 regular files, 20 MiB each); --owner-inbox requests a reply to the local owner inbox, --task expects an answer, --now stops the running turn for it, --wait prints the answer',
  details: [
    'Attachments:',
    '  Repeat --attach <file> to attach up to 10 regular files (max 20 MiB each).',
    '  Files are read on the sender side and stored in the recipient seat\'s private attachments folder (0700 dirs, 0600 files) outside its worktree.',
    '  Seat-only access uses each seat\'s sandbox and read grants, and on a shared account is a convention, not an OS boundary.',
  ].join('\n'),
  options: {
    attach: { type: 'string', multiple: true },
    file: { type: 'string' },
    task: { type: 'boolean' },
    'owner-inbox': { type: 'boolean' },
    now: { type: 'boolean' },
    wait: { type: 'boolean' },
  },
  words: [1, Infinity],
  async run({ words, options, call, stream, attachSend, print }) {
    const [seat, ...rest] = words;
    const text = textOf(rest, options.file as string | undefined);
    const legacy = placedSender();
    const attach = Array.isArray(options.attach) ? options.attach : [];
    const sent = attach.length > 0
      ? await (attachSend ?? (() => { throw new UserError('attachments require CLI streaming transport'); }))({
        seat: seat!, text, attach, legacy,
        ownerInbox: options['owner-inbox'] === true, task: options.task === true, now: options.now === true,
      })
      : await call('send', { seat, text, legacy, ownerInbox: options['owner-inbox'] === true, task: options.task === true, now: options.now === true }) as { id: string; to: string; word: string };
    const attached = 'attachments' in sent && Array.isArray(sent.attachments) && sent.attachments.length > 0
      ? `\nAttachments:\n${sent.attachments.map((item) => `  ${item.name} (${item.size} bytes): ${item.path}`).join('\n')}`
      : '';
    if (options.wait !== true) return print(sent, `${sent.word} (${shortId(sent.id)})${attached}`);
    const finish = (where: Extract<SendWaitState, { state: 'answered' | 'elsewhere' }>): void => {
      if (where.state === 'answered') return print({ ...sent, answer: where.text }, where.text);
      if (legacy) return print(sent, `${sent.word} (${shortId(sent.id)}); follow up through 0.5${attached}`);
      print(sent, `${sent.word} (${shortId(sent.id)}); it went to another machine, and its answer comes to: team inbox${attached}`);
    };
    // Until the turn that takes it ends; each change of where it is goes to stderr, once.
    let told = '';
    const note = (where: Extract<SendWaitState, { state: 'working' | 'waiting' }>): void => {
      const now = where.state === 'working' ? `${sent.to} is working on it`
        : `waiting: ${sent.to} is ${where.seat}${where.reason ? `: ${where.reason}` : ''}`;
      if (now !== told) console.error(now);
      told = now;
    };
    if (stream !== undefined && !usePollFallback()) {
      let terminal: Extract<SendWaitState, { state: 'answered' | 'elsewhere' }> | null = null;
      await stream('send wait', { id: sent.id, ...(legacy ? { legacy } : {}) }, (item) => {
        const where = item as SendWaitState;
        if (where.state === 'answered' || where.state === 'elsewhere') {
          terminal = where;
          return;
        }
        note(where);
      });
      if (terminal === null) {
        throw new UserError(
          `stopped waiting for ${sent.to} (${shortId(sent.id)}) before an answer arrived`,
          'the message was already sent; check team inbox or team log',
        );
      }
      return finish(terminal);
    }
    for (;;) {
      const where = await call('send answer', { id: sent.id, legacy }) as SendWaitState;
      if (where.state === 'answered' || where.state === 'elsewhere') return finish(where);
      note(where);
      await Bun.sleep(WAIT_MS);
    }
  },
};

const WAIT_MS = 500;

export const open: Command = {
  usage: 'open <seat[@team]>',
  summary: 'Attaches your terminal to a terminal seat; detach with tmux\'s own key, Ctrl-b d',
  words: [1, 1],
  async run({ words, call }) {
    const { argv } = await call('open', { seat: words[0] }) as { argv: string[] };
    const child = Bun.spawn(argv, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', env: { ...process.env, TMUX: undefined } });
    const code = await child.exited;
    if (code !== 0) throw new UserError(`tmux ended with ${code}`);
  },
};

export const reply: Command = {
  usage: 'reply <id> <text> [--file <path | ->]',
  summary: 'Answers one message, to whoever sent it',
  options: { file: { type: 'string' } },
  words: [1, Infinity],
  async run({ words, options, call, print }) {
    const [id, ...rest] = words;
    const sent = await call('reply', { id, legacy: placedSender(), text: textOf(rest, options.file as string | undefined) }) as { id: string; to: string; word: string };
    print(sent, `${sent.word} (${shortId(sent.id)} to ${sent.to})`);
  },
};

type Message = { id: string; sender: string; seat: string; text: string; at: number; kind: string; task: number; replyTo: string | null; done: number };

const inboxSender = (message: Message): string =>
  message.kind === 'owner' ? 'Owner' : message.kind === 'notice' && message.sender.startsWith('team@') ? 'TeamCLI' : message.sender;

export const inbox: Command = {
  usage: 'inbox [seat | @team] [--all] [--peek] [--id <id>]',
  summary: 'The messages that wait; --all the answered ones too; --peek reads without marking read; --id one in full. A person reads those to team@<team>',
  options: { all: { type: 'boolean' }, peek: { type: 'boolean' }, id: { type: 'string' } },
  words: [0, 1],
  async run({ words, options, call, print }) {
    const messages = await call(options.peek === true ? 'inbox peek' : 'inbox', { seat: words[0], all: options.all === true, id: options.id }) as Message[];
    if (options.id !== undefined) {
      const [one] = messages;
      return print(one, `${one!.id} · from ${inboxSender(one!)} · ${new Date(one!.at).toISOString()}${one!.task ? ' · task' : ''}${one!.replyTo ? ` · answers ${shortId(one!.replyTo)}` : ''}\n\n${one!.text}`);
    }
    print(messages, messages.length === 0 ? 'nothing waits' : table([
      ['ID', 'FROM', 'AGO', '', 'TEXT'],
      ...messages.map((message) => [
        shortId(message.id), inboxSender(message), ago(message.at),
        [message.done ? 'done' : 'waits', message.kind === 'notice' ? 'notice' : '', message.task ? 'task' : ''].filter((word) => word !== '').join(' '),
        short(message.text, 80),
      ]),
    ]));
  },
};

type Check = { cli: string; rows: { rule: string; hold: string; how: string }[]; leaks: { line: string; kind: string }[] };

export const role: Command = {
  usage: 'role list | role check <role> [--cli <cli>]',
  summary: 'The roles of the entity; how a role\'s rules are held on each CLI, tried against the lines 0.5 refused',
  options: { cli: { type: 'string' }, team: { type: 'string' } },
  words: [1, 2],
  async run({ words, options, call, print }) {
    const team = options.team as string | undefined;
    if (words[0] === 'list') {
      const roles = await call('role list', { team }) as { name: string; effort: string | null; run: string[]; write: string[]; skills: string[] }[];
      return print(roles, roles.length === 0 ? 'no roles' : table([
        ['ROLE', 'EFFORT', 'WRITES', 'RUNS', 'SKILLS'],
        ...roles.map((one) => [one.name, one.effort ?? '', one.write.join(' '), one.run.join(' '), one.skills.join(' ')]),
      ]));
    }
    if (words[0] !== 'check' || words[1] === undefined) throw new UserError('role takes list, or check <role>');
    const checks = await call('role check', { role: words[1], cli: options.cli, team }) as Check[];
    const leaks = checks.flatMap((check) => check.leaks.map((leak) => `${check.cli}: ${leak.line} (${leak.kind})`));
    print(checks, [
      ...checks.flatMap((check) => [`${check.cli}`, table(check.rows.map((row) => [`  ${row.hold}`, row.rule, row.how])), '']),
      leaks.length === 0 ? `${words[1]} passes on ${checks.map((check) => check.cli).join(', ')}` : `These lines would get through:\n${leaks.map((leak) => `  ${leak}`).join('\n')}`,
    ].join('\n'));
    if (leaks.length > 0) throw new UserError(`${leaks.length} refused line${leaks.length === 1 ? '' : 's'} would get through ${words[1]}`, 'add deny patterns to its role.yaml, or take the wrapper out of its run list');
  },
};

type Explained = { key: string; shown: string; level: string; file: string | null; meaning: string; locked: boolean; overruled?: { level: string; file: string } };

export const config: Command = {
  usage: 'config explain [key] [seat@team | @team] | config get <key> [target] | config set <key> <value | --unset | --lock | --unlock> [target] [--level seat|team|project|entity] | config push <machine> [--entity <name>]',
  summary: 'Every policy\'s value and the file it comes from; sets one at one level; copies the entity\'s settings to a machine',
  options: { unset: { type: 'boolean' }, lock: { type: 'boolean' }, unlock: { type: 'boolean' }, level: { type: 'string' }, entity: { type: 'string' } },
  words: [1, 4],
  async run({ words, options, call, print }) {
    const [verb, ...rest] = words;
    const target = rest.find((word) => word.includes('@'));
    const plain = rest.filter((word) => !word.includes('@'));
    if (verb === 'explain' || verb === 'get') {
      const found = await call('config explain', { key: plain[0], seat: target }) as Explained[];
      if (verb === 'get') return print(found.map((one) => ({ key: one.key, value: one.shown })), found.map((one) => one.shown).join('\n'));
      return print(found, table(found.map((one) => [
        one.key, one.shown,
        one.file === null ? 'default' : `${one.level}: ${one.file}${one.locked ? ' (locked)' : ''}${one.overruled ? `, over the ${one.overruled.level}'s in ${one.overruled.file}` : ''}`,
      ])));
    }
    if (verb === 'push' && plain[0] !== undefined) {
      const done = await call('config push', { host: plain[0], entity: options.entity }) as { to: string; files: string[]; stale: string[] };
      return print(done, [
        `copied ${done.files.join(', ')} to ${done.to}`,
        ...(done.stale.length === 0 ? [] : [`Roles there that are not here: ${done.stale.join(', ')}. A push never deletes; remove them there if they should go.`]),
      ].join('\n'));
    }
    if (verb !== 'set' || plain[0] === undefined) throw new UserError('config takes explain, get, set or push');
    const marks = ['unset', 'lock', 'unlock'].filter((mark) => options[mark] === true);
    if (marks.length === 0 && plain[1] === undefined) throw new UserError(`config set ${plain[0]} needs a value, or --unset`);
    const done = await call('config set', {
      key: plain[0], value: plain[1], seat: target, level: options.level,
      unset: options.unset === true, lock: options.lock === true, unlock: options.unlock === true,
    }) as { file: string };
    print(done, `written: ${displayPath(done.file)}`);
  },
};

export const usage: Command = {
  usage: 'usage [--days <n>]',
  summary: 'Each account: the share used, when it resets, its pace, and its tokens',
  options: { days: { type: 'string' } },
  words: [0, 0],
  async run({ options, call, print }) {
    const accounts = await call('usage', { days: options.days }) as AccountUse[];
    const when = (at: string | null): string => (at === null ? '-' : `${at.slice(0, 16).replace('T', ' ')} UTC`);
    const rows = accounts.flatMap((one) => {
      const total = one.tokens.reduce((sum, day) => sum + day.tokens, 0);
      const first = [one.account, one.labs.join(',') || '-', String(total)];
      const lines = one.windows.length === 0 ? [[...first, '-', 'no reading', '-', '']] : one.windows.map((window, index) => [
        ...(index === 0 ? first : ['', '', '']), window.window.replaceAll('_', ' '),
        window.used === null ? '?' : `${Math.round(window.used * 100)}%`, when(window.resetsAt),
        window.pace === null ? '' : `${window.pace}${window.fullAt === null ? '' : `, full at ${when(window.fullAt)}`}`,
      ]);
      return one.wall === null ? lines : [...lines, ['', '', '', 'WALL', `until ${when(one.wall.until)}`, '', one.wall.reason]];
    });
    const days = options.days ?? '7';
    print(accounts, accounts.length === 0 ? 'no accounts' : table([['ACCOUNT', 'LABS', `TOKENS (${days} DAYS)`, 'WINDOW', 'USED', 'RESETS', 'PACE'], ...rows]));
  },
};

export const client: Command = {
  usage: 'client add <name> --team <team,…> [--allow <command,…>] [--events <url>] | client list | client remove <name>',
  summary: 'Outside programs: the events they get, and the commands they may run',
  options: { team: { type: 'string' }, allow: { type: 'string' }, events: { type: 'string' } },
  words: [1, 2],
  async run({ words, options, call, print }) {
    const [verb, name] = words;
    if (verb === 'list') {
      const clients = await call('client list', {}) as { name: string; url: string | null; allow: string[]; teams: string[]; failing: string | null }[];
      return print(clients, clients.length === 0 ? 'no clients' : table([['CLIENT', 'TEAMS', 'MAY RUN', 'EVENTS TO', ''], ...clients.map((one) => [
        one.name, one.teams.join(','), one.allow.join(',') || '-', one.url ?? '-', one.failing === null ? '' : `failing: ${one.failing}`,
      ])]));
    }
    if ((verb !== 'add' && verb !== 'remove') || name === undefined) throw new UserError('client takes add <name>, list, or remove <name>');
    if (verb === 'remove') return print(await call('client remove', { name }), `removed: ${name}`);
    const made = await call('client add', { name, team: options.team, allow: options.allow, events: options.events }) as { token: string; secret: string };
    print(made, [
      `The client ${name} is added. These two are shown once:`,
      `  its token, which it sets as TEAM_CLIENT when it runs team: ${made.token}`,
      `  the secret in the x-team-secret header of each event it receives: ${made.secret}`,
    ].join('\n'));
  },
};

export const doctor: Command = {
  usage: 'doctor [--recipes [--lab <lab>]]',
  summary: 'Checks the machine, the CLIs, the recipes and TalkyAI; --recipes proves each lab with two short turns',
  options: { recipes: { type: 'boolean' }, lab: { type: 'string' }, team: { type: 'string' } },
  words: [0, 0],
  async run({ options, call, print }) {
    const team = options.team as string | undefined;
    if (options.recipes === true) {
      const proved = await call('doctor recipes', { lab: options.lab, ...(team ? { seat: `@${team}` } : {}) }) as { lab: string; ok: boolean; detail: string }[];
      print(proved, table(proved.map((one) => [one.ok ? 'proved' : 'refused', one.lab, one.detail])));
      const refused = proved.filter((one) => !one.ok).length;
      if (refused > 0) throw new UserError(`${refused} lab${refused === 1 ? ' is' : 's are'} not proved, and no seat will use ${refused === 1 ? 'it' : 'them'}`);
      return;
    }
    const found = await call('doctor', { team }) as { check: string; state: string; detail: string }[];
    print(found, table(found.map((one) => [one.state, one.check, one.detail])));
    if (found.some((one) => one.state === 'fail')) throw new UserError('doctor found a fault');
  },
};

export const daemon: Command = {
  usage: 'daemon <status | stop | install [--remove]>',
  summary: 'The background process; it starts by itself, and stopping it stops no turn',
  options: { remove: { type: 'boolean' } },
  words: [1, 1],
  async run({ words, options, call, print }) {
    if (words[0] === 'install') {
      const done = await call('daemon install', { remove: options.remove === true }) as { file: string; installed: boolean; note: string };
      return print(done, `${done.installed ? 'installed' : 'taken away'}: ${displayPath(done.file)}\n${done.note}`);
    }
    if (words[0] === 'stop') {
      const { stopping } = await call('daemon stop', {}) as { stopping: boolean };
      return print({ stopping }, stopping ? 'stopped; turns that run go on' : 'it was not running');
    }
    if (words[0] !== 'status') throw new UserError(`daemon takes status, stop or install, not "${words[0]}"`);
    const is = await call('daemon status', {}) as { pid: number; memory: number; turns: number; installed: boolean };
    print(is, `running, process ${is.pid}, ${Math.round(is.memory / 1_048_576)} MB, ${is.turns} turns; ${is.installed ? 'starts at login' : 'not installed as a login item (team daemon install)'}`);
  },
};

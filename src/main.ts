#!/usr/bin/env bun
// The program `team`: finds the command, reads its options, and prints its answer.
import { parseArgs } from 'node:util';
import manifest from '../package.json' with { type: 'json' };
import { call, receiveAttachments, sendWithAttachments, stream } from './client.ts';
import type { Command } from './commands/command.ts';
import { commit } from './commands/commit.ts';
import { consoleCommand } from './commands/console.ts';
import { add, down, init, model, remove, restart, swap, up } from './commands/lifecycle.ts';
import { lock } from './commands/lock.ts';
import { client, config, daemon, doctor, events, inbox, log, open, reply, role, send, status, usage } from './commands/see.ts';
import { UserError } from './errors.ts';
import { oldName } from './old-names.ts';
import { table } from './output.ts';
import { paths } from './paths.ts';

const COMMANDS: Record<string, Command> = { init, up, down, add, remove, restart, swap, model, status, log, usage, events, send, reply, inbox, open, role, doctor, config, client, lock, commit, console: consoleCommand, daemon };

function help(): string {
  return `team <command> [--json]\n\n${table(Object.values(COMMANDS).map(({ usage, summary }) => [`  ${usage.split(' ')[0]}`, summary]))}\n\nteam <command> --help shows its options.`;
}

async function main(given: string[]): Promise<void> {
  if (given.length === 1 && given[0] === '--version') return console.log(manifest.version);
  // `--from <caller>` comes first, from another machine's daemon only (design, section 2).
  const from = given[0] === '--from' ? given[1] : undefined;
  const words = from === undefined ? given : given.slice(2);
  const [name, ...rest] = words;
  if (name === undefined || name === 'help' || name === '--help' || name === '-h') return console.log(help());
  if (name === 'daemon' && rest[0] === 'run') return (await import('./daemon.ts')).runDaemon(paths());
  if (name === 'attach-receive') {
    if (rest.length !== 1 || !rest[0]) throw new UserError('usage: team attach-receive <seat>@<team>');
    const result = await receiveAttachments(paths(), rest[0], from);
    console.log(JSON.stringify({ ok: true, result }));
    return;
  }
  if (name === 'console' && from !== undefined) {
    throw new UserError('console is local-only and cannot be started with --from');
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name]! : undefined;
  if (command === undefined) {
    const old = oldName(name);
    if (old !== null) throw new UserError(old);
    throw new UserError(`there is no command "${name}"`, 'team help lists them');
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: rest, allowPositionals: true,
      options: { ...command.options, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (error) {
    throw new UserError((error as Error).message.split('. ')[0]!, `team ${command.usage}`);
  }
  const { json, help: asked, ...options } = parsed.values as Record<string, string | boolean | string[] | undefined>;
  if (asked) return console.log(`team ${command.usage}\n\n${command.summary}.${command.details ? `\n\n${command.details}` : ''}`);
  const positionals = parsed.positionals;
  if (positionals.length < command.words[0] || positionals.length > command.words[1]) throw new UserError(`usage: team ${command.usage}`);
  await command.run({
    words: positionals, options, json: json === true,
    call: (wanted, args) => call(paths(), wanted, args, { argv: words, ...(from === undefined ? {} : { from }) }),
    stream: (wanted, args, onItem) => stream(paths(), wanted, args, onItem, ...(from === undefined ? [] : [{ from }])),
    attachSend: (sendOpts) => sendWithAttachments(paths(), { ...sendOpts, ...(from === undefined ? {} : { from }) }),
    print: (result, text) => console.log(json ? JSON.stringify(result) : text),
  });
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UserError)) throw error;
  console.error(`team: ${error.message}${error.hint === undefined ? '' : `\n  ${error.hint}`}`);
  process.exit(1);
}

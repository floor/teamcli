import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { extract } from '../../scripts/contract.ts';

const root = join(import.meta.dir, '..', '..');
type Form = { valued: string[]; flags: string[] };
const local: Form = { valued: ['approval'], flags: ['request', 'json'] };
const remote: Form = { valued: ['machine'], flags: ['json'] };
const lines = [
  'team messages --request [--json]',
  'team messages --approval <id> [--json]',
  'team messages --machine <node> [--json]',
];

// Render one synthetic command through the real extractor, independently of other commands'
// help drift. The source is inspected as an AST; no command or vendor CLI is executed.
function render(usage = lines, forms: Form[] = [local, remote], subcommands: string[] = [], name = 'messages') {
  const command = `export const USAGE = ${JSON.stringify(`Usage: ${usage.join('\n       ')}`)};
    function parse(argv) {
      ${forms.map((form, at) => `const args${at} = readArgs(argv, ${JSON.stringify(form.valued)}, ${JSON.stringify(form.flags)});`).join('\n')}
      const args = args0;
      const sub = args.rest[0];
      ${subcommands.map((sub) => `if (sub === ${JSON.stringify(sub)}) return;`).join('\n')}
    }`;
  return inventory(name, command);
}

/** Inspect one actual command, or a synthetic replacement, without dispatching it. */
function inventory(name: string, command?: string) {
  const cli = `const USAGE = 'Usage: team <command>';
    export const commands = { ${name}: () => import('./commands/${name}.ts') };`;
  const overrides = new Map([['src/cli.ts', cli]]);
  if (command !== undefined) overrides.set(`src/commands/${name}.ts`, command);
  const contract = extract(root, overrides);
  return contract.commands.find((node) => node.name === name)!;
}

test('one parser covers several mutually exclusive usage variants without combining their lines', () => {
  const command = render();
  expect(command.usage).toEqual(lines);
  expect(command.flags.find((flag) => flag.name === '--approval')?.takesValue).toBe(true);
  expect(command.flags.find((flag) => flag.name === '--request')?.takesValue).toBe(false);
});

test('a parser option absent from the union of its variants is still refused', () => {
  expect(() => render(lines, [{ ...local, flags: [...local.flags, 'force'] }, remote])).toThrow(/--force/);
});

test('a usage line cannot combine options from different parsers', () => {
  expect(() => render([...lines, 'team messages --approval <id> --machine <node> [--json]'])).toThrow(/no readArgs call parses/);
});

test('an option named only by another parser cannot complete a parser variant union', () => {
  const forms = [local, { valued: ['machine', 'approval'], flags: ['json'] }];
  expect(() => render([lines[0]!, 'team messages --machine <node> --approval <id> [--json]'], forms)).toThrow(/--approval/);
});

test('shared variant coverage does not depend on parser call order', () => {
  expect(render(lines, [local, remote])).toEqual(render(lines, [remote, local]));
});

test('usage and parser option types must still agree', () => {
  expect(() => render([lines[0]!, 'team messages --approval [--json]', lines[2]!])).toThrow(/--approval does not match/);
});

test('duplicate parser sets remain an error', () => {
  expect(() => render(lines.slice(0, 2), [local, local])).toThrow(/two readArgs calls declare the same form/);
});

test('duplicate own usage option sets remain an error', () => {
  expect(() => render([...lines, lines[0]!])).toThrow(/declare the same form/);
});

test('positional and valued-option alternatives retain their types and optionality', () => {
  const command = render([
    'team messages [<seat> | --seat <seat>] [--json]',
    'team messages --all [--json]',
    lines[2]!,
  ], [{ valued: ['seat'], flags: ['all', 'json'] }, remote]);
  expect(command.positionals).toEqual([{ name: 'seat', optional: true, repeatable: false }]);
  expect(command.flags.find((flag) => flag.name === '--seat')?.takesValue).toBe(true);
  expect(command.flags.find((flag) => flag.name === '--all')?.takesValue).toBe(false);
});

test('an alternative switch never borrows the other alternative positional as its value', () => {
  const command = render([
    'team messages [--all | <seat>] [--json]',
    'team messages --seat <seat> [--json]',
    lines[2]!,
  ], [{ valued: ['seat'], flags: ['all', 'json'] }, remote]);
  expect(command.flags.find((flag) => flag.name === '--all')?.takesValue).toBe(false);
  expect(command.positionals).toEqual([{ name: 'seat', optional: true, repeatable: false }]);
});

test('pipes inside value placeholders are not usage alternatives', () => {
  const command = render([
    'team messages --mode <entity|project|team> [--json]',
    'team messages --request [--json]',
    lines[2]!,
  ], [{ valued: ['mode'], flags: ['request', 'json'] }, remote]);
  expect(command.flags.find((flag) => flag.name === '--mode')?.takesValue).toBe(true);
});

test('a seat or name addressed at a team is one required or optional positional token', () => {
  for (const shape of ['<seat>@<team>', '<name>@<team>']) {
    for (const optional of [false, true]) {
      const command = render([
        `team messages ${optional ? `[${shape}]` : shape} --machine <node> [--json]`,
      ], [remote]);
      expect(command.positionals).toEqual([{ name: shape, optional, repeatable: false }]);
      expect(command.subcommands).toEqual([]);
      expect(command.flags.find((flag) => flag.name === '--machine')?.takesValue).toBe(true);
    }
  }
});

test('a remote setup address stays one positional of the setup subcommand', () => {
  const command = render(['team mcp setup <seat>@<team> --machine <node> [--json]'], [remote], ['setup'], 'mcp');
  expect(command.positionals).toEqual([]);
  expect(command.subcommands[0]?.positionals).toEqual([
    { name: '<seat>@<team>', optional: false, repeatable: false },
  ]);
});

test('a compound seat key is one positional before the value of set', () => {
  const command = render(['team config set seats.<seat>.<key> <value> --machine <node> [--json]'], [remote], ['set'], 'config');
  expect(command.subcommands[0]?.positionals).toEqual([
    { name: 'seats.<seat>.<key>', optional: false, repeatable: false },
    { name: 'value', optional: false, repeatable: false },
  ]);
  const optional = render(['team messages [seats.<seat>.<key>] [--json]'], [{ valued: [], flags: ['json'] }]);
  expect(optional.positionals).toEqual([{ name: 'seats.<seat>.<key>', optional: true, repeatable: false }]);
});

test('composite positionals retain alternative boundaries and valued-option typing', () => {
  const command = render(['team messages [--all | <seat>@<team>] [--target seats.<seat>.<key>] [--json]'],
    [{ valued: ['target'], flags: ['all', 'json'] }]);
  expect(command.positionals).toEqual([{ name: '<seat>@<team>', optional: true, repeatable: false }]);
  expect(command.flags.find((flag) => flag.name === '--all')?.takesValue).toBe(false);
  expect(command.flags.find((flag) => flag.name === '--target')?.takesValue).toBe(true);
});

test('unrecognized composite and compound shapes are refused rather than treated as arbitrary strings', () => {
  for (const shape of [
    '<seat>/<team>', '<seat>:<team>', '<team>@<seat>', '<seat>@<project>', '<Seat>@<team>',
    '<seat>@<team>@<entity>', '<seat>@<team>/suffix', '<seat>@team>', '<seat>@<team>...',
    'seats.<seat>.<other>', 'other.<seat>.<key>', 'seats.<seat>.<key>.extra',
    'seats.<seat>.<key', 'seats.<>.<key>', 'unknown.value',
  ]) {
    expect(() => render([`team messages ${shape} [--json]`], [{ valued: [], flags: ['json'] }]), shape)
      .toThrow(/cannot read/);
  }
});

test('typed positional shapes do not waive parser, subcommand or trailing-literal proof', () => {
  expect(() => render(['team messages <seat>@<team> --machine <node>'], [{ valued: [], flags: ['machine'] }]))
    .toThrow(/--machine does not match/);
  expect(() => render(['team messages setup <seat>@<team> [--json]'], [{ valued: [], flags: ['json'] }]))
    .toThrow(/never compares its first positional/);
  expect(() => render(['team messages <seat>@<team> extra [--json]'], [{ valued: [], flags: ['json'] }]))
    .toThrow(/never compares args.rest\[1\]/);
});

for (const name of ['mcp', 'swap']) {
  test(`the actual ${name} inventory documents both supported remote team selectors`, () => {
    const command = inventory(name);
    const node = name === 'mcp' ? command.subcommands.find((sub) => sub.name === 'setup')! : command;
    const address = name === 'mcp' ? 'team mcp setup <seat>@<team>' : 'team swap <seat>@<team> <preset>';
    const separate = name === 'mcp'
      ? 'team mcp setup <seat> --machine <node> --team <team>'
      : 'team swap <seat> <preset> --machine <machine> --team <team>';
    expect(node.usage.some((line) => line.startsWith(address))).toBe(true);
    expect(node.usage.some((line) => line.startsWith(separate))).toBe(true);
    expect(node.flags.find((flag) => flag.name === '--team')).toMatchObject({ takesValue: true, hidden: false });
  });
}

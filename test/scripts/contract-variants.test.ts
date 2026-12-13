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
function render(usage = lines, forms: Form[] = [local, remote]) {
  const command = `export const USAGE = ${JSON.stringify(`Usage: ${usage.join('\n       ')}`)};
    function parse(argv) {
      ${forms.map((form, at) => `const args${at} = readArgs(argv, ${JSON.stringify(form.valued)}, ${JSON.stringify(form.flags)});`).join('\n')}
    }`;
  const cli = `const USAGE = 'Usage: team <command>';
    export const commands = { messages: () => import('./commands/messages.ts') };`;
  const contract = extract(root, new Map([
    ['src/cli.ts', cli],
    ['src/commands/messages.ts', command],
  ]));
  return contract.commands.find((node) => node.name === 'messages')!;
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

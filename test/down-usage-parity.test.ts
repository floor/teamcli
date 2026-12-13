import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { USAGE as downUsage } from '../src/commands/down.ts';
import { USAGE as upUsage } from '../src/commands/up.ts';

for (const [command, usage] of [['down', downUsage], ['up', upUsage]] as const) {
  test(`${command} help names every option accepted by its local and remote parsers`, () => {
    const source = readFileSync(new URL(`../src/commands/${command}.ts`, import.meta.url), 'utf8');
    const parsers = [...source.matchAll(/readArgs\(argv, \[([^\]]*)\], \[([^\]]*)\]\)/g)];
    expect(parsers.length).toBe(2);
    const words = new Set(usage.match(/--[a-z][a-z-]*/g));
    for (const parser of parsers) {
      for (const option of `${parser[1]},${parser[2]}`.matchAll(/'([^']+)'/g)) {
        expect(words.has(`--${option[1]}`)).toBe(true);
      }
    }
    expect(usage.split('\n').some((line) => line.includes(`team ${command} --machine <machine> --team <team>`))).toBe(true);
    expect(usage.split('\n').some((line) => line.includes(`team ${command} --team <team>`))).toBe(true);
  });
}

test('down help shows the positional, named and signed self-stop forms', () => {
  expect(downUsage).toContain('team down [<seat>]');
  expect(downUsage).toContain('team down --seat <seat>');
  expect(downUsage).toContain('team down <seat> --self');
  expect(downUsage).toContain('team down --machine <machine> --team <team> [<seat> | --seat <seat>]');
});

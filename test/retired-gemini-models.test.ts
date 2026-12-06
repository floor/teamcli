import { expect, test } from 'bun:test';
import { planSeatModel } from '../src/config/seat-model.ts';
import type { Seat } from '../src/file/types.ts';
import { launchCommandOrRefusal, profileFor } from '../src/profiles/profile.ts';

const agy = profileFor('antigravity')!;

test('a proved wrapped Argon model launches as Neon with the original effort and flags', () => {
  const warnings: string[] = [];
  const original = 'zsh /tmp/as-account.sh agy --model=gemini-4-argon-medium --mode auto';
  const launch = launchCommandOrRefusal(agy, original, '', undefined, undefined, undefined, undefined, undefined, (warning) => warnings.push(warning));
  expect(launch.refusal).toBeUndefined();
  expect(launch.command).toContain('zsh /tmp/as-account.sh agy --model=gemini-4-neon-medium --mode auto');
  expect(warnings).toContain('Gemini 4 Argon is retired; launching Gemini 4 Neon (gemini-4-neon-medium)');
});

test('a retired Antigravity model with no safe replacement is refused before launch', () => {
  const launch = launchCommandOrRefusal(agy, 'agy --model gemini-3.8-flash-medium', '');
  expect(launch.command).toBe('');
  expect(launch.refusal).toContain('Gemini 3.8 Flash is retired');
});

test.each([
  'agy --model gemini-4-argon',
  'agy --model gemini-4-argon --effort high',
  'zsh /tmp/as-account.sh agy --model=gemini-4-argon-medium --effort high',
])('a retired model with an unproved effort is refused before launch (%s)', (recipe) => {
  const launch = launchCommandOrRefusal(agy, recipe, '');
  expect(launch.command).toBe('');
  expect(launch.refusal).toContain('retired');
});

test('Hydrogen medium can replace a wrapped Argon ID under the existing lead cost rule', () => {
  const seat = {
    name: 'tester',
    cli: 'antigravity',
    vendor: 'google',
    model: 'Gemini Argon',
    version: '4',
    launch: 'zsh /tmp/as-account.sh agy --model gemini-4-argon-high',
  } as Seat;
  const planned = planSeatModel(seat, { seat: seat.name, model: 'Gemini Hydrogen (medium)', version: '4' }, () => ['gemini-4-hydrogen-medium'], false);
  expect(planned).toMatchObject({
    line: 'zsh /tmp/as-account.sh agy --model gemini-4-hydrogen-medium',
    id: 'gemini-4-hydrogen-medium',
    model: 'Gemini Hydrogen',
    effort: 'medium',
  });
});

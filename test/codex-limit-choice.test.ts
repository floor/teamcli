import { expect, test } from 'bun:test';
import { keepCodexModel } from '../src/watch/codex-limit-choice.ts';
import { readScreen } from '../src/watch/screen.ts';

import { codexChoiceFrame as frame } from './helpers/codex-limit-choice.ts';

test.each([
  { before: 1, after: 2, ownerAfter: true, keys: ['down', 'enter'] },
  { before: 2, after: 2, ownerAfter: true, keys: ['enter'] },
  { before: 3, after: 2, ownerAfter: true, keys: [] },
  { before: 1, after: 1, ownerAfter: true, keys: ['down'] },
  { before: 1, after: 2, ownerAfter: false, keys: ['down'] },
  { before: 1, after: 0, ownerAfter: true, keys: ['down'] },
])('Codex keep-model keys require exact selection and fresh ownership (%j)', async ({ before, after, ownerAfter, keys }) => {
  let reads = 0;
  let proofs = 0;
  const sent: string[] = [];
  const answered = await keepCodexModel({
    read: async () => frame(reads++ === 0 ? before : after),
    owns: () => proofs++ === 0 || ownerAfter,
    key: async (key) => { sent.push(key); return true; },
    settle: async () => {},
  });
  expect(sent).toEqual([...keys]);
  expect(answered).toBe(keys.some((key) => key === 'enter'));
  expect(readScreen('codex', frame(before)).kind).toBe('rate limit');
});

test('a different chooser or more than one selected row gets no key', async () => {
  for (const text of [
    frame(1).replace('Keep current model\n', 'Switch to another model\n'),
    frame(1).replace('  2. Keep', '› 2. Keep'),
  ]) {
    expect(await keepCodexModel({
      read: async () => text,
      owns: () => true,
      key: async () => { throw new Error('an unmatched frame got a key'); },
      settle: async () => {},
    })).toBe(false);
  }
});

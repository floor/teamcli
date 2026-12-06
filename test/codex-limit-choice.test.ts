// Codex's "Approaching rate limits" chooser is read, never answered: the watch tells the seat's
// lead and types nothing (src/watch/codex-limit-choice.ts). Frames are synthetic.
import { expect, test } from 'bun:test';
import { CODEX_KEEP_MODEL, CODEX_MODEL_SWITCH, codexModelSwitchNotice, codexModelSwitchSelection } from '../src/watch/codex-limit-choice.ts';
import { readScreen } from '../src/watch/screen.ts';

import { codexChoiceFrame as frame } from './helpers/codex-limit-choice.ts';

test.each([1, 2, 3])('the measured chooser reads with its selected row (%i), and the profile calls it the model switch', (row) => {
  expect(codexModelSwitchSelection(frame(row))).toBe(row);
  const screen = readScreen('codex', frame(row));
  expect(screen.kind).toBe('rate limit');
  expect(screen.kind === 'rate limit' ? screen.reason : undefined).toBe(CODEX_MODEL_SWITCH);
});

test('a different chooser or more than one selected row is not the measured chooser', () => {
  for (const text of [
    frame(1).replace('Keep current model\n', 'Switch to another model\n'),
    frame(1).replace('  2. Keep', '› 2. Keep'),
  ]) {
    expect(codexModelSwitchSelection(text)).toBeNull();
  }
  expect(codexModelSwitchSelection(null)).toBeNull();
});

test('the lead\'s notice names the seat, says the chooser waits, and recommends the temporary keep', () => {
  expect(CODEX_KEEP_MODEL).toBe('2. Keep current model');
  expect(frame(2)).toContain(CODEX_KEEP_MODEL);
  expect(codexModelSwitchNotice('worker-1')).toBe(
    'worker-1 waits at Codex\'s "Approaching rate limits" model chooser, and the watch does not answer it; recommended answer: 2. Keep current model',
  );
});

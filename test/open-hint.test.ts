import { expect, test } from 'bun:test';
import { openHint } from '../src/client.ts';

test('open points to the public log command outside a turn and the local shim inside', () => {
  const hint = 'follow it with: team log lead@demo -f';
  expect(openHint(hint, '')).toBe('follow it with: team log lead@demo -f');
  expect(openHint(hint, 'turn-id')).toBe(hint);
  expect(openHint(undefined, '')).toBeUndefined();
  expect(openHint('another hint', '')).toBe('another hint');
});

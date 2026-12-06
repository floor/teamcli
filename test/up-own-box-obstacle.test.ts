// `team up` reads a box holding TeamCLI's own text as no obstacle, the same reading `team status`
// and the watch use (src/watch/own-box.ts). Seen on 2026-11-28: tester-codex (floor) held its own
// `/exit`; `team up tester-codex` refused with "holds unsent text; nothing closed" while the watch's
// clear waited on the seat's lost name. A person's draft still stops it. Frames are the Codex
// 0.167.0 unsent capture with its text replaced, and the live Codex frame of 2026-11-28.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { replacedScreenRefusal } from '../src/commands/up.ts';

const UNSENT = readFileSync(new URL('./fixtures/codex/0.167.0/unsent.txt', import.meta.url), 'utf8');
const LIVE_EXIT = readFileSync(new URL('./fixtures/exit-typing/codex-exit-leftover-ansi.txt', import.meta.url), 'utf8');
const boxed = (text: string): string => UNSENT.replace('Fix the failing test', text);
const seat = { name: 'tester-codex', cli: 'codex' };
const refusal = (screen: string) => replacedScreenRefusal(seat, 'w5P:p1', () => screen, 'idle');

describe('the box a repair reads before it acts', () => {
  test('TeamCLI\'s own exit text is no obstacle, in the captured box and in the live frame', () => {
    expect(refusal(boxed('/exit'))).toBeNull();
    expect(refusal(LIVE_EXIT)).toBeNull();
    expect(refusal(boxed('team: 2 unread messages waiting — read them all with: team drops --read --seat tester-codex'))).toBeNull();
  });

  test('a person\'s draft, or the exit text with words after it, still holds the seat', () => {
    expect(refusal(boxed('a draft of mine'))?.why).toContain('holds unsent text; nothing closed');
    expect(refusal(boxed('/exit when the tests pass'))?.why).toContain('holds unsent text; nothing closed');
  });
});

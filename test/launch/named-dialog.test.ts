// A launch stopped by a dialog says which one, and what the owner does. The fixture is the screen
// a real Claude Code 2.1.330 seat stopped at. Nothing here answers it.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { namedLaunchDialog } from '../../src/launch/named-dialog.ts';
import { readScreen } from '../../src/watch/screen.ts';

const FIX = join(import.meta.dir, '..', 'fixtures', 'claude-code');
const BYPASS = readFileSync(join(FIX, '2.1.330', 'bypass-permissions.txt'), 'utf8');
const IDLE = readFileSync(join(FIX, '2.1.326', 'idle.txt'), 'utf8');

describe('the Bypass Permissions warning', () => {
  test('reads as a question, and is named with the owner\'s exact step', () => {
    expect(readScreen('claude-code', BYPASS).kind).toBe('question');
    const named = namedLaunchDialog('claude-code', BYPASS);
    expect(named?.name).toBe("Claude Code's Bypass Permissions warning");
    expect(named?.step).toContain('`claude --dangerously-skip-permissions`');
    expect(named?.step).toContain('`Yes, I accept`');
    expect(named?.step).toContain('`team up`');
    expect(named?.step).toContain('never answers it');
  });

  test('is read through a boxed frame too', () => {
    const framed = BYPASS.split('\n').map((row) => `│ ${row} │`).join('\n');
    expect(namedLaunchDialog('claude-code', framed)).not.toBeNull();
  });

  test('another CLI, an idle screen, or no screen names nothing', () => {
    expect(namedLaunchDialog('codex', BYPASS)).toBeNull();
    expect(namedLaunchDialog('claude-code', IDLE)).toBeNull();
    expect(namedLaunchDialog('claude-code', null)).toBeNull();
  });

  test('the title quoted in a transcript, with no answer rows, names nothing', () => {
    expect(namedLaunchDialog('claude-code', `${IDLE}\nWARNING: Claude Code running in Bypass Permissions mode\n`)).toBeNull();
    expect(namedLaunchDialog('claude-code', 'see: WARNING: Claude Code running in Bypass Permissions mode\n❯ No, exit\n  Yes, I accept\n')).toBeNull();
  });
});

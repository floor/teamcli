// A launch stopped by a dialog says which one, and what the owner does. The fixture is the screen
// a real Claude Code 2.1.330 seat stopped at. Nothing here answers it.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateOf } from '../../src/commands/down.ts';
import { namedLaunchDialog, signInStop } from '../../src/launch/named-dialog.ts';
import { dialogKind } from '../../src/send/deliver.ts';
import { readScreen, stopReading } from '../../src/watch/screen.ts';
import { seatCanWork } from '../../src/watch/seat-can-work.ts';

const FIX = join(import.meta.dir, '..', 'fixtures', 'claude-code');
const BYPASS = readFileSync(join(FIX, '2.1.330', 'bypass-permissions.txt'), 'utf8');
const IDLE = readFileSync(join(FIX, '2.1.326', 'idle.txt'), 'utf8');
// A real launch of Claude Code 2.1.331 with no credential: the normal prompt, and one row saying so.
const SIGNED_OUT = readFileSync(join(FIX, '2.1.331', 'not-logged-in.txt'), 'utf8');
const NOTICE = '                                                                                           Not logged in · run /login';

describe('the Bypass Permissions warning', () => {
  test('reads as a confirmation, and is named with the owner\'s exact step', () => {
    expect(readScreen('claude-code', BYPASS).kind).toBe('confirmation');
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

describe('a Claude Code seat with no sign-in', () => {
  test('the captured prompt reads as a login screen, over its own empty box', () => {
    expect(SIGNED_OUT).toContain('API Usage Billing');
    expect(readScreen('claude-code', SIGNED_OUT)).toEqual({ kind: 'login', composer: 'idle' });
  });

  test('nothing that would type or push to the seat takes it for a free prompt', () => {
    expect(dialogKind('claude-code', SIGNED_OUT)).toBe('login');
    const work = seatCanWork({ seat: 'helper', cli: 'claude-code', screen: SIGNED_OUT });
    expect(work).toMatchObject({ ok: false, reason: 'not signed in', retry: false });
    expect('restart' in work).toBe(false);
  });

  test('a stop still reads its box, so the seat can be closed and relaunched', () => {
    expect(stopReading(readScreen('claude-code', SIGNED_OUT))).toEqual({ kind: 'idle' });
    expect(stateOf('idle', readScreen('claude-code', SIGNED_OUT), 'claude-code')).toBe('free');
    expect(stopReading({ kind: 'login' })).toEqual({ kind: 'login' });
  });

  test('the banner alone is not the state: a provider route shows it too', () => {
    const banner = SIGNED_OUT.replace(NOTICE, '');
    expect(banner).toContain('API Usage Billing');
    expect(readScreen('claude-code', banner).kind).toBe('idle');
  });

  test('the words quoted in a transcript are not the state', () => {
    const quoted = SIGNED_OUT.replace(NOTICE, '  The seat printed: Not logged in · run /login');
    expect(readScreen('claude-code', quoted).kind).toBe('idle');
    const flush = SIGNED_OUT.replace(NOTICE, 'Not logged in · run /login');
    expect(readScreen('claude-code', flush).kind).toBe('idle');
    const above = SIGNED_OUT.replace(NOTICE, `${NOTICE}\n  and the answer went on after it`);
    expect(readScreen('claude-code', above).kind).toBe('idle');
  });

  test('another CLI does not read the Claude row', () => {
    expect(readScreen('codex', SIGNED_OUT).kind).not.toBe('login');
  });

  test('the stop names the state and the owner\'s one step', () => {
    const stop = signInStop('claude-code');
    expect(stop.name).toBe("Claude Code's sign-in screen (not signed in)");
    expect(stop.step).toContain('`claude auth login`');
    expect(stop.step).toContain('`team up`');
    expect(stop.step).toContain('nothing was typed');
  });
});

const WORKTREE_TRUST = readFileSync(join(FIX, '2.1.346', 'folder-trust-repository.txt'), 'utf8');
test('the captured repository trust dialog names the workspace without changing admission', () => {
  expect(namedLaunchDialog('claude-code', WORKTREE_TRUST)?.name).toBe('folder trust for /workspace/project/reviewer');
  expect(namedLaunchDialog('codex', WORKTREE_TRUST)).toBeNull();
  expect(namedLaunchDialog('claude-code', WORKTREE_TRUST.replace('Yes, I trust this folder and its repository', 'a transcript quotation'))).toBeNull();
});
test('a folder-trust path is sanitized and bounded before display', () => {
  const named = namedLaunchDialog('claude-code', WORKTREE_TRUST.replace('/workspace/project/reviewer', '/workspace/' + 'a'.repeat(1000) + '\x07'));
  expect(named?.name.length).toBeLessThan(280);
  expect(named?.name).not.toContain('\x07');
});
// Synthetic, matching test/channel-dialog.test.ts; the supplied live capture ends before this frame.
test('a development-channel stop is named even when its channel is not auto-answerable', () => {
  const screen = 'WARNING: Loading development channels\nChannels: server:foreign\n❯ 1. I am using this for local development\n  2. Exit\nEnter to confirm · Esc to cancel\n';
  expect(namedLaunchDialog('claude-code', screen)?.name).toBe('development channels');
  expect(namedLaunchDialog('claude-code', screen.replace('  2. Exit', ''))).toBeNull();
});

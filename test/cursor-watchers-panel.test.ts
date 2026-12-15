// Regression tests for Cursor CLI idle prompt with a boxed "Watchers N" status panel above it.
// No existing Cursor capture includes the Watchers panel; the frames below are synthesized from
// test/fixtures/cursor/2.0.9/live-idle.txt (and 2026.10.22/idle.txt) plus the description of a
// boxed "Watchers 2" panel (no question, no options) drawn above the empty prompt.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSeatState } from '../src/status/state-reading.ts';
import { readScreen, type Screen } from '../src/watch/screen.ts';
import { classifyPromptKind, reconcileStatusWithScreen } from '../src/watch/status-events.ts';

const NOW = new Date('2026-12-13T20:30:00Z');
const FIX = join(import.meta.dir, 'fixtures', 'cursor');
const LIVE_IDLE = readFileSync(join(FIX, '2.0.9', 'live-idle.txt'), 'utf8');
const IDLE_2026 = readFileSync(join(FIX, '2026.10.22', 'idle.txt'), 'utf8');

/** Synthetic Cursor frame: boxed "Watchers 2" status panel (no question, no options) above
 *  the captured 2.0.9 bordered idle prompt (Grok 4.7). */
const WATCHERS_PANEL_BOXED = [
  ' ┌─ Watchers 2 ───────────────────────────────────────────┐',
  ' │  file-watch   active                                   │',
  ' │  test-watch   idle                                     │',
  ' └────────────────────────────────────────────────────────┘',
  LIVE_IDLE,
].join('\n');

/** Rounded-border variant above the captured 2.0.9 bordered idle prompt. */
const WATCHERS_PANEL_ROUNDED = [
  ' ╭─ Watchers 2 ───────────────────────────────────────────╮',
  ' │  mcp-inbox    listening                                │',
  ' │  fs-watcher   ready                                    │',
  ' ╰────────────────────────────────────────────────────────╯',
  LIVE_IDLE,
].join('\n');

/** Boxed "Watchers 3" panel above the unbordered 2026.10.22 idle prompt (with blank gap). */
const WATCHERS_PANEL_UNBORDERED = [
  ' ┌─ Watchers 3 ───────────────────────────────────────────┐',
  ' │  watch-a      idle                                     │',
  ' │  watch-b      idle                                     │',
  ' │  watch-c      idle                                     │',
  ' └────────────────────────────────────────────────────────┘',
  '',
  IDLE_2026,
].join('\n');

const CURSOR_DIALOG_FIXTURES: readonly [string, Screen['kind']][] = [
  ['2026.10.01/trust.txt', 'trust'],
  ['2026.10.01/trust-54.txt', 'trust'],
  ['2026.10.01/permission-plan.txt', 'confirmation'],
  ['2026.10.01/question.txt', 'question'],
  ['2026.10.14/trust.txt', 'trust'],
  ['2026.10.14/permission.txt', 'permission'],
  ['2026.10.14/question.txt', 'question'],
  ['2026.10.16/trust.txt', 'trust'],
  ['2026.10.16/permission.txt', 'permission'],
  ['2026.10.16/question.txt', 'question'],
];

describe('Cursor Watchers panel above an idle prompt is not a dialog', () => {
  for (const [label, frame] of [
    ['boxed Watchers 2 panel above bordered 2.0.9 idle prompt', WATCHERS_PANEL_BOXED],
    ['rounded Watchers 2 panel above bordered 2.0.9 idle prompt', WATCHERS_PANEL_ROUNDED],
    ['boxed Watchers 3 panel above unbordered 2026.10.22 idle prompt', WATCHERS_PANEL_UNBORDERED],
  ] as const) {
    test(`${label}: reads idle and clears false herdr blocked status to ready`, () => {
      expect(readScreen('cursor', frame).kind).toBe('idle');
      expect(classifyPromptKind('cursor', frame)).toBe('unknown');
      // When herdr misclassifies the boxed Watchers panel as `blocked`, screen verification
      // reconciles it back to `idle` and `readSeatState` reports `ready`, not `blocked: dialog`.
      expect(reconcileStatusWithScreen('cursor', 'blocked', frame)).toBe('idle');
      const state = readSeatState({
        cli: 'cursor',
        name: 'builder-cursor',
        status: 'blocked',
        screenText: frame,
        unsentSince: undefined,
        now: NOW,
      });
      expect(state.state).toBe('ready');
      expect(state.reason).toBeUndefined();
    });
  }

  test('real captured unified Cursor idle frame with Watchers 2 panel reads idle (not blocked)', () => {
    const idleFrame = readFileSync(join(FIX, 'unified', 'watchers-panel-idle.txt'), 'utf8');
    expect(readScreen('cursor', idleFrame).kind).toBe('idle');
    expect(classifyPromptKind('cursor', idleFrame)).toBe('unknown');
    expect(reconcileStatusWithScreen('cursor', 'blocked', idleFrame)).toBe('idle');
    const state = readSeatState({
      cli: 'cursor',
      name: 'builder-cursor',
      status: 'blocked',
      screenText: idleFrame,
      unsentSince: undefined,
      now: NOW,
    });
    expect(state.state).toBe('ready');
    expect(state.reason).toBeUndefined();

    // Draft text inside the same unified box reads unsent (never mistaken for idle).
    const unsentFrame = idleFrame.replace('  │ ❯        ', '  │ ❯ draft  ');
    expect(readScreen('cursor', unsentFrame).kind).toBe('unsent');
  });

  test('real captured unified Cursor working frame with Watchers 2 panel reads working', () => {
    const workingFrame = readFileSync(join(FIX, 'unified', 'watchers-panel-working.txt'), 'utf8');
    expect(readScreen('cursor', workingFrame).kind).toBe('working');
    expect(reconcileStatusWithScreen('cursor', 'done', workingFrame)).toBe('working');
  });

  test('captured Grok Build 2.0.15 unified idle frames (live Watchers + Ctrl+c:cancel, varying model/mode, blank line before [unified]) read idle', () => {
    // Live idle footer relayed by the entity main (2026-12-15): active Watchers panel, blank line
    // between bottom border and key-hint footer containing Ctrl+c:cancel and ending in [unified].
    const liveWatchersIdle = [
      '  ▾ Watchers 1',
      '  ⁙ Poll Outside queue changed                                                             74h11m',
      '',
      '  ╭────────────────────────────────────────────────────────────────────────────────────────────╮',
      '  │ ❯                                                                                          │',
      '  ╰───────────────────────────────────────────────────────── Grok 4.7 (high) · always-approve ─╯',
      '',
      '  Shift+Tab:mode │ Ctrl+c:cancel │ Ctrl+.:shortcuts                                    [unified]',
    ].join('\n');
    const rawModelFrame = [
      '  ╭─────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮',
      '  │ ❯                                                                                                               │',
      '  ╰──────────────────────────────────────────────────────────────────────────────── grok-4.7-high · always-approve ─╯',
      '',
      '                                                                                                            [unified]',
    ].join('\n');
    const autoFrame = [
      '  ╭─────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮',
      '  │ ❯                                                                                                               │',
      '  ╰──────────────────────────────────────────────────────────────────────────────────────────── Auto · auto-review ─╯',
      '',
      '                                                                                                            [unified]',
    ].join('\n');
    const variedModelModeFrame = [
      '  ╭────────────────────────────────────────────────────────────────────────────────────────────╮',
      '  │ ❯                                                                                          │',
      '  ╰────────────────────────────────────────────────── Custom Model v9 (xhigh) · custom-mode ───╯',
      '',
      '  Shift+Tab:mode  │  Ctrl+.:shortcuts                                                  [unified]',
    ].join('\n');
    for (const frame of [liveWatchersIdle, rawModelFrame, autoFrame, variedModelModeFrame]) {
      expect(readScreen('cursor', frame).kind).toBe('idle');
      expect(readScreen('grok', frame).kind).toBe('idle');
      expect(reconcileStatusWithScreen('cursor', 'blocked', frame)).toBe('idle');
    }
    expect(readScreen('cursor', liveWatchersIdle.replace('  │ ❯    ', '  │ ❯ hi ')).kind).toBe('unsent');
    expect(readScreen('grok', liveWatchersIdle.replace('  │ ❯    ', '  │ ❯ hi ')).kind).toBe('unsent');

    const signInFrame = [
      '                                                Choose a sign-in method',
      '                                  ▶ Sign in with Cursor',
      '                                    For Cursor and unified accounts, and work SSO',
      '                                    Sign in with Grok',
      '    Select ↑/↓ | Continue Enter | Continue signed out Esc | Quit Ctrl+q',
    ].join('\n');
    expect(readScreen('cursor', signInFrame).kind).toBe('login');
    expect(readScreen('grok', signInFrame).kind).toBe('login');
  });

  test('an unrecognized screen with herdr status=blocked still fails closed as blocked', () => {
    const unknownFrame = [
      ' ┌─ Unexpected modal ───────────────────────┐',
      ' │  Press a key to continue                 │',
      ' └──────────────────────────────────────────┘',
    ].join('\n');
    expect(readScreen('cursor', unknownFrame).kind).toBe('unknown');
    expect(reconcileStatusWithScreen('cursor', 'blocked', unknownFrame)).toBe('blocked');
    const state = readSeatState({
      cli: 'cursor',
      name: 'builder-cursor',
      status: 'blocked',
      screenText: unknownFrame,
      unsentSince: undefined,
      now: NOW,
    });
    expect(state.state).toBe('blocked: dialog');
    expect(state.reason).toBe('dialog');
  });

  for (const [relPath, expectedKind] of CURSOR_DIALOG_FIXTURES) {
    test(`real Cursor dialog fixture ${relPath} still reads ${expectedKind} and blocked`, () => {
      const frame = readFileSync(join(FIX, relPath), 'utf8');
      expect(readScreen('cursor', frame).kind).toBe(expectedKind);
      expect(reconcileStatusWithScreen('cursor', 'blocked', frame)).toBe('blocked');
      expect(reconcileStatusWithScreen('cursor', 'idle', frame)).toBe('blocked');
      const state = readSeatState({
        cli: 'cursor',
        name: 'builder-cursor',
        status: 'blocked',
        screenText: frame,
        unsentSince: undefined,
        now: NOW,
      });
      expect(state.state.startsWith('blocked:')).toBe(true);
      expect(state.reason).toBe('dialog');
    });
  }
});

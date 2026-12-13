import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { conditionOfRow, readSeatState } from '../src/status/state-reading.ts';
import { readScreen } from '../src/watch/screen.ts';

const FIXTURE = join(import.meta.dir, 'fixtures', 'claude-code', '2.1.346', 'stop-hook.txt');

describe('Claude Code Stop hook screen classification', () => {
  test('captured Stop-hook screen reads as working, never permission', () => {
    const raw = readFileSync(FIXTURE, 'utf8');
    expect(readScreen('claude-code', raw)).toEqual({ kind: 'working' });
  });

  test('captured Stop-hook screen with composer rule scrolled off reads as working, never permission', () => {
    const raw = readFileSync(FIXTURE, 'utf8');
    // Drop the composer rules and footer so without_rule permission rule is exercised against the transcript above the Stop hook.
    const scrolled = raw.split('\n').slice(0, 5).join('\n');
    expect(readScreen('claude-code', scrolled)).toEqual({ kind: 'working' });
  });

  test('captured Stop-hook screen in a narrow pane without esc-to-interrupt still reads as working, not idle', () => {
    const raw = readFileSync(FIXTURE, 'utf8').replace(' · esc to interrupt · ← for agents', '');
    expect(readScreen('claude-code', raw)).toEqual({ kind: 'working' });
  });

  test('a real permission dialog without composer rule still reads as permission', () => {
    const dialog = [
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
    ].join('\n');
    expect(readScreen('claude-code', dialog)).toEqual({ kind: 'permission' });
  });
});

describe('status when screen cannot be read while herdr reports working', () => {
  test('reports screen unread instead of working when screenText is undefined or blank', () => {
    for (const screenText of [undefined, '', '   \n  ']) {
      const reading = readSeatState({
        cli: 'claude-code',
        name: 'architect',
        status: 'working',
        screenText,
        unsentSince: undefined,
        now: new Date('2026-12-13T10:00:00Z'),
      });
      expect(reading.state).not.toBe('working');
      expect(reading.state).toContain('unread');
      expect(reading.unread).toBe(true);
      expect(conditionOfRow(reading)).toMatchObject({ state: 'unknown', reason: 'unread' });
    }
  });

  test('keeps working when screenText is present and readable', () => {
    const raw = readFileSync(FIXTURE, 'utf8');
    const reading = readSeatState({
      cli: 'claude-code',
      name: 'architect',
      status: 'working',
      screenText: raw,
      unsentSince: undefined,
      now: new Date('2026-12-13T10:00:00Z'),
    });
    expect(reading.state).toBe('working');
    expect(reading.unread).toBeUndefined();
    expect(conditionOfRow(reading)).toMatchObject({ state: 'working' });
  });
});

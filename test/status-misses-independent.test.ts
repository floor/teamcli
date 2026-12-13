import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setHerdrRun } from '../src/herdr.ts';
import { conditionOfRow, readSeatState } from '../src/status/state-reading.ts';
import { readScreen } from '../src/watch/screen.ts';

const MUTATING = ['send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start', 'delete', 'rename', 'signal', 'run'];

setHerdrRun((args) => {
  for (const word of args) {
    if (MUTATING.includes(word)) throw new Error('a live terminal host was called');
  }
  if (args.includes('list')) return [];
  return { sessions: [] };
});

const root = join(import.meta.dir, 'fixtures', 'claude-code');

function readFixture(...parts: string[]): string {
  return readFileSync(join(root, ...parts), 'utf8');
}

const stopHook = readFixture('2.1.346', 'stop-hook.txt');
const narrowWorking = readFixture('2.1.302', 'working.txt');
const narrowPermission = readFixture('2.1.289', 'permission-create-plain.txt');
const widePermission = readFixture('2.1.302', 'permission.txt');

function oneLine(text: string, needle: string): string {
  const hits = text.split('\n').filter((row) => row.includes(needle));
  if (hits.length !== 1) throw new Error('expected one captured line containing ' + needle);
  return hits[0] ?? '';
}

const hookSpinner = oneLine(stopHook, 'running Stop hook');
const workingSpinner = oneLine(narrowWorking, 'Channeling');
const cutoffFooter = oneLine(narrowWorking, 'shift+tab to cycle');
const interruptFooter = oneLine(stopHook, 'esc to interrupt');

function dialogBlock(text: string): string {
  const rows = text.split('\n');
  let at = -1;
  for (let i = 0; i < rows.length; i++) {
    if (/^\s*[─━]{8,}\s*$/.test(rows[i] ?? '')) at = i;
  }
  if (at < 0) throw new Error('captured rule line missing');
  const block = rows.slice(at);
  if (block.length > 0 && block[block.length - 1] === '') block.pop();
  return block.join('\n');
}

function pane(parts: string[]): string {
  const text = parts.join('\n');
  const count = text.split('\n').length;
  if (count > 20) throw new Error('spliced pane is outside the 20-line window: ' + String(count));
  return text;
}

function kind(text: string): string {
  return readScreen('claude-code', text).kind;
}

describe('stop-hook screen stays working', () => {
  test('captured Stop-hook fixture reads working', () => {
    expect(hookSpinner.includes('running Stop hook')).toBe(true);
    expect(kind(stopHook)).toBe('working');
  });

  test('narrow working capture cuts off esc to interrupt and still reads working', () => {
    expect(narrowWorking.includes('esc to interrupt')).toBe(false);
    expect(cutoffFooter.includes('esc to interrupt')).toBe(false);
    expect(cutoffFooter.includes('shift+tab to cycle')).toBe(true);
    expect(kind(narrowWorking)).toBe('working');
  });
});

describe('real permission dialog stays permission around a spinner', () => {
  test('narrow permission capture reads permission', () => {
    expect(kind(narrowPermission)).toBe('permission');
  });

  test('wide permission capture reads permission', () => {
    expect(kind(widePermission)).toBe('permission');
  });

  const dialogs: Array<[string, string]> = [
    ['narrow', dialogBlock(narrowPermission)],
    ['wide', dialogBlock(widePermission)],
  ];
  const lines: Array<[string, string]> = [
    ['hook spinner', hookSpinner],
    ['working spinner', workingSpinner],
    ['cutoff footer', cutoffFooter],
    ['interrupt footer', interruptFooter],
  ];

  for (const [dialogName, dialog] of dialogs) {
    for (const [lineName, line] of lines) {
      test(lineName + ' above a ' + dialogName + ' permission dialog reads permission', () => {
        const text = pane([line, dialog]);
        expect(text.includes(line)).toBe(true);
        expect(text.includes('Do you want to create')).toBe(true);
        expect(kind(text)).toBe('permission');
      });
      const stale = lineName !== 'cutoff footer';
      test(lineName + ' below a ' + dialogName + ' permission dialog reads ' + (stale ? 'working' : 'permission'), () => {
        const text = pane([dialog, line]);
        expect(text.includes(line)).toBe(true);
        expect(text.includes('Esc to cancel')).toBe(true);
        expect(kind(text)).toBe(stale ? 'working' : 'permission');
      });
    }
  }
});

describe('working seat with a blank or missing screen', () => {
  const now = new Date('2026-12-13T10:00:00Z');

  function readingOf(screenText: string | undefined) {
    return readSeatState({
      cli: 'claude-code',
      name: 'worker',
      status: 'working',
      screenText,
      unsentSince: undefined,
      now,
    });
  }

  test('missing screen reports unknown screen unread', () => {
    const reading = readingOf(undefined);
    expect(reading.state).toBe('unknown: screen unread');
    expect(reading.state).not.toBe('working');
    expect(reading.unread).toBe(true);
    expect(conditionOfRow(reading)).toMatchObject({ state: 'unknown', reason: 'unread' });
  });

  test('blank screen reports unknown screen unread', () => {
    for (const screenText of ['', '   \n  ']) {
      const reading = readingOf(screenText);
      expect(reading.state).toBe('unknown: screen unread');
      expect(reading.unread).toBe(true);
      expect(conditionOfRow(reading)).toMatchObject({ state: 'unknown', reason: 'unread' });
    }
  });

  test('readable Stop-hook screen with herdr working stays working', () => {
    const reading = readingOf(stopHook);
    expect(kind(stopHook)).toBe('working');
    expect(reading.state).toBe('working');
    expect(reading.unread).toBeUndefined();
    expect(conditionOfRow(reading).state).toBe('working');
    expect(conditionOfRow(reading).reason).toBeNull();
  });
});

describe('herdr word reconciled with the screen', () => {
  const now = new Date('2026-12-13T11:00:00Z');

  function fixture(...parts: string[]): string {
    return readFileSync(join(import.meta.dir, 'fixtures', ...parts), 'utf8');
  }

  function seat(cli: string, status: string, screenText: string) {
    return readSeatState({
      cli,
      name: 'worker',
      status,
      screenText,
      unsentSince: undefined,
      now,
    });
  }

  test('cursor done with a working screen reads working', () => {
    const raw = fixture('cursor', '2026.10.01', 'working.txt');
    expect(readScreen('cursor', raw).kind).toBe('working');
    const reading = seat('cursor', 'done', raw);
    expect(reading.state).toBe('working');
    expect(conditionOfRow(reading).state).toBe('working');
  });

  test('antigravity idle with a working screen reads working', () => {
    const raw = fixture('antigravity', '1.4.2', 'working.txt');
    expect(readScreen('antigravity', raw).kind).toBe('working');
    const reading = seat('antigravity', 'idle', raw);
    expect(reading.state).toBe('working');
    expect(conditionOfRow(reading).state).toBe('working');
  });

  test('gemini idle with a working screen reads working', () => {
    const raw = fixture('gemini', '0.64.0', 'working.txt');
    expect(readScreen('gemini', raw).kind).toBe('working');
    const reading = seat('gemini', 'idle', raw);
    expect(reading.state).toBe('working');
    expect(conditionOfRow(reading).state).toBe('working');
  });

  test('jules idle or done with a working screen reads working', () => {
    const raw = fixture('jules', '0.1.42', 'working.txt');
    expect(readScreen('jules', raw).kind).toBe('working');
    for (const status of ['idle', 'done']) {
      const reading = seat('jules', status, raw);
      expect(reading.state).toBe('working');
      expect(conditionOfRow(reading).state).toBe('working');
    }
  });

  const dialogs: Array<[string, string]> = [
    ['cursor', '2026.10.14'],
    ['antigravity', '1.4.2'],
    ['gemini', '0.64.0'],
  ];

  for (const [cli, version] of dialogs) {
    test(cli + ' permission dialog reads blocked for idle, working, and done', () => {
      const raw = fixture(cli, version, 'permission.txt');
      expect(readScreen(cli, raw).kind).toBe('permission');
      for (const status of ['idle', 'working', 'done']) {
        const reading = seat(cli, status, raw);
        expect(reading.state.startsWith('blocked')).toBe(true);
        expect(reading.reason).toBe('dialog');
        expect(conditionOfRow(reading).state).toBe('blocked');
      }
    });
  }

  test('claude idle or done with a Stop-hook screen stays unblocked', () => {
    expect(readScreen('claude-code', stopHook).kind).toBe('working');
    for (const status of ['idle', 'done']) {
      const reading = seat('claude-code', status, stopHook);
      expect(reading.state).not.toBe('working');
      expect(reading.state.startsWith('blocked')).toBe(false);
    }
  });

  test('claude herdr working plus the 2.1.302 permission screen reads blocked dialog', () => {
    expect(readScreen('claude-code', widePermission).kind).toBe('permission');
    const busy = seat('claude-code', 'working', widePermission);
    expect(busy.state).toBe('blocked: dialog (permission)');
    expect(busy.reason).toBe('dialog');
    expect(conditionOfRow(busy)).toMatchObject({ state: 'blocked', reason: 'dialog' });
  });

  test('codex idle or done stays put, and herdr working plus permission reads blocked dialog', () => {
    const raw = fixture('codex', '0.161.0', 'working.txt');
    expect(readScreen('codex', raw).kind).toBe('working');
    for (const status of ['idle', 'done']) {
      const reading = seat('codex', status, raw);
      expect(reading.state).not.toBe('working');
      expect(reading.state.startsWith('blocked')).toBe(false);
    }
    const perm = fixture('codex', '0.161.0', 'permission.txt');
    expect(readScreen('codex', perm).kind).toBe('permission');
    const busy = seat('codex', 'working', perm);
    expect(busy.state).toBe('blocked: dialog (permission)');
    expect(busy.reason).toBe('dialog');
    expect(conditionOfRow(busy)).toMatchObject({ state: 'blocked', reason: 'dialog' });
  });
});

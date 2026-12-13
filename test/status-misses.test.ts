import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateTeamFile } from '../src/file/validate.ts';
import { emptySession } from '../src/state.ts';
import { compare } from '../src/status/compare.ts';
import { conditionOfRow, readSeatState } from '../src/status/state-reading.ts';
import { readScreen } from '../src/watch/screen.ts';
import { classifyPromptKind, reconcileStatusWithScreen } from '../src/watch/status-events.ts';

const FIXTURES = join(import.meta.dir, 'fixtures');
const FIXTURE = join(FIXTURES, 'claude-code', '2.1.346', 'stop-hook.txt');

describe('status observes long Codex drafts without declaring their boxes empty', () => {
  const now = new Date('2026-12-13T10:00:00Z');
  for (const name of ['rules-fit-17', 'rules-fit-19', 'rules-fit-20', 'rules-medium', 'rules-scrolled', 'rules-scrolled-narrow', 'rules-short']) {
    test(`${name}: an idle or done seat reports its long draft`, () => {
      const raw = readFileSync(join(FIXTURES, 'codex', '0.160.0', `${name}.txt`), 'utf8');
      for (const status of ['idle', 'done']) {
        const reading = readSeatState({ cli: 'codex', name: 'worker', status, screenText: raw, unsentSince: undefined, now });
        expect(reading.state).toBe('draft ?');
        expect(reading.screen.kind).toBe('unsent');
        expect(reading.draft).toBeNull();
        expect(conditionOfRow(reading)).toMatchObject({ state: 'draft', reason: null });
      }
      const working = readSeatState({ cli: 'codex', name: 'worker', status: 'working', screenText: raw, unsentSince: undefined, now });
      expect(working.state).toBe('working');
    });
  }
});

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

  test('Stop-hook spinner below a transcript horizontal rule and numbered Yes/No reads as working, never permission', () => {
    const raw = readFileSync(FIXTURE, 'utf8');
    const spinnerLine = raw.split('\n').find((l) => l.includes('running Stop hook'))!;
    const pane = [
      '────────────────────────────────────────────────────────────────────────────────',
      '1. Yes',
      '2. No',
      '',
      spinnerLine,
    ].join('\n');
    expect(readScreen('claude-code', pane)).toEqual({ kind: 'working' });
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

  test('stale permission or question dialog above a hook spinner, working spinner, or esc-to-interrupt reads working, not question', () => {
    const raw = readFileSync(FIXTURE, 'utf8');
    const hookSpinner = raw.split('\n').find((l) => l.includes('running Stop hook'))!;
    const interruptFooter = raw.split('\n').find((l) => l.includes('esc to interrupt'))!;
    const workingSpinner = readFileSync(join(FIXTURES, 'claude-code', '2.1.302', 'working.txt'), 'utf8')
      .split('\n')
      .find((l) => l.includes('Channeling'))!;
    const permDialog = readFileSync(join(FIXTURES, 'claude-code', '2.1.302', 'permission.txt'), 'utf8')
      .split('\n')
      .slice(-9)
      .join('\n');
    for (const activeLine of [hookSpinner, workingSpinner, interruptFooter]) {
      expect(readScreen('claude-code', `${permDialog}\n${activeLine}`)).toEqual({ kind: 'working' });
      expect(readScreen('claude-code', `${activeLine}\n${permDialog}`)).toEqual({ kind: 'permission' });
    }
    const staleQuestion = [
      '────────────────────────────────────────────────────────────────────────────────',
      'Choose an option:',
      'Enter to confirm · Esc to cancel',
      hookSpinner,
    ].join('\n');
    expect(readScreen('claude-code', staleQuestion)).toEqual({ kind: 'working' });
  });
});

describe('status reconciles herdr status with screen the way watch does', () => {
  const now = new Date('2026-12-13T10:00:00Z');

  test('cursor herdr done with a working screen reads working', () => {
    const raw = readFileSync(join(FIXTURES, 'cursor', '2026.10.01', 'working.txt'), 'utf8');
    const reading = readSeatState({ cli: 'cursor', name: 'worker', status: 'done', screenText: raw, unsentSince: undefined, now });
    expect(reading.state).toBe('working');
    expect(conditionOfRow(reading)).toMatchObject({ state: 'working' });
  });

  test('antigravity herdr idle with a working screen reads working', () => {
    const raw = readFileSync(join(FIXTURES, 'antigravity', '1.4.2', 'working.txt'), 'utf8');
    const reading = readSeatState({ cli: 'antigravity', name: 'worker', status: 'idle', screenText: raw, unsentSince: undefined, now });
    expect(reading.state).toBe('working');
    expect(conditionOfRow(reading)).toMatchObject({ state: 'working' });
  });

  test('gemini herdr idle with a working screen reads working', () => {
    const raw = readFileSync(join(FIXTURES, 'gemini', '0.64.0', 'working.txt'), 'utf8');
    const reading = readSeatState({ cli: 'gemini', name: 'worker', status: 'idle', screenText: raw, unsentSince: undefined, now });
    expect(reading.state).toBe('working');
    expect(conditionOfRow(reading)).toMatchObject({ state: 'working' });
  });

  test('cursor herdr working with a permission screen reads blocked', () => {
    const raw = readFileSync(join(FIXTURES, 'cursor', '2026.10.14', 'permission.txt'), 'utf8');
    const reading = readSeatState({ cli: 'cursor', name: 'worker', status: 'working', screenText: raw, unsentSince: undefined, now });
    expect(reading.state).toBe('blocked: dialog (permission)');
    expect(reading.reason).toBe('dialog');
  });

  test('reliable CLI (claude-code) keeps herdr idle unchanged', () => {
    const raw = readFileSync(FIXTURE, 'utf8');
    const reading = readSeatState({ cli: 'claude-code', name: 'worker', status: 'idle', screenText: raw, unsentSince: undefined, now });
    expect(reading.state).not.toBe('working');
  });

  test('claude-code and codex herdr working with a live permission dialog read blocked, while stale dialog above spinner stays working', () => {
    const claudePerm = readFileSync(join(FIXTURES, 'claude-code', '2.1.302', 'permission.txt'), 'utf8');
    const claudeReading = readSeatState({ cli: 'claude-code', name: 'worker', status: 'working', screenText: claudePerm, unsentSince: undefined, now });
    expect(claudeReading.state).toBe('blocked: dialog (permission)');
    expect(claudeReading.reason).toBe('dialog');
    expect(conditionOfRow(claudeReading)).toMatchObject({ state: 'blocked', reason: 'dialog' });

    const codexPerm = readFileSync(join(FIXTURES, 'codex', '0.161.0', 'permission.txt'), 'utf8');
    const codexReading = readSeatState({ cli: 'codex', name: 'worker', status: 'working', screenText: codexPerm, unsentSince: undefined, now });
    expect(codexReading.state).toBe('blocked: dialog (permission)');
    expect(codexReading.reason).toBe('dialog');
    expect(conditionOfRow(codexReading)).toMatchObject({ state: 'blocked', reason: 'dialog' });

    const hookSpinner = readFileSync(FIXTURE, 'utf8').split('\n').find((l) => l.includes('running Stop hook'))!;
    const stale = `${claudePerm.split('\n').slice(-9).join('\n')}\n${hookSpinner}`;
    const staleReading = readSeatState({ cli: 'claude-code', name: 'worker', status: 'working', screenText: stale, unsentSince: undefined, now });
    expect(staleReading.state).toBe('working');
    expect(conditionOfRow(staleReading)).toMatchObject({ state: 'working' });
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

  test('compare does not attach "screen reading is unread" beside a working row', () => {
    const raw = readFileSync(FIXTURE, 'utf8');
    const example = readFileSync(join(FIXTURES, 'example.yaml'), 'utf8');
    const parsed = validateTeamFile(example);
    if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
    const seat = parsed.team.seats[0]!;
    const report = compare(
      parsed.team,
      parsed.team.session,
      emptySession(),
      {
        running: true,
        workspaces: [],
        agents: [{ name: seat.name, agent: 'claude', workspace: 'ws-1', pane: 'pane-1', cwd: seat.cwd, status: 'working' }],
        screens: { 'pane-1': raw },
      },
      new Date('2026-12-13T10:00:00Z'),
    );
    const row = report.rows.find((r) => r.name === seat.name);
    expect(row?.state).toBe('working');
    expect(row?.model).toBe(`${seat.display} (declared)`);
    expect(row?.model).not.toContain('unread');
    expect(report.notes.join('\n')).not.toContain('screen reading is unread');
  });
});

describe('Claude Code /tasks background-tasks panel is a view, not a question dialog', () => {
  const TASKS_PANEL_CAPTURE = [
    '⏺ Review checks pass in both browsers.',
    '',
    '✻ Baked for 15s · done 1:13 PM',
    '',
    '✻ Waiting for 1 background agent to finish',
    '',
    '────────────────────────────────────────────────────────────────────────────────',
    '  Background',
    '  6 background tasks',
    '',
    '    Shells',
    '  ❯ ⏺ cd /tmp/acme/seat-tmp/sample-run…                    running',
    '',
    '    Background agents',
    '    ⏺ Review PR #101 hotfix                                running · Opus 5.5',
    '',
    '    Scheduled',
    '    ◯ Twice-daily issue check                              7 8,20 * * *',
    '    ◯ Daily 18:00Z coverage line                           every day at 7:02 PM',
    '    ◯ Hourly seat check                                    every hour at :43',
    '    ◯ Library-drift check                                  13 8,20 * * *',
    '',
    '      System tasks                                         1 hidden',
    '',
    '      Earlier in this session (21)',
    '',
    '  ↑/↓ to navigate · x to stop · enter to view · esc to close',
  ].join('\n');

  const TASKS_PANEL_SHORT = [
    '────────────────────────────────────────────────────────────────────────────────',
    '  Background',
    '  2 background tasks',
    '',
    '    Shells',
    '  ❯ ⏺ sleep 60                                             running',
    '',
    '  ↑/↓ to navigate · x to stop · enter to view · esc to close',
  ].join('\n');

  test.each([
    ['full capture (rule scrolled out of 20-line window)', TASKS_PANEL_CAPTURE],
    ['short panel (rule inside 20-line window)', TASKS_PANEL_SHORT],
  ])('%s is not classified as question or blocked', (_label, screenText) => {
    const screen = readScreen('claude-code', screenText);
    expect(screen.kind).not.toBe('question');
    expect(screen.kind).not.toBe('idle');
    expect(classifyPromptKind('claude-code', screenText)).toBe('unknown');

    expect(reconcileStatusWithScreen('claude-code', 'working', screenText)).toBe('working');
    const working = readSeatState({
      cli: 'claude-code',
      name: 'lead',
      status: 'working',
      screenText,
      unsentSince: undefined,
      now: new Date('2026-12-13T12:15:00Z'),
    });
    expect(working.state).toBe('working: background');

    expect(reconcileStatusWithScreen('claude-code', 'idle', screenText)).toBe('idle');
    const idle = readSeatState({
      cli: 'claude-code',
      name: 'lead',
      status: 'idle',
      screenText,
      unsentSince: undefined,
      now: new Date('2026-12-13T12:15:00Z'),
    });
    expect(idle.state.startsWith('blocked')).toBe(false);
  });

  test('a real question dialog with ↑/↓ to navigate still reads as question and blocked', () => {
    const question = [
      '────────────────────────────────────────────────────────────────────────────────',
      '☐ Strategy',
      'Which approach should we take?',
      '  ❯ 1. Option A',
      '    2. Option B',
      '  ↑/↓ to navigate · Enter to select · Esc to cancel',
    ].join('\n');
    expect(readScreen('claude-code', question).kind).toBe('question');
    expect(classifyPromptKind('claude-code', question)).toBe('question');
    const reading = readSeatState({
      cli: 'claude-code',
      name: 'lead',
      status: 'working',
      screenText: question,
      unsentSince: undefined,
      now: new Date('2026-12-13T12:15:00Z'),
    });
    expect(reading.state).toBe('blocked: dialog (question)');
  });
});

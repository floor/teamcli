// The screens that must hold a typed wake, read the way the watch reads them. Seen live on
// 2026-11-28 (team material, tester-glm on a GLM endpoint): the pointer echoed at the prompt and,
// under it, the CLI's own error row. The screen read it as an idle prompt, so every pass typed
// another wake into a seat out of quota with a full conversation. No live pane.
import { describe, expect, test } from 'bun:test';
import { quotaOutDetail, quotaOutOf } from '../src/send/quota-out.ts';
import type { CheckContext, Report, SeatObservation } from '../src/watch/check.ts';
import { providerError } from '../src/watch/checks/provider-error.ts';
import { readScreen, type Screen } from '../src/watch/screen.ts';
import { seatReadingOf } from '../src/watch/seat-notice.ts';
import { firstHoldOfPause, wakePauseOf } from '../src/watch/wake-pause.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeBox } from './helpers.ts';

const ECHO = '❯ team: 11 unread messages waiting — read them all with: team drops --read --seat tester-glm [w:9cfb]';
const GLM_FULL = '  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7] · /clear to start fresh';
// The same row as a narrower pane wraps it: the continuation rows at the text column.
const GLM_FULL_WRAPPED = [
  '  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) ·',
  '     [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28]',
  '     [20261128064658cbdff62381d941a7] · /clear to start fresh',
].join('\n');
// The row as the live frame broke it on 2026-11-28: after the date, so the time sat on the next
// row and the reset read `2026-11-29` alone.
const GLM_FULL_DATE_WRAP = [
  '  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29',
  '     16:33:28][20261128064658cbdff62381d941a7] · /clear to start fresh',
].join('\n');
const GLM_LIMIT = '  ⎿  API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7]';
const FULL = '  ⎿  Prompt is too long · automatic compaction failed: API Error: 500 {"type":"error","error":{"type":"api_error"}}';

const pane = (...rows: string[]): string => `${[ECHO, ...rows].join('\n')}\n\n${claudeBox('')}`;
const RESET = { kind: 'at', value: '2026-11-29 16:33:28' } as const;

describe('the CLI\'s own error row under the prompt echo', () => {
  test('out of quota with a full context: a wall, its zone-less reset read as printed', () => {
    for (const row of [GLM_FULL, GLM_FULL_WRAPPED, GLM_FULL_DATE_WRAP]) {
      const screen = readScreen('claude-code', pane(row));
      expect(screen).toEqual({ kind: 'rate limit', reset: RESET, reason: 'context full and out of quota: compaction failed on the usage limit' });
    }
  });

  test('out of quota alone: a plain quota wall with its reset', () => {
    expect(readScreen('claude-code', pane(GLM_LIMIT))).toEqual({ kind: 'rate limit', reset: RESET });
  });

  test('a full context whose compaction failed on anything else: no reset, a fresh start', () => {
    expect(readScreen('claude-code', pane(FULL))).toEqual({ kind: 'rate limit', reset: null, reason: 'context full: compaction failed, needs a fresh start' });
  });

  test('a message body quoting the same words is not the wall', () => {
    const quoted = GLM_FULL.trim().replace(/^⎿\s+/, '');
    // A typed line or a person's words: the prompt echo, never the CLI's `⎿` error row.
    expect(readScreen('claude-code', `❯ please look at this: ${quoted}\n\n${claudeBox('')}`).kind).toBe('idle');
    // A body the seat read through a tool, with its answer after it: the turn went on.
    expect(readScreen('claude-code', pane('⏺ Bash(team drops --read)', GLM_FULL, '', '⏺ Read it; the sender quotes an error.')).kind).toBe('idle');
    expect(readScreen('claude-code', pane('⏺ Bash(team drops --read)', FULL, '', '⏺ Done.')).kind).toBe('idle');
  });
});

describe('the Kimi seat whose every turn fails on its model', () => {
  // md3io's operator on 2026-11-28 (the pane as read, branch and folder renamed): each wake got
  // "There's an issue with the selected model (k3-256k)" seven rows from the bottom, under a box
  // whose opening rule carries the seat's label, so the reading was an idle prompt.
  const KIMI = readFileSync(new URL('./fixtures/fallback-reads/claude-code/model-fault-kimi-ansi.txt', import.meta.url), 'utf8');

  test('the screen reads as a provider error on the model, never idle', () => {
    expect(readScreen('claude-code', KIMI)).toEqual({ kind: 'provider error', reason: 'model' });
  });
});

describe('what the lead and a sender are told', () => {
  const observed = (screen: Screen): SeatObservation => ({
    name: 'tester-glm', seat: { cli: 'claude-code', model: 'm', version: '1', display: 'tester-glm' }, rule: undefined, agent: undefined, herdr: true,
    screen, cli: 'claude-code', vendor: 'zhipu', account: 'zhipu', quota: [], identity: 'same', launcher: false, continuity: 'other',
    running: true, recorded: 'ready', quiet: true, working: false, prompt: false, lead: false, parked: false, stopped: false, attention: null,
    dialogText: null, model: null, history: { lastWorking: undefined, idleSince: undefined }, queued: false,
  }) as unknown as SeatObservation;

  test('the seat notice names a full context, not a bare usage limit', () => {
    const full = seatReadingOf(observed(readScreen('claude-code', pane(FULL))), new Set());
    expect(full).toEqual({ kind: 'stuck', cause: 'limit', text: 'its screen reads context full: compaction failed, needs a fresh start' });
    const both = seatReadingOf(observed(readScreen('claude-code', pane(GLM_FULL))), new Set());
    expect(both).toMatchObject({ kind: 'stuck', cause: 'limit' });
    expect(both.kind === 'stuck' ? both.text : '').toBe('its screen reads context full and out of quota: compaction failed on the usage limit (resets 2026-11-29 16:33:28)');
    // A plain limit keeps its words.
    const limit = seatReadingOf(observed(readScreen('claude-code', pane(GLM_LIMIT))), new Set());
    expect(limit.kind === 'stuck' ? limit.text : '').toBe('a usage limit screen is up (resets 2026-11-29 16:33:28)');
  });

  test('the watch report names the full context and the reset', () => {
    const reports: Report[] = [];
    const ctx = { now: 0, once: (key: string, text: string, to: Report['to'] = 'operator') => ({ key, text, to }), keep: () => {}, memory: <T>(_k: string, start: () => T) => start() } as unknown as CheckContext;
    for (const one of providerError.run(observed(readScreen('claude-code', pane(GLM_FULL))), ctx)) reports.push(one as Report);
    expect(reports.map((one) => one.text)).toContain('tester-glm context full and out of quota: compaction failed on the usage limit, resets at 2026-11-29 16:33:28');
  });

  test('a held send says what the screen needs', () => {
    const full = quotaOutOf('claude-code', pane(FULL));
    expect(full).not.toBeNull();
    expect(quotaOutDetail({ account: 'zhipu' }, full!)).toBe('context full: compaction failed, needs a fresh start on zhipu; nothing was sent');
    const limit = quotaOutOf('claude-code', pane(GLM_LIMIT));
    expect(quotaOutDetail({ account: 'zhipu' }, limit!)).toBe('quota out on zhipu, resets at 2026-11-29 16:33:28; nothing was sent');
  });
});

describe('the pause that holds a wake', () => {
  const PAUSE = { by: 'lead', at: '2026-11-26T11:59:46Z', stops: [{ seat: 'tester-glm' }] };

  test('a seat\'s own pause always holds; a team pause spares the lead', () => {
    expect(wakePauseOf({ seat_pauses: { 'tester-glm': PAUSE } }, 'tester-glm', false)).toEqual({ scope: 'seat', pause: PAUSE });
    expect(wakePauseOf({ seat_pauses: { 'tester-glm': PAUSE } }, 'tester-glm', true)).toEqual({ scope: 'seat', pause: PAUSE });
    expect(wakePauseOf({ pause: PAUSE }, 'tester-glm', false)).toEqual({ scope: 'team', pause: PAUSE });
    expect(wakePauseOf({ pause: PAUSE }, 'lead', true)).toBeNull();
    expect(wakePauseOf({}, 'tester-glm', false)).toBeNull();
    expect(wakePauseOf(null, 'tester-glm', false)).toBeNull();
  });

  test('the hold is said once per pause, and again for a new pause', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wake-pause-'));
    try {
      const held = { scope: 'seat' as const, pause: PAUSE };
      expect(firstHoldOfPause(dir, held)).toBe(true);
      expect(firstHoldOfPause(dir, held)).toBe(false);
      expect(firstHoldOfPause(dir, { scope: 'seat', pause: { ...PAUSE, at: '2026-11-28T08:00:00Z' } })).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

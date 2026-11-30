// Claude Code's provider-error and rate-limit screens, built from the sentences a seat printed.
// The box under the error is the idle box, which is what the watch used to see. Gemini's
// quota-exhausted dialog is the captured screen, with the reset time it prints.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { claudeBox } from './helpers.ts';
import { classifyComposer, readScreen, screenWord } from '../src/watch/screen.ts';

const lost = `API Error: Connection lost mid-response. The response above may be incomplete.\n${claudeBox('')}`;
const limit = `API Error: Request rejected (429) · Usage limit reached for 5 hour. Your limit will reset at 11:00\n${claudeBox('')}`;
const geminiDialog = readFileSync(new URL('./fixtures/gemini/0.64.0/rate-limit.txt', import.meta.url), 'utf8');
const codexModelSwitch = `Approaching rate limits
Switch to gpt-6-luna for lower credit usage?


› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.
  2. Keep current model
  3. Keep current model (never show again)  Hide future rate limit reminders about switching models

  enter select · esc back
`;

describe('Claude Code provider errors', () => {
  test('connection lost above an idle box is a provider error, and the box alone is not a prompt', () => {
    expect(readScreen('claude-code', lost)).toEqual({ kind: 'provider error' });
    expect(classifyComposer('claude-code', lost.split('\n')).kind).toBe('unknown');
    expect(readScreen('claude-code', claudeBox(''))).toEqual({ kind: 'idle' });
  });

  test('a 429 above an idle box is a rate limit and carries the reset time', () => {
    expect(readScreen('claude-code', limit)).toEqual({ kind: 'rate limit', reset: { kind: 'at', value: '11:00' } });
    expect(classifyComposer('claude-code', limit.split('\n')).kind).toBe('unknown');
  });

  test('the Kimi monthly refusal and its retry row hold the empty box without inventing a reset', () => {
    const error = "⏺ API Error: Request rejected (429) · You've reached your monthly usage limit for this billing cycle. Your quota will reset";
    const wrap = '  in the next cycle. To continue now, purchase extra usage or upgrade your plan:\n  https://www.kimi.com/settings/subscription?tab=quota';
    const retry = "✻ 429 You've reached your monthly usage limit for this billing cycle. Your quota will reset in … · retrying in 34s · attempt 7/10";
    expect(readScreen('claude-code', `${error}\n${wrap}\n\n${claudeBox('')}`)).toMatchObject({ kind: 'rate limit', reset: null });
    expect(readScreen('claude-code', `${retry}\n\n${claudeBox('')}`)).toMatchObject({ kind: 'rate limit', reset: null });
    expect(readScreen('claude-code', `${retry}\n\n${claudeBox('draft')}`).kind).toBe('unsent');
    expect(readScreen('claude-code', `❯ ${error}\n${wrap}\nThe next step continued.\n${claudeBox('')}`).kind).toBe('idle');
  });

  test('the rejected line is the same limit screen with 403, the other class the field report names', () => {
    expect(readScreen('claude-code', limit.replace('(429)', '(403)'))).toEqual({ kind: 'rate limit', reset: { kind: 'at', value: '11:00' } });
  });

  test('a working line does not hide the error', () => {
    const both = `API Error: Connection lost mid-response. The response above may be incomplete.\nesc to interrupt\n${claudeBox('')}`;
    expect(readScreen('claude-code', both).kind).toBe('provider error');
  });
});

describe('Gemini quota dialogs', () => {
  test('the captured exhausted-quota dialog is a rate limit, and the reset time it prints is read', () => {
    expect(readScreen('gemini', geminiDialog)).toEqual({ kind: 'rate limit', reset: { kind: 'at', value: '2:10 PM GMT+2' } });
  });
});

describe('Codex rate-limit model switch', () => {
  test('the complete numbered choice is a blocked rate limit with its action reason', () => {
    const reading = readScreen('codex', codexModelSwitch);
    expect(reading).toEqual({ kind: 'rate limit', reset: null, reason: 'needs a choice: rate-limit model switch' });
    expect(classifyComposer('codex', codexModelSwitch.split('\n')).kind).toBe('unknown');
    expect(screenWord(reading)).toBe('blocked');
  });

  test('an incomplete or altered choice is not named as the model-switch dialog', () => {
    expect(readScreen('codex', codexModelSwitch.replace('3. Keep current model (never show again)', '3. Keep current model')).kind).toBe('unknown');
  });
});

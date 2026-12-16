// Neutralized coordinator-supplied 1.5.32 frame. No live pane or account is read.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { readScreen } from '../src/watch/screen.ts';

const frame = (name: string) => readFileSync(new URL(`./fixtures/antigravity/${name}.txt`, import.meta.url), 'utf8');
const IDLE = frame('1.5.32/idle-runtime-history');
const WORKING = frame('1.5.30/working-spinner');
const NOW = new Date('2026-12-16T08:49:00Z');

async function wake(before: string) {
  let clock = 0;
  let prompted = false;
  const prompts: string[] = [];
  const host: TypedWakeHost = {
    read: () => prompted ? WORKING : before,
    prompt: (_pane, line) => { prompts.push(line); prompted = true; return true; },
    type: () => { throw new Error('an agent prompt must not paste'); },
    enter: () => { throw new Error('an agent prompt must not press Enter'); },
    key: () => { throw new Error('a draft or dialog must not receive keys'); },
    wait: async ms => { clock += ms; },
  };
  const result = await deliverTypedWake(host, 'synthetic-pane', 'Read the waiting build brief.', 'antigravity',
    { now: () => clock, settleMs: 1, pollMs: 1, verifyMs: 2, workingBoundMs: 2 });
  return { result, prompts };
}

test('the neutralized idle capture uses the last rule-bounded prompt after runtime history', () => {
  expect(readScreen('antigravity', IDLE)).toEqual({ kind: 'idle' });
  expect(readSeatState({ cli: 'antigravity', name: 'worker', status: 'done', screenText: IDLE,
    unsentSince: undefined, now: NOW }).state).toBe('ready');
});

test('the captured empty composer takes one guarded wake despite historical runtime prompts', async () => {
  const { result, prompts } = await wake(IDLE);
  expect(result).toMatchObject({ delivered: true, typed: true, tries: 1 });
  expect(prompts).toEqual(['Read the waiting build brief.']);
});

test('the captured current draft wins over earlier runtime prompts and receives no wake', async () => {
  const text = IDLE.replace(/^>$/m, '> unfinished draft');
  expect(readScreen('antigravity', text).kind).toBe('unsent');
  const { result, prompts } = await wake(text);
  expect(result.delivered).toBe(false);
  expect(prompts).toEqual([]);
});

test('a mismatched closing rule never falls back to a historical runtime prompt', async () => {
  const rows = IDLE.split('\n');
  const closing = rows.findLastIndex(row => /^─{8,}$/.test(row));
  rows[closing] = '─'.repeat(20);
  const text = rows.join('\n');
  expect(readScreen('antigravity', text).kind).toBe('unknown');
  const { result, prompts } = await wake(text);
  expect(result.delivered).toBe(false);
  expect(prompts).toEqual([]);
});

for (const kind of ['trust', 'permission', 'question'] as const) {
  test(`a real ${kind} after runtime history still refuses a wake`, async () => {
    const text = `${IDLE.split('\n').slice(0, -5).join('\n')}\n${frame(`1.4.2/${kind}`)}`;
    expect(readScreen('antigravity', text).kind).toBe(kind);
    const { result, prompts } = await wake(text);
    expect(result.delivered).toBe(false);
    expect(result).not.toHaveProperty('deferred');
    expect(prompts).toEqual([]);
  });
}

// Synthetic action rows quoted by the coordinator; no live pane or account is read.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { readScreen } from '../src/watch/screen.ts';

const frame = (name: string) => readFileSync(new URL(`./fixtures/antigravity/${name}.txt`, import.meta.url), 'utf8');
const SUMMARY = frame('midturn-action-summary-synthetic');
const READY = frame('background-ready-tail');
const NOW = new Date('2026-12-16T08:49:00Z');

async function wake(before: string) {
  let clock = 0;
  const prompts: string[] = [];
  const host: TypedWakeHost = {
    read: () => before,
    prompt: (_pane, line) => { prompts.push(line); return true; },
    type: () => { throw new Error('an agent prompt must not paste'); },
    enter: () => { throw new Error('an agent prompt must not press Enter'); },
    key: () => { throw new Error('a working turn must not receive keys'); },
    wait: async ms => { clock += ms; },
  };
  const result = await deliverTypedWake(host, 'synthetic-pane', 'Read the waiting build brief.', 'antigravity',
    { now: () => clock, settleMs: 1, pollMs: 1, verifyMs: 2, workingBoundMs: 2 });
  return { result, prompts };
}

test('completed action summaries at the visible tail without a composer are still a working turn', () => {
  expect(readScreen('antigravity', SUMMARY)).toEqual({ kind: 'working' });
  expect(readSeatState({ cli: 'antigravity', name: 'worker', status: 'idle', screenText: SUMMARY,
    unsentSince: undefined, now: NOW }).state).toBe('working');
});

test('a mid-turn action summary defers its wake instead of raising a blocked wake', async () => {
  const { result, prompts } = await wake(SUMMARY);
  expect(result).toMatchObject({ delivered: false, typed: false, tries: 0, deferred: true });
  expect(prompts).toEqual([]);
});

for (const tail of [
  '● Explored 2 files (...)',
  '… 22 more actions (10 reads, 10 commands, 2 tools) …',
  '● Ran 5 commands (2 failed) (ctrl+o to expand)',
]) {
  test(`an individual visible action-summary tail remains working: ${tail}`, () => {
    expect(readScreen('antigravity', `${tail}\n`)).toEqual({ kind: 'working' });
  });
}

test('historical summaries above the ready background composer do not hold its wake', () => {
  expect(readScreen('antigravity', `${SUMMARY}\n${READY}`)).toMatchObject({ kind: 'idle', backgroundTasks: 1 });
});

test('historical summaries above a draft do not turn the draft into a working turn', () => {
  expect(readScreen('antigravity', `${SUMMARY}\n${READY.replace(/^>$/m, '> unfinished draft')}`).kind).toBe('unsent');
});

test('a summary quoted above later prose with no composer remains unknown', () => {
  expect(readScreen('antigravity', `${SUMMARY}\nAn unrecognised layout follows.\n`).kind).toBe('unknown');
});

for (const kind of ['trust', 'permission', 'question'] as const) {
  test(`a real ${kind} after action summaries still refuses a wake`, async () => {
    const text = `${SUMMARY}\n${frame(`1.4.2/${kind}`)}`;
    expect(readScreen('antigravity', text).kind).toBe(kind);
    const { result, prompts } = await wake(text);
    expect(result.delivered).toBe(false);
    expect(result).not.toHaveProperty('deferred');
    expect(prompts).toEqual([]);
  });
}

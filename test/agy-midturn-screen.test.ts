// Synthetic action rows quoted by the coordinator; no live pane or account is read.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { readScreen } from '../src/watch/screen.ts';
import { watchdogPass, watchdogState, type WatchdogSeat } from '../src/seat-health/pass.ts';
import { WATCHDOG_AFTER_MS } from '../src/seat-health/proof.ts';
import { reconcileStatusWithScreen } from '../src/watch/status-events.ts';

const frame = (name: string) => readFileSync(new URL(`./fixtures/antigravity/${name}.txt`, import.meta.url), 'utf8');
const SUMMARY = frame('midturn-action-summary-synthetic');
const READY = frame('background-ready-tail');
const IDLE = frame('1.5.32/idle-runtime-history');
const NOW = new Date('2026-12-16T08:49:00Z');

async function wake(before: string, afterPrompt?: string) {
  let clock = 0;
  let prompted = false;
  const prompts: string[] = [];
  const host: TypedWakeHost = {
    read: () => prompted ? afterPrompt ?? before : before,
    prompt: (_pane, line) => { prompts.push(line); prompted = true; return true; },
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

test('the neutralized idle capture uses the last rule-bounded prompt after runtime history', () => {
  expect(readScreen('antigravity', IDLE)).toEqual({ kind: 'idle' });
  expect(readSeatState({ cli: 'antigravity', name: 'worker', status: 'done', screenText: IDLE,
    unsentSince: undefined, now: NOW }).state).toBe('ready');
});

test('the captured empty composer takes one guarded wake despite historical runtime prompts', async () => {
  const { result, prompts } = await wake(IDLE, SUMMARY);
  expect(result).toMatchObject({ delivered: true, typed: true, tries: 1 });
  expect(prompts).toEqual(['Read the waiting build brief.']);
});

test('the captured current draft wins over earlier runtime prompts and receives no wake', async () => {
  const text = IDLE.replace(/^>$/m, '> unfinished draft');
  expect(readScreen('antigravity', text).kind).toBe('unsent');
  const { result, prompts } = await wake(text, SUMMARY);
  expect(result.delivered).toBe(false);
  expect(prompts).toEqual([]);
});

test('a mismatched closing rule never falls back to a historical runtime prompt', async () => {
  const rows = IDLE.split('\n');
  const closing = rows.findLastIndex(row => /^─{8,}$/.test(row));
  rows[closing] = '─'.repeat(20);
  const text = rows.join('\n');
  expect(readScreen('antigravity', text).kind).toBe('unknown');
  const { result, prompts } = await wake(text, SUMMARY);
  expect(result.delivered).toBe(false);
  expect(prompts).toEqual([]);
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

const observed = (plain: string): WatchdogSeat => ({
  seat: 'worker', cli: 'antigravity', hostStatus: 'idle', plain,
  screenKind: readScreen('antigravity', plain).kind,
  reconciled: reconcileStatusWithScreen('antigravity', 'idle', plain),
  presenceAt: null, processes: [{ pid: 1, argv0: 'shell', shell: true, cli: false },
    { pid: 2, argv0: 'agy', shell: false, cli: true }],
  session: { kind: 'bound' }, resume: 'agy --conversation=synthetic',
});

test('an unchanged summary still escalates at the existing watchdog window', () => {
  const state = watchdogState();
  const limits = { afterMs: WATCHDOG_AFTER_MS, autoRestart: 0 };
  expect(watchdogPass(state, [observed(SUMMARY)], NOW.getTime(), limits)).toEqual([]);
  expect(watchdogPass(state, [observed(SUMMARY)], NOW.getTime() + WATCHDOG_AFTER_MS - 1, limits)).toEqual([]);
  expect(watchdogPass(state, [observed(SUMMARY)], NOW.getTime() + WATCHDOG_AFTER_MS, limits))
    .toEqual([{ kind: 'lead', text: 'worker: automatic restart is off' }]);
  expect(watchdogPass(state, [observed(SUMMARY)], NOW.getTime() + WATCHDOG_AFTER_MS + 1, limits)).toEqual([]);
});

test('the default watchdog still plans the existing restart for an unchanged summary', () => {
  const state = watchdogState();
  expect(watchdogPass(state, [observed(SUMMARY)], NOW.getTime())).toEqual([]);
  expect(watchdogPass(state, [observed(SUMMARY)], NOW.getTime() + WATCHDOG_AFTER_MS))
    .toMatchObject([{ kind: 'restart', seat: 'worker' }]);
});

test('new action output resets the stillness clock and a real idle prompt ends it', () => {
  const state = watchdogState();
  const limits = { afterMs: WATCHDOG_AFTER_MS, autoRestart: 0 };
  const start = NOW.getTime();
  watchdogPass(state, [observed(SUMMARY)], start, limits);
  watchdogPass(state, [observed(SUMMARY.replace('5 commands', '6 commands'))], start + 1, limits);
  expect(watchdogPass(state, [observed(SUMMARY.replace('5 commands', '6 commands'))], start + WATCHDOG_AFTER_MS, limits)).toEqual([]);
  expect(watchdogPass(state, [observed(READY)], start + WATCHDOG_AFTER_MS + 1, limits)).toEqual([]);
  expect(watchdogPass(state, [observed(SUMMARY)], start + 2 * WATCHDOG_AFTER_MS, limits)).toEqual([]);
});

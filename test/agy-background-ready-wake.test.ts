// Neutralized captured frames; no live pane, CLI, account or settings are read.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { readScreen } from '../src/watch/screen.ts';

const frame = (path: string) => readFileSync(new URL(`./fixtures/antigravity/${path}`, import.meta.url), 'utf8');
const READY = frame('1.5.31/background-ready-tail.txt');
const WORKING = frame('1.5.30/working-spinner.txt');
const LINE = 'Read the waiting build brief.';

async function wake(before: string, second?: string) {
  let prompted = false;
  let reads = 0;
  let clock = 0;
  const prompts: string[] = [];
  const host: TypedWakeHost = {
    read: () => prompted ? WORKING : reads++ === 0 || second === undefined ? before : second,
    prompt: (_pane, line) => { prompts.push(line); prompted = true; return true; },
    type: () => { throw new Error('an agent prompt must not paste'); },
    enter: () => { throw new Error('an agent prompt must not press Enter'); },
    key: () => { throw new Error('a background task is never dismissed'); },
    wait: async ms => { clock += ms; },
  };
  const result = await deliverTypedWake(host, 'fixture-pane', LINE, 'antigravity',
    { now: () => clock, settleMs: 1, pollMs: 1, verifyMs: 2, workingBoundMs: 2 });
  return { result, prompts };
}

test('the captured ready tail takes one wake while its background task runs', async () => {
  expect(readScreen('antigravity', READY)).toMatchObject({ kind: 'idle', backgroundTasks: 1 });
  expect(readSeatState({ cli: 'antigravity', name: 'worker', status: 'working', screenText: READY,
    unsentSince: undefined, now: new Date('2026-12-16T07:33:00Z') }).state).toBe('waiting (1 task)');
  const { result, prompts } = await wake(READY);
  expect(result.delivered).toBe(true);
  expect(prompts).toEqual([LINE]);
});

test('old working text above the captured complete ready composer does not hold a wake', async () => {
  const complete = `${READY.split('\n').slice(0, 5).join('\n')}\n${frame('background-tasks-idle.txt')}`;
  expect(readScreen('antigravity', complete).kind).toBe('idle');
  const { result, prompts } = await wake(complete);
  expect(result.delivered).toBe(true);
  expect(prompts).toEqual([LINE]);
});

test('a draft in the same captured tail stays untouched', async () => {
  const draft = READY.replace(/^>$/m, '> an unfinished draft');
  expect(readScreen('antigravity', draft).kind).toBe('unsent');
  const { result, prompts } = await wake(draft);
  expect(result.delivered).toBe(false);
  expect(prompts).toEqual([]);
});

for (const name of ['working-spinner', 'working-plan', 'working-task']) {
  test(`the captured foreground ${name} still refuses a wake`, async () => {
    const foreground = frame(`1.5.30/${name}.txt`);
    expect(readScreen('antigravity', foreground).kind).toBe('working');
    const { result, prompts } = await wake(foreground);
    expect(result.delivered).toBe(false);
    expect(prompts).toEqual([]);
  });
}

test('foreground work appearing between the two ready reads prevents the prompt', async () => {
  const { result, prompts } = await wake(READY, WORKING);
  expect(result.delivered).toBe(false);
  expect(prompts).toEqual([]);
});

for (const kind of ['trust', 'permission', 'question']) {
  test(`a captured ${kind} with a background task still refuses a wake`, async () => {
    const dialog = frame(`1.4.2/${kind}.txt`)
      .replace(/(Gemini 4 Argon · medium)/, '$1 · 1 task(s) · /tasks');
    expect(readScreen('antigravity', dialog).kind).toBe(kind);
    const { result, prompts } = await wake(dialog);
    expect(result.delivered).toBe(false);
    expect(prompts).toEqual([]);
  });
}

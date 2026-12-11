import { expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { CHORES_NICE_PRIORITY, lowerChoresPriority, serveChoresChild } from '../src/daemon/chores/child.ts';
import type { ChoresChildConfig, ChoresChildMessage } from '../src/daemon/chores/protocol.ts';

function makeConfig(roots: string[], beatMs = 5_000): ChoresChildConfig {
  return {
    home: '/tmp/synthetic-chores-home',
    version: 1,
    since: '2026-12-11T20:00:00.000Z',
    beatMs,
    sliceMs: 50,
    routes: roots.map((root, i) => ({
      root,
      dir: `${root}/.agents`,
      session: `sim-${i}`,
      team: `team_${i}`,
    })),
  };
}

function collectFrames(stdout: PassThrough): { frames: ChoresChildMessage[]; ready: Promise<void> } {
  const frames: ChoresChildMessage[] = [];
  let resolveReady!: () => void;
  const ready = new Promise<void>((r) => { resolveReady = r; });
  let buf = '';
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line) as ChoresChildMessage;
        frames.push(msg);
        if (msg.type === 'ready') resolveReady();
      }
      nl = buf.indexOf('\n');
    }
  });
  return { frames, ready };
}

test('shared chores child bounds concurrent passes instead of launching all roots at once', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const { frames, ready } = collectFrames(stdout);
  const roots = Array.from({ length: 6 }, (_, i) => `/tmp/r${i}`);

  let inFlight = 0;
  let peakInFlight = 0;
  let completed = 0;

  const done = serveChoresChild({
    config: makeConfig(roots, 60_000),
    stdin,
    stdout,
    pass: async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      completed += 1;
      return [];
    },
  });

  await ready;
  stdin.write(`${JSON.stringify({ type: 'tick', id: 't1', at: '2026-12-11T20:00:00.000Z' })}\n`);
  const deadline = Date.now() + 2_000;
  while (completed < 6 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  stdin.write(`${JSON.stringify({ type: 'stop', why: 'done' })}\n`);
  await done;

  expect(completed).toBe(6);
  expect(peakInFlight).toBeLessThanOrEqual(2);
  expect(frames.some((f) => f.type === 'ready')).toBe(true);
});

test('slow pass and slow presence back off exponentially instead of spinning every beat', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const { ready } = collectFrames(stdout);

  let clock = Date.parse('2026-12-11T20:00:00.000Z');
  let passRuns = 0;
  let presenceRuns = 0;

  const done = serveChoresChild({
    config: makeConfig(['/tmp/slow-root'], 5_000),
    stdin,
    stdout,
    now: () => new Date(clock),
    pass: async () => {
      passRuns += 1;
      // Simulate a slow pass (>= beatMs: 5500 ms)
      clock += 5_500;
      return [];
    },
    presence: {
      run: async (_route, input) => {
        presenceRuns += 1;
        // Simulate a slow presence pass (3500 ms on a 5000 ms beat)
        clock += 3_500;
        return {
          proofs: input.readings.map((r) => ({ seat: r.seat, miss: 'not proven' })),
          notes: [],
        };
      },
    },
  });

  await ready;
  // First nudge triggers pass #1 (takes 5500 ms -> backs off 10s).
  stdin.write(`${JSON.stringify({ type: 'tick', id: 't1', at: new Date(clock).toISOString() })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  expect(passRuns).toBe(1);

  // Advance only 5s (still inside 10s backoff window) and nudge again -> must be skipped.
  clock += 5_000;
  stdin.write(`${JSON.stringify({ type: 'tick', id: 't2', at: new Date(clock).toISOString() })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  expect(passRuns).toBe(1);

  // Advance another 6s (past 10s backoff window) -> pass #2 runs.
  clock += 6_000;
  stdin.write(`${JSON.stringify({ type: 'tick', id: 't3', at: new Date(clock).toISOString() })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  expect(passRuns).toBe(2);

  // Presence #1 (takes 3500 ms >= 2500 ms -> backs off 10s).
  stdin.write(`${JSON.stringify({
    type: 'presence',
    id: 'p1',
    root: '/tmp/slow-root',
    at: new Date(clock).toISOString(),
    readings: [{ seat: 'lead', failed: 'no route' }],
  })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  expect(presenceRuns).toBe(1);

  // Advance 5s (still inside 10s backoff) -> presence #2 must be skipped.
  clock += 5_000;
  stdin.write(`${JSON.stringify({
    type: 'presence',
    id: 'p2',
    root: '/tmp/slow-root',
    at: new Date(clock).toISOString(),
    readings: [{ seat: 'lead', failed: 'no route' }],
  })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  expect(presenceRuns).toBe(1);

  // Advance 6s (past 10s backoff) -> presence #3 runs.
  clock += 6_000;
  stdin.write(`${JSON.stringify({
    type: 'presence',
    id: 'p3',
    root: '/tmp/slow-root',
    at: new Date(clock).toISOString(),
    readings: [{ seat: 'lead', failed: 'no route' }],
  })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  expect(presenceRuns).toBe(2);

  stdin.write(`${JSON.stringify({ type: 'stop', why: 'done' })}\n`);
  await done;
});

test('lowerChoresPriority sets nice level 10 and handles permission errors safely', () => {
  const calls: Array<[number, number]> = [];
  expect(lowerChoresPriority((pid, prio) => { calls.push([pid, prio]); })).toBe(true);
  expect(calls).toEqual([[0, CHORES_NICE_PRIORITY]]);
  expect(lowerChoresPriority(() => { throw new Error('EACCES'); })).toBe(false);
});

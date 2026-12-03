import { expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { serveChoresChild } from '../src/daemon/chores/child.ts';
import { CHORES_FRAME_LIMIT, type ChoresChildConfig } from '../src/daemon/chores/protocol.ts';
import { spawnChoresChild, type ChoresChildEvent } from '../src/daemon/chores/spawn.ts';
import { machineConfigDir } from '../src/daemon/paths.ts';
import { childStepsAt, createChildSteps, traceChildStep } from '../src/diagnostics/child-steps.ts';

const AT = '2026-11-30T08:00:00.000Z';

function config(home: string): ChoresChildConfig {
  return { version: 1, home, beatMs: 20, sliceMs: 5, since: AT, routes: [] };
}

test('the child replaces oversized UTF-8 notes between its heartbeats and suppresses repeats', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const frames: { type: string; text?: string }[] = [];
  const lineSizes: number[] = [];
  let beats = 0;
  stdout.on('data', (line: Buffer) => {
    lineSizes.push(line.length - 1);
    const frame = JSON.parse(line.toString('utf8'));
    frames.push(frame);
    if (frame.type === 'heartbeat' && ++beats === 2) stdin.end();
  });
  const text = 'é'.repeat(CHORES_FRAME_LIMIT / 2);
  const bytes = Buffer.byteLength(JSON.stringify({ type: 'note', text }));
  const home = '/synthetic';
  const served = serveChoresChild({
    config: {
      ...config(home),
      routes: [{ root: home, team: 'test', session: 'test', watch: { teamFile: '/synthetic/team.yaml', presence: false } }],
    },
    stdin,
    stdout,
    pass: async () => [],
    watchFactory: ({ log }) => {
      log(text);
      log(text);
      return { beat() {}, fault() {}, async stop() {} };
    },
  });
  expect(await served).toBe(0);
  const received = frames.filter((frame) => frame.type === 'heartbeat' || frame.text?.startsWith('dropped oversized'));
  expect(received.map((frame) => frame.type)).toEqual(['heartbeat', 'note', 'heartbeat']);
  expect(received[1]?.text).toBe(`dropped oversized child note frame (${bytes} bytes)`);
  expect(Math.max(...lineSizes)).toBeLessThanOrEqual(CHORES_FRAME_LIMIT);
});

test('the host skips a five-megabyte legacy frame across chunks and reads the next frame whole', async () => {
  const home = mkdtempSync(join(tmpdir(), 'team-chores-frames-'));
  const fakeProcess = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: null,
  });
  const child = spawnChoresChild({
    config: config(home),
    entry: '/synthetic/chores.ts',
    spawn: (() => fakeProcess as unknown as ChildProcess) as unknown as typeof import("node:child_process").spawn,
  });
  const events: ChoresChildEvent[] = [];
  child.subscribe((event) => events.push(event));
  const beat = { type: 'heartbeat', at: AT, rssBytes: 42, busy: null, markerCache: null, cpuMs: null } as const;
  const nextBeat = { ...beat, rssBytes: 43 };
  const next = JSON.stringify(nextBeat);
  try {
    fakeProcess.stdout.write(`${JSON.stringify(beat)}\n{"type":"note","text":"`);
    const fragment = 'x'.repeat(16 * 1024);
    for (let i = 0; i < 320; i += 1) fakeProcess.stdout.write(fragment);
    fakeProcess.stdout.write(`"}\n${next.slice(0, 17)}`);
    fakeProcess.stdout.write(`${next.slice(17)}\n`);
    // A second oversized line in the same minute gets counted without another immediate note.
    fakeProcess.stdout.write(`${JSON.stringify({ type: 'note', text: 'x'.repeat(CHORES_FRAME_LIMIT) })}\n`);
    expect(events).toEqual([
      { kind: 'message', message: beat },
      { kind: 'note', text: 'dropped 1 oversized child frame' },
      { kind: 'message', message: nextBeat },
    ]);
  } finally {
    fakeProcess.stdout.end();
    fakeProcess.stderr.end();
    fakeProcess.emit('close', 0, null);
    await child.exited;
    const dir = machineConfigDir(home);
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
    rmdirSync(dir);
    rmdirSync(dirname(dir));
    rmdirSync(home);
  }
});

test('first-cycle notes stay small as terminal-host call history grows, with full totals', () => {
  let latest = '';
  let largest = 0;
  const steps = createChildSteps((text) => {
    latest = text;
    largest = Math.max(largest, Buffer.byteLength(JSON.stringify({ type: 'note', text })));
  }, () => 0);
  try {
    for (let i = 0; i < 5_000; i += 1) traceChildStep('terminal-host pane capture', () => ['pane']);
    expect(largest).toBeLessThan(CHORES_FRAME_LIMIT / 2);
    const summary = childStepsAt(latest, 0);
    expect(summary).toContain('terminal-host pane capture=0.0ms/5000calls/5000items[{"ok":5000}]');
    expect(summary).toContain('4984 omitted');
  } finally {
    steps.stop();
  }
});

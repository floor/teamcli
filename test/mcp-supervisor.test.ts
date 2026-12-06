import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isInboxServe } from '../src/mcp/supervisor.ts';

const fixture = join(import.meta.dir, 'fixtures', 'inbox-supervisor-worker.ts');
const epoch = 'run_0123456789ab';
const oldEpoch = 'run_aaaaaaaaaaaa';

type Reply = { pid: number; parent: number; epoch: string; replacement: boolean; line: string };

test('only a serving invocation starts a supervisor', () => {
  expect(isInboxServe(['--seat', 'reader', 'serve'])).toBe(true);
  expect(isInboxServe(['serve', '--seat', '--help'])).toBe(false);
  expect(isInboxServe(['status', '--seat', 'serve'])).toBe(false);
  expect(isInboxServe(['serve', '--seat', 'reader', '--json'])).toBe(false);
});

function start(mode: string) {
  const parent = spawn(process.execPath, [fixture, mode, '--epoch', oldEpoch], { stdio: ['pipe', 'pipe', 'pipe'] });
  const reader = createInterface({ input: parent.stdout });
  const output = reader[Symbol.asyncIterator]();
  const errors: string[] = [];
  parent.stderr.setEncoding('utf8').on('data', (text: string) => errors.push(text));
  return {
    parent,
    ended: once(parent, 'close') as Promise<[number | null, NodeJS.Signals | null]>,
    errors,
    async next(): Promise<Reply> {
      const { done, value } = await output.next();
      if (done) throw new Error(`supervisor ended without a reply: ${errors.join('')}`);
      return JSON.parse(value) as Reply;
    },
    stop() {
      parent.stdin.end();
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGTERM');
      reader.close();
    },
  };
}

test('ten installs keep one supervising parent and at most one worker, without losing queued lines', async () => {
  const scene = start('installs');
  const calls = [...Array.from({ length: 10 }, (_, index) => `install-${index}`), 'last'];
  scene.parent.stdin.end(`${calls.join('\n')}\n`);
  const children = new Set<number>();
  try {
    for (const [index, call] of calls.entries()) {
      const reply = await scene.next();
      expect(reply).toMatchObject({ line: call, parent: scene.parent.pid, epoch: index === 0 ? oldEpoch : epoch, replacement: index > 0 });
      for (const earlier of children) expect(() => process.kill(earlier, 0)).toThrow(/ESRCH|no such process/i);
      children.add(reply.pid);
    }
    expect(children.size).toBe(11);
    expect(await scene.ended).toEqual([0, null]);
    expect(scene.errors).toEqual([]);
  } finally {
    scene.stop();
  }
});

test('a line the worker had asked for but never accepted goes to the replacement once', async () => {
  const scene = start('unaccepted');
  try {
    scene.parent.stdin.end('unaccepted line\n');
    expect(await scene.next()).toMatchObject({ line: 'unaccepted line', parent: scene.parent.pid, epoch, replacement: true });
    expect(await scene.ended).toEqual([0, null]);
  } finally {
    scene.stop();
  }
});

test('shutdown forwards to the worker and prevents a reload even if the worker requests one', async () => {
  const scene = start('signal');
  try {
    const ready = await scene.next();
    expect(ready).toMatchObject({ line: 'ready', parent: scene.parent.pid });
    scene.parent.kill('SIGTERM');
    expect(await scene.next()).toEqual({ ...ready, line: 'stopping' });
    expect(await scene.ended).toEqual([1, null]);
    expect(() => process.kill(ready.pid, 0)).toThrow();
  } finally {
    scene.stop();
  }
});

test('a crash propagates, and a reload code without an epoch handoff fails', async () => {
  const crashed = start('crash');
  try {
    crashed.parent.stdin.end('crash\n');
    expect(await crashed.next()).toMatchObject({ line: 'crash', replacement: false });
    expect(await crashed.ended).toEqual([17, null]);
  } finally {
    crashed.stop();
  }
  const missing = start('unannounced');
  try {
    expect(await missing.ended).toEqual([1, null]);
    expect(missing.errors.join('')).toContain('could not start or hand over');
  } finally {
    missing.stop();
  }
});

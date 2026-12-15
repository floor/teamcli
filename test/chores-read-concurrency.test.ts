// Twelve synthetic hosted roots, matching the incident's root count. Children are interpreter
// delays only: no terminal host, CLI session, process argument reader or real home is used.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execText, type ChildLedger } from '../src/child.ts';
import { childPool, withChildPool } from '../src/child-pool.ts';
import { serveChoresChild } from '../src/daemon/chores/child.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });

test('one chores child caps simultaneous read children across twelve routes and still reads every route', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let running = 0;
  let peak = 0;
  const ledger: ChildLedger = {
    running: () => running,
    start: () => {
      running++;
      peak = Math.max(peak, running);
      let ended = false;
      return () => { if (!ended) { ended = true; running--; } };
    },
  };
  const base = mkdtempSync(join(tmpdir(), 'chores-read-cap-'));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const roots = Array.from({ length: 12 }, (_, i) => join(base, `fixture-root-${i}`));
  const read: string[] = [];
  const pending: Promise<void>[] = [];
  const done = serveChoresChild({
    config: { version: 1, home: join(base, 'home'), beatMs: 60_000, sliceMs: 100,
      since: '2026-12-15T00:00:00Z', routes: roots.map(root => ({ root, team: root, session: root,
        watch: { teamFile: 'fixture-team.yaml', presence: false } })) },
    stdin, stdout, pass: async () => [],
    presence: { run: async () => ({ proofs: [], notes: [] }) },
    watchFactory: () => {
      for (const root of roots) {
        // Two independent route readers: its scan and its seat-notice status probe
        // (daemon/watch-run.ts). Both contend for the same process-wide child slots.
        const scan = execText(process.execPath, ['-e', 'await Bun.sleep(100); process.stdout.write("read")'],
          { timeoutMs: 10_000, ledger }).then(text => { expect(text).toBe('read'); read.push(root); });
        const notice = execText(process.execPath, ['-e', 'await Bun.sleep(100)'], { timeoutMs: 10_000, ledger });
        pending.push(Promise.all([scan, notice]).then(() => undefined));
      }
      void Promise.allSettled(pending).then(() => stdin.end());
      return { beat() {}, fault() {}, stop: async () => { await Promise.all(pending); } };
    },
  });
  expect(await done).toBe(0);
  expect(read.sort()).toEqual(roots.sort());
  console.log(JSON.stringify({ roots: roots.length, peakReadChildren: peak }));
  // The incident hosted twelve roots. The process permits at most that many read children,
  // including probes and recovery, rather than a separate allowance for every route or phase.
  expect(peak).toBeLessThanOrEqual(12);
  expect(running).toBe(0);
}, 20_000);

test('a queued timeout or stop starts no child, and an unfinished read holds its slot', async () => {
  const pool = childPool(1);
  let release!: () => void;
  const unfinished = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  const first = pool.run({ timeoutMs: 1000 }, async () => { order.push('first'); await unfinished; });
  const expired = pool.run({ timeoutMs: 10 }, async () => { order.push('expired'); }).catch(error => error);
  const controller = new AbortController();
  const stopped = pool.run({ timeoutMs: 1000, signal: controller.signal }, async () => { order.push('stopped'); }).catch(error => error);
  const last = pool.run({ timeoutMs: 1000 }, async () => { order.push('last'); });
  controller.abort();
  expect((await stopped).code).toBe('ABORT_ERR');
  expect((await expired).code).toBe('ETIMEDOUT');
  expect(order).toEqual(['first']);
  release();
  await Promise.all([first, last]);
  expect(order).toEqual(['first', 'last']);
});

test('a slot released by another route restores the queued route context and charges queue time', async () => {
  const pool = childPool(1);
  const route = new AsyncLocalStorage<string>();
  const starts: (string | undefined)[] = [];
  let release!: () => void;
  const unfinished = new Promise<void>(resolve => { release = resolve; });
  const first = route.run('first-root', () => pool.run({ timeoutMs: 1000 }, async () => { starts.push(route.getStore()); await unfinished; }));
  const second = route.run('second-root', () => pool.run({ timeoutMs: 1000 }, async options => {
    starts.push(route.getStore());
    expect(options.timeoutMs).toBeLessThan(1000);
  }));
  await new Promise(resolve => setTimeout(resolve, 10));
  release();
  await Promise.all([first, second]);
  expect(starts).toEqual(['first-root', 'second-root']);
});

test('an aborted physical read releases its slot only after its child ledger is empty', async () => {
  const pool = childPool(1);
  const controller = new AbortController();
  let live = 0;
  const ledger: ChildLedger = { running: () => live, start: () => {
    live++;
    let done = false;
    return () => { if (!done) { done = true; live--; } };
  } };
  await withChildPool(pool, async () => {
    const first = execText(process.execPath, ['-e', 'await Bun.sleep(10000)'], { timeoutMs: 1000, signal: controller.signal, ledger })
      .then(() => null, error => error);
    const next = execText(process.execPath, ['-e', 'process.stdout.write("next")'], { timeoutMs: 1000, ledger });
    await new Promise(resolve => setTimeout(resolve, 10));
    controller.abort();
    expect((await first)?.code).toBe('ABORT_ERR');
    expect(await next).toBe('next');
    expect(live).toBe(0);
  });
});

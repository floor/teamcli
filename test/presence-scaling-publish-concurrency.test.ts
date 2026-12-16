import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { serveChoresChild } from '../src/daemon/chores/child.ts';
import type { ChoresChildConfig } from '../src/daemon/chores/protocol.ts';

describe('presence publish scaling: concurrency cap in chores child', () => {
  test('caps concurrent presence.publish runs to maxConcurrent while draining all queued roots', async () => {
    const routes = Array.from({ length: 6 }, (_, i) => ({
      root: `/tmp/pub-cap-r${String(i + 1)}`,
      team: `team-${String(i + 1)}`,
      session: `s${String(i + 1)}`,
      stateDir: `/tmp/pub-cap-r${String(i + 1)}/.agents`,
    }));

    const config: ChoresChildConfig = {
      version: 1,
      home: '/tmp/pub-cap-home',
      beatMs: 60_000,
      sliceMs: 50,
      since: '2026-12-16T00:00:00.000Z',
      routes,
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames: Record<string, unknown>[] = [];
    let buf = '';
    stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        try { frames.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>); } catch {}
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
    });

    let inFlight = 0;
    let maxInFlight = 0;
    const completedRoots: string[] = [];
    const activeResolvers: Array<() => void> = [];

    const childPromise = serveChoresChild({
      config,
      stdin,
      stdout,
      maxConcurrent: 2,
      pass: async () => [],
      presence: {
        async run() {
          return { proofs: [], notes: [] };
        },
        async publish(route) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise<void>((resolve) => {
            activeResolvers.push(resolve);
          });
          inFlight -= 1;
          completedRoots.push(route.root);
          return [];
        },
      },
    });

    // Wait for initial heartbeat.
    await new Promise((r) => setTimeout(r, 30));

    // Send 6 presence nudges in 3 quick waves of 2 (matching maxConcurrent=2 on presenceRuns).
    for (let wave = 0; wave < 3; wave++) {
      for (let j = 0; j < 2; j++) {
        const route = routes[wave * 2 + j]!;
        stdin.write(`${JSON.stringify({
          type: 'presence',
          id: `p-${String(wave * 2 + j)}`,
          root: route.root,
          at: '2026-12-16T00:01:00.000Z',
          readings: [],
        })}\n`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    // Give publications time to start up to the cap (or exceed it before the fix).
    await new Promise((r) => setTimeout(r, 40));
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBeGreaterThanOrEqual(1);

    // Release publications wave by wave until all 6 finish.
    const deadline = Date.now() + 3000;
    while (completedRoots.length < 6 && Date.now() < deadline) {
      while (activeResolvers.length > 0) {
        activeResolvers.shift()!();
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    stdin.end();
    const rc = await childPromise;
    expect(rc).toBe(0);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(completedRoots.sort()).toEqual(routes.map((r) => r.root).sort());
  });
});

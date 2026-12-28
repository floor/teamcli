import { describe, expect, spyOn, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { parse, stringify } from 'yaml';
import { Api, type Request } from '../src/api.ts';
import { events as eventsCmd, log as logCmd, send as sendCmd } from '../src/commands/see.ts';
import { Config } from '../src/config.ts';
import { UserError } from '../src/errors.ts';
import { tryLock, waitLock } from '../src/flock.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import type { ProcessFacts } from '../src/process.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { hash, Store } from '../src/store.ts';
import {
  POLL_FALLBACK_ENV, usePollFallback,
  type SendWaitState, type StreamFrame, type StreamLimits, type StreamRequest,
} from '../src/stream.ts';
import { machine, until, type Machine } from './sandbox.ts';

const MAIN = join(import.meta.dir, '../src/main.ts');
const PERSON_CHAIN = (): ProcessFacts[] => [{ pid: 10, ppid: 1, start: '1', names: ['zsh'], terminal: true }];

interface DaemonFixture {
  box: Machine;
  env: Record<string, string>;
  place: Paths;
  config: Config;
  store: Store;
  turns: Turns;
  seats: Seats;
  post: Post;
  api: Api;
  server: ReturnType<typeof Bun.serve>;
  cleanup(): void;
}

function makeDaemon(options: {
  teams?: string[];
  securityCallers?: 'off' | 'on';
  streamLimits?: StreamLimits;
  parents?: (pid: number) => ProcessFacts[] | null;
  remoteMachines?: Record<string, { ssh?: string; team?: string }>;
  remoteTeams?: Record<string, string>;
  extraEntity?: { name: string; team: string };
} = {}): DaemonFixture {
  const box = machine();
  const teamHome = join(box.home, 't');
  const talkyHome = join(box.home, 'h');
  const tmpRoot = realpathSync(tmpdir());
  expect(teamHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(talkyHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(teamHome).not.toBe(talkyHome);

  const env: Record<string, string> = {
    ...box.env,
    TEAM_HOME: teamHome,
    TALKYAI_HOME: talkyHome,
    TEAM_MACHINE: 'local',
  };
  const place = paths(env);
  mkdirSync(place.home, { recursive: true, mode: 0o700 });
  const config = new Config(place);
  const teams = options.teams ?? ['alpha', 'beta'];

  for (const team of teams) {
    const root = join(box.home, `repo-${team}`);
    mkdirSync(root, { recursive: true });
    config.createTeam({ team, entity: 'cedar', root, lab: 'claude', host: 'local' });
  }
  if (options.extraEntity !== undefined) {
    const root = join(box.home, `repo-${options.extraEntity.team}`);
    mkdirSync(root, { recursive: true });
    config.createTeam({
      team: options.extraEntity.team,
      entity: options.extraEntity.name,
      root,
      lab: 'claude',
      host: 'local',
    });
  }

  const entityFile = join(place.home, 'cedar', 'entity.yaml');
  const parsed = parse(readFileSync(entityFile, 'utf8')) as Record<string, unknown>;
  const machinesMap = (parsed.machines ?? {}) as Record<string, unknown>;
  const teamsMap = (parsed.teams ?? {}) as Record<string, unknown>;
  for (const [name, cfg] of Object.entries(options.remoteMachines ?? {})) machinesMap[name] = cfg;
  for (const [name, host] of Object.entries(options.remoteTeams ?? {})) teamsMap[name] = host;
  parsed.machines = machinesMap;
  parsed.teams = teamsMap;
  if (options.securityCallers !== undefined) {
    parsed.policies = { ...((parsed.policies as Record<string, unknown>) ?? {}), 'security.callers': options.securityCallers };
  }
  writeFileSync(entityFile, stringify(parsed));

  const store = new Store(place.db);
  const turns = new Turns(place.turns);
  const seats = new Seats({
    config, store, turns, paths: place,
    readKey: async () => { throw new Error('tests must not read credentials'); },
  });
  const post = new Post({ config, store, seats, hub: null });
  const api = new Api({
    config, store, seats, turns, post, paths: place, stop: () => {},
    ...(options.streamLimits ? { streamLimits: options.streamLimits } : {}),
    ...(options.parents ? { parents: options.parents } : {}),
  });

  const server = Bun.serve({
    unix: place.socket,
    idleTimeout: 0,
    fetch: async (request: globalThis.Request, srv: Bun.Server<undefined>) => {
      srv.timeout(request, 0);
      if (new URL(request.url).pathname === '/stream') {
        try {
          const body = await request.json() as StreamRequest;
          const bodyStream = await api.stream(body, request.signal);
          return new Response(bodyStream, {
            status: 200,
            headers: {
              'content-type': 'application/x-ndjson; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          });
        } catch (error) {
          const hint = error instanceof UserError ? error.hint : undefined;
          return Response.json(
            { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
            { status: 400 },
          );
        }
      }
      return Response.json(await api.answer(await request.json() as Request));
    },
  } as unknown as Bun.Serve.Options<undefined>);

  const cleanup = (): void => {
    server.stop(true);
    post.close();
    seats.close();
    store.close();
    rmSync(box.home, { recursive: true, force: true });
  };

  return { box, env, place, config, store, turns, seats, post, api, server, cleanup };
}

function spawnCli(args: string[], cwd: string, env: Record<string, string>) {
  const lines: string[] = [];
  const errLines: string[] = [];
  let partial = '';
  let errPartial = '';
  let stderr = '';
  const child = spawn(process.execPath, [MAIN, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    partial += chunk;
    const parts = partial.split('\n');
    partial = parts.pop()!;
    for (const line of parts) lines.push(line);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    errPartial += chunk;
    const parts = errPartial.split('\n');
    errPartial = parts.pop()!;
    for (const line of parts) errLines.push(line);
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const done = await Promise.race([exited.then(() => true), Bun.sleep(2_000).then(() => false)]);
      if (!done && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    await exited;
  };

  return { child, lines, errLines, stderr: () => stderr, exited, stop };
}

async function runCliOnce(args: string[], cwd: string, env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function readStreamFrames(stream: ReadableStream<Uint8Array>, maxFrames?: number): Promise<StreamFrame[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  const frames: StreamFrame[] = [];
  let pending = '';
  try {
    while (maxFrames === undefined || frames.length < maxFrames) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value!, { stream: true });
      const parts = pending.split('\n');
      pending = parts.pop()!;
      for (const raw of parts) {
        if (raw === '') continue;
        const parsed = JSON.parse(raw) as StreamFrame;
        if (parsed.ok && 'keepalive' in parsed) continue;
        frames.push(parsed);
      }
    }
    const tail = pending + decoder.decode();
    if (tail.trim() !== '') {
      const parsed = JSON.parse(tail) as StreamFrame;
      if (!(parsed.ok && 'keepalive' in parsed)) frames.push(parsed);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return frames;
}

describe('Store committed-only subscriptions and leak-free unsubscribe', () => {
  test('Store.listen emits only committed events and discards rolled-back transactions', () => {
    const fx = makeDaemon({ teams: ['alpha'], parents: PERSON_CHAIN });
    try {
      const baseEvents = fx.store.listenerCounts.events;
      const seen: number[] = [];
      const unsub = fx.store.listen((ev) => seen.push(ev.id));
      expect(fx.store.listenerCounts.events).toBe(baseEvents + 1);

      expect(() => fx.store.atomic(() => {
        fx.store.event('command', 'alpha', null, { rolledBack: true });
        throw new Error('abort tx');
      })).toThrow('abort tx');
      expect(seen).toEqual([]);

      // Caught nested rollback also discards inner events while keeping outer committed events.
      fx.store.atomic(() => {
        fx.store.event('command', 'alpha', null, { step: 1 });
        try {
          fx.store.atomic(() => {
            fx.store.event('command', 'alpha', null, { step: 'inner-rolled-back' });
            throw new Error('inner fail');
          });
        } catch { /* caught */ }
        fx.store.event('command', 'alpha', null, { step: 2 });
        // Listener has not fired yet until outer transaction commits.
        expect(seen).toEqual([]);
      });
      expect(seen).toHaveLength(2);
      const rows = fx.store.events({ after: 0 });
      expect(rows.map((r) => r.data)).toEqual([{ step: 1 }, { step: 2 }]);

      unsub();
      expect(fx.store.listenerCounts.events).toBe(baseEvents);
    } finally {
      fx.cleanup();
    }
  });
});

describe('local events -f replayable subscriptions (plain, JSON, @team, unqualified, >1000 replay, auth, inactivity)', () => {
  test('unqualified events -f streams initial 50 snapshot + live global & multi-team events in plain text and JSON, with zero idle reads', async () => {
    const fx = makeDaemon({ teams: ['alpha', 'beta'], parents: PERSON_CHAIN });
    try {
      fx.store.atomic(() => {
        for (let i = 1; i <= 60; i += 1) {
          fx.store.event('command', i % 2 === 0 ? 'alpha' : 'beta', null, { n: i });
        }
        fx.store.event('usage', null, null, { account: 'a', used: 0.25 });
      });

      // Plain text unqualified `events -f` uses /stream, starts with newest 50, then pushes live events.
      const baseEvents = fx.store.listenerCounts.events;
      const eventsSpy = spyOn(fx.store, 'events');
      const plainProc = spawnCli(['events', '-f'], fx.box.root, fx.env);
      try {
        await until('initial 50 plain lines', () => plainProc.lines.length >= 50);
        expect(plainProc.lines).toHaveLength(50);
        expect(plainProc.lines[0]).toContain('n=12');
        expect(plainProc.lines.at(-1)).toContain('usage');
        expect(plainProc.child.exitCode).toBeNull();

        // Inactivity check: zero DB reads during idle period.
        await Bun.sleep(100);
        const readsAfterCaughtUp = eventsSpy.mock.calls.length;
        await Bun.sleep(350);
        expect(eventsSpy.mock.calls.length).toBe(readsAfterCaughtUp);

        // Live global + team events push straight from Store.listen with zero extra SQLite reads.
        fx.store.event('usage', null, null, { account: 'b', used: 0.5 });
        fx.store.event('alarm.opened', 'alpha', 'lead', { state: 'silent' });
        await until('live plain lines', () => plainProc.lines.length >= 52);
        expect(plainProc.lines[50]).toContain('account=b');
        expect(plainProc.lines[51]).toContain('lead@alpha');
        expect(eventsSpy.mock.calls.length).toBe(readsAfterCaughtUp);
        expect(plainProc.stderr()).toBe('');
      } finally {
        await plainProc.stop();
      }
      eventsSpy.mockRestore();

      // Listener is released cleanly on CLI abort/exit.
      await until('events listener released after SIGTERM', () => fx.store.listenerCounts.events === baseEvents);

      // Plain text exact-team `events @alpha -f` excludes beta and global events.
      const teamPlain = spawnCli(['events', '@alpha', '-f', '--type', 'command'], fx.box.root, fx.env);
      try {
        await until('initial alpha plain events', () => teamPlain.lines.length >= 30);
        expect(teamPlain.lines.every((line) => line.includes('alpha') && !line.includes('beta'))).toBe(true);
        fx.store.event('command', 'beta', null, { noise: true });
        fx.store.event('usage', null, null, { globalNoise: true });
        fx.store.event('command', 'alpha', null, { liveAlpha: true });
        await until('live alpha plain event', () => teamPlain.lines.some((line) => line.includes('liveAlpha=true')));
        expect(teamPlain.lines.every((line) => !line.includes('noise') && !line.includes('globalNoise'))).toBe(true);
      } finally {
        await teamPlain.stop();
      }
      await until('alpha events listener released', () => fx.store.listenerCounts.events === baseEvents);
    } finally {
      fx.cleanup();
    }
  }, 25_000);

  test('unqualified events -f replays >1000 events from --after under backpressure without skipping, duplicating, or overflowing, and releases on abort', async () => {
    const fx = makeDaemon({
      teams: ['alpha', 'beta'],
      parents: PERSON_CHAIN,
      streamLimits: { pageSize: 40, maxQueue: 8 },
    });
    try {
      const expected: number[] = [];
      fx.store.atomic(() => {
        for (let i = 1; i <= 1200; i += 1) {
          fx.store.event('command', i % 3 === 0 ? null : i % 2 === 0 ? 'alpha' : 'beta', null, { seq: i });
          expected.push(i);
        }
      });

      const baseEvents = fx.store.listenerCounts.events;
      const controller = new AbortController();
      const stream = await fx.api.stream({
        command: 'events follow',
        args: { after: '0', type: 'command', localOnly: true },
        cwd: fx.box.root,
        pid: 10,
      }, controller.signal);
      expect(fx.store.listenerCounts.events).toBe(baseEvents + 1);

      const reader = stream.getReader();
      const decoder = new TextDecoder('utf-8');
      const seenSeq: number[] = [];
      const seenIds: number[] = [];
      let pending = '';
      let addedLive = false;

      try {
        while (seenSeq.length < 1225) {
          const { done, value } = await reader.read();
          expect(done).toBe(false);
          pending += decoder.decode(value!, { stream: true });
          const parts = pending.split('\n');
          pending = parts.pop()!;
          for (const raw of parts) {
            if (raw === '') continue;
            const frame = JSON.parse(raw) as StreamFrame;
            expect(frame.ok).toBe(true);
            if (!frame.ok || 'keepalive' in frame) continue;
            const ev = frame.item as { id: number; data: { seq: number } };
            seenIds.push(ev.id);
            seenSeq.push(ev.data.seq);
          }
          if (!addedLive && seenSeq.length >= 250) {
            addedLive = true;
            await Bun.sleep(10);
            for (let j = 1201; j <= 1225; j += 1) {
              fx.store.event('command', j % 2 === 0 ? 'alpha' : null, null, { seq: j });
              expected.push(j);
            }
          }
        }
      } finally {
        controller.abort();
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }

      expect(seenSeq).toEqual(expected);
      for (let i = 1; i < seenIds.length; i += 1) expect(seenIds[i]!).toBeGreaterThan(seenIds[i - 1]!);
      expect(fx.store.listenerCounts.events).toBe(baseEvents);
    } finally {
      fx.cleanup();
    }
  }, 25_000);

  test('enforces client team scoping and remote plain-text refusal on events -f', async () => {
    for (const mode of ['off', 'on'] as const) {
      const fx = makeDaemon({
        teams: ['alpha', 'beta'],
        securityCallers: mode,
        parents: PERSON_CHAIN,
        remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
        remoteTeams: { away: 'far' },
        extraEntity: { name: 'other', team: 'ext' },
      });
      try {
        fx.store.addClient({
          name: 'alpha-only', entity: 'cedar', token: hash('tok-alpha'), secret: 's', url: null,
          allow: ['events'], teams: ['alpha'],
        });
        fx.store.addClient({
          name: 'status-only', entity: 'cedar', token: hash('tok-status'), secret: 's', url: null,
          allow: ['status'], teams: ['alpha'],
        });
        fx.store.atomic(() => {
          fx.store.event('command', null, null, { who: 'global' });
          fx.store.event('command', 'beta', null, { who: 'beta' });
          fx.store.event('command', 'alpha', null, { who: 'alpha-1' });
        });

        // Unqualified events follow for client scopes strictly to caller.teams (no beta, no global).
        const baseEvents = fx.store.listenerCounts.events;
        const controller = new AbortController();
        const stream = await fx.api.stream({
          command: 'events follow',
          args: { localOnly: true },
          cwd: fx.box.root,
          pid: 0,
          client: 'tok-alpha',
        }, controller.signal);

        // Emit live noise + allowed event.
        const readerPromise = readStreamFrames(stream, 2);
        fx.store.event('command', null, null, { who: 'global-live' });
        fx.store.event('command', 'beta', null, { who: 'beta-live' });
        fx.store.event('command', 'alpha', null, { who: 'alpha-2' });
        const frames = await readerPromise;
        controller.abort();

        expect(frames.map((f) => f.ok && !('keepalive' in f) ? (f.item as { team: string; data: { who: string } }) : null)).toEqual([
          expect.objectContaining({ team: 'alpha', data: { who: 'alpha-1' } }),
          expect.objectContaining({ team: 'alpha', data: { who: 'alpha-2' } }),
        ]);
        expect(fx.store.listenerCounts.events).toBe(baseEvents);

        // Client without `events` right is refused.
        await expect(fx.api.stream({
          command: 'events follow', args: { localOnly: true }, cwd: fx.box.root, pid: 0, client: 'tok-status',
        }, new AbortController().signal)).rejects.toThrow('refused:');

        // Plain-text remote `events @away -f` preserves original refusal + hint.
        const remotePlain = await runCliOnce(['events', '@away', '-f'], fx.box.root, fx.env);
        expect(remotePlain.code).toBe(1);
        expect(remotePlain.stderr).toContain('away runs on far, not on this machine');
        expect(remotePlain.stderr).toContain('follow it with: team events @away -f --json');
      } finally {
        fx.cleanup();
      }
    }
  }, 25_000);
});

describe('local log -f subscriptions (plain & JSON, seat@team, @team, seat, unqualified, races, overflow, abort)', () => {
  test('supports plain text, whole-team @team, unqualified seat and cwd default, mid-turn attach deduplication, and zero leaks on abort', async () => {
    const fx = makeDaemon({
      teams: ['alpha', 'beta'],
      parents: PERSON_CHAIN,
      remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
      remoteTeams: { away: 'far' },
    });
    try {
      // Add a second seat to alpha so whole-team follow covers multiple seats.
      let alpha = fx.config.team('alpha');
      alpha = fx.config.addSeat(alpha, { name: 'builder', role: 'builder', lab: 'claude' });
      const alphaRoot = alpha.root;

      // Historical ended turn must be skipped on attach.
      const old = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'old', messages: [] });
      fx.store.endTurn(old.id, { outcome: 'done', text: 'old', tokens: 1, answered: true });

      // Start a turn on `lead` with 1 work line already on disk before attaching!
      const mid = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'mid', messages: [] });
      mkdirSync(join(fx.place.turns, 'alpha', 'lead'), { recursive: true });
      writeFileSync(fx.turns.file(mid, 'jsonl'), `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'pre-attach line' }] } })}\n`);

      let activeWorkListeners = 0;
      const origListenWork = fx.turns.listenWork.bind(fx.turns);
      const workSpy = spyOn(fx.turns, 'listenWork').mockImplementation((listener) => {
        activeWorkListeners += 1;
        const unsub = origListenWork(listener);
        return () => {
          activeWorkListeners -= 1;
          unsub();
        };
      });

      // 1. Unqualified `team log -f` from alpha's cwd (plain text!) covers all seats of alpha.
      const turnsSpy = spyOn(fx.store, 'turns');
      const proc = spawnCli(['log', '-f'], alphaRoot, fx.env);
      try {
        await until('pre-attach start + work line', () => proc.lines.length >= 2);
        expect(proc.lines.slice(0, 2)).toEqual([
          `--- turn ${mid.id} · lead@alpha · claude`,
          'pre-attach line',
        ]);

        // Idle check: zero polling calls to store.turns while quiet.
        const turnReads = turnsSpy.mock.calls.length;
        await Bun.sleep(300);
        expect(turnsSpy.mock.calls.length).toBe(turnReads);

        // Noise on beta must be ignored.
        const betaTurn = fx.store.beginTurn({ team: 'beta', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'b1', messages: [] });
        fx.store.endTurn(betaTurn.id, { outcome: 'done', text: 'beta', tokens: 1, answered: true });

        // Live turn on builder@alpha + ending mid turn on lead@alpha!
        const bTurn = fx.store.beginTurn({ team: 'alpha', seat: 'builder', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'b2', messages: [] });
        mkdirSync(join(fx.place.turns, 'alpha', 'builder'), { recursive: true });
        writeFileSync(fx.turns.file(bTurn, 'jsonl'), `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'builder step' }] } })}\n`);
        fx.store.endTurn(bTurn.id, { outcome: 'done', text: 'builder done', tokens: 2, answered: true });
        fx.store.endTurn(mid.id, { outcome: 'done', text: 'mid done', tokens: 3, answered: true });

        await until('all alpha plain lines arrived', () => proc.lines.length >= 6);
        expect(proc.lines).toEqual([
          `--- turn ${mid.id} · lead@alpha · claude`,
          'pre-attach line',
          `--- turn ${bTurn.id} · builder@alpha · claude`,
          'builder step',
          `--- turn ${bTurn.id} · done`,
          `--- turn ${mid.id} · done`,
        ]);
        expect(proc.stderr()).toBe('');
      } finally {
        await proc.stop();
      }
      turnsSpy.mockRestore();

      await until('log subscriptions released on abort', () => fx.store.listenerCounts.turns === 0 && activeWorkListeners === 0);

      // 2. Unqualified seat name `team log builder -f --json` from alpha's cwd filters to builder only.
      const seatProc = spawnCli(['log', 'builder', '-f', '--json'], alphaRoot, fx.env);
      try {
        // A completed turn is history and will be skipped if the CLI has not attached yet.
        await until('builder log subscribed', () => fx.store.listenerCounts.turns > 0 && activeWorkListeners > 0);
        const leadNoise = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'ln', messages: [] });
        fx.store.endTurn(leadNoise.id, { outcome: 'done', text: 'lead', tokens: 1, answered: true });
        const b2 = fx.store.beginTurn({ team: 'alpha', seat: 'builder', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'b3', messages: [] });
        fx.store.endTurn(b2.id, { outcome: 'cut', text: '', tokens: 0, answered: false });

        await until('builder start+end NDJSON rows', () => seatProc.lines.length >= 2);
        expect(seatProc.lines.map((l) => JSON.parse(l))).toEqual([
          { type: 'start', turn: b2.id, team: 'alpha', seat: 'builder', lab: 'claude' },
          { type: 'end', turn: b2.id, team: 'alpha', seat: 'builder', outcome: 'cut' },
        ]);
      } finally {
        await seatProc.stop();
      }
      await until('seat log subscriptions released', () => fx.store.listenerCounts.turns === 0 && activeWorkListeners === 0);

      // 3. Remote plain-text `log lead@away -f` and remote whole-team `log @away -f --json` preserve exact refusal.
      for (const args of [['log', 'lead@away', '-f'], ['log', '@away', '-f', '--json']]) {
        const res = await runCliOnce(args, alphaRoot, fx.env);
        expect(res.code).toBe(1);
        expect(res.stderr).toContain('follow the log on far, or omit -f for a snapshot');
      }

      // 4. Queue overflow fails visibly with error frame and immediately releases subscriptions.
      const tight = makeDaemon({ teams: ['alpha'], parents: PERSON_CHAIN, streamLimits: { maxQueue: 3 } });
      try {
        const ctrl = new AbortController();
        const stream = await tight.api.stream({
          command: 'log follow', args: { seat: '@alpha', localOnly: true }, cwd: tight.box.root, pid: 10,
        }, ctrl.signal);
        // Push many turns without reading so queue overflows maxQueue (3).
        for (let i = 0; i < 10; i += 1) {
          const t = tight.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: `ov-${i}`, messages: [] });
          tight.store.endTurn(t.id, { outcome: 'done', text: 'x', tokens: 1, answered: true });
        }
        // Subscriptions were released immediately on overflow before consumer even pulled.
        expect(tight.store.listenerCounts.turns).toBe(0);
        const frames = await readStreamFrames(stream);
        const last = frames.at(-1);
        expect(last).toMatchObject({ ok: false });
        if (last && !last.ok) expect(last.error).toContain('stream queue exceeded 3 pending frames');
      } finally {
        tight.cleanup();
      }

      workSpy.mockRestore();
    } finally {
      fx.cleanup();
    }
  }, 25_000);
});

describe('send --wait push transitions, races, auth, and zero duplicate mutation', () => {
  test('streams waiting -> working -> waiting(failed) -> working -> answered transitions, handles immediate-answered and seat-removed races, and enforces sender ownership', async () => {
    const fx = makeDaemon({ teams: ['alpha', 'beta'], securityCallers: 'on', parents: PERSON_CHAIN });
    try {
      fx.store.addSeat('alpha', 'lead');
      fx.store.setState('alpha', 'lead', 'stopped');

      // 1. Live transition lifecycle through /stream (`send wait`) with zero polling.
      const baseCounts = fx.store.listenerCounts;
      const msg = fx.store.enqueue({ team: 'alpha', seat: 'lead', sender: 'team@alpha', text: 'hello' });
      const msgSpy = spyOn(fx.store, 'message');
      const ctrl = new AbortController();
      const stream = await fx.api.stream({
        command: 'send wait', args: { id: msg.id }, cwd: join(fx.box.home, 'repo-alpha'), pid: 10,
      }, ctrl.signal);
      expect(fx.store.listenerCounts).toEqual({
        events: baseCounts.events + 1, turns: baseCounts.turns + 1, removals: baseCounts.removals + 1,
      });

      // Quiet wait triggers zero extra store.message reads.
      const readsAfterSnapshot = msgSpy.mock.calls.length;
      await Bun.sleep(200);
      expect(msgSpy.mock.calls.length).toBe(readsAfterSnapshot);

      const reading = readStreamFrames(stream);
      // Transition: stopped -> idle -> working -> failed(error) -> working -> answered!
      fx.store.setState('alpha', 'lead', 'idle');
      const t1 = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'sw-1', messages: [msg.id] });
      fx.store.endTurn(t1.id, { outcome: 'error', text: 'boom', tokens: 1, answered: false });
      fx.store.setState('alpha', 'lead', 'failed', 'turn broke');
      const t2 = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'sw-2', messages: [msg.id] });
      fx.store.endTurn(t2.id, { outcome: 'done', text: 'final answer', tokens: 5, answered: true });

      const frames = await reading;
      expect(frames.map((f) => (f.ok && !('keepalive' in f) ? f.item : f))).toEqual([
        { state: 'waiting', seat: 'stopped', reason: null },
        { state: 'waiting', seat: 'idle', reason: null },
        { state: 'working' },
        { state: 'waiting', seat: 'idle', reason: null },
        { state: 'waiting', seat: 'failed', reason: 'turn broke' },
        { state: 'working' },
        { state: 'answered', text: 'final answer' },
      ] satisfies SendWaitState[]);
      expect(fx.store.listenerCounts).toEqual(baseCounts);
      msgSpy.mockRestore();

      // 2. Race: message ALREADY answered before `send wait` attaches -> immediate answered + clean close.
      const alreadyStream = await fx.api.stream({
        command: 'send wait', args: { id: msg.id }, cwd: join(fx.box.home, 'repo-alpha'), pid: 10,
      }, new AbortController().signal);
      expect(await readStreamFrames(alreadyStream)).toEqual([{ ok: true, item: { state: 'answered', text: 'final answer' } }]);
      expect(fx.store.listenerCounts).toEqual(baseCounts);

      // 3. Race: seat removed while message is waiting -> emits `elsewhere` and closes cleanly.
      const msg2 = fx.store.enqueue({ team: 'alpha', seat: 'lead', sender: 'team@alpha', text: 'before remove' });
      const rmStream = await fx.api.stream({
        command: 'send wait', args: { id: msg2.id }, cwd: join(fx.box.home, 'repo-alpha'), pid: 10,
      }, new AbortController().signal);
      const rmReading = readStreamFrames(rmStream);
      fx.store.removeSeat('alpha', 'lead');
      expect(await rmReading).toEqual([
        { ok: true, item: { state: 'waiting', seat: 'failed', reason: 'turn broke' } },
        { ok: true, item: { state: 'elsewhere' } },
      ]);
      expect(fx.store.listenerCounts).toEqual(baseCounts);

      // 4. Remote handoff (unknown local message id) -> immediate `elsewhere`.
      const elsewhereStream = await fx.api.stream({
        command: 'send wait', args: { id: 'nonexistent-remote-id' }, cwd: join(fx.box.home, 'repo-alpha'), pid: 10,
      }, new AbortController().signal);
      expect(await readStreamFrames(elsewhereStream)).toEqual([{ ok: true, item: { state: 'elsewhere' } }]);

      // 5. Auth: another caller or disallowed client is refused on `send wait`.
      fx.store.addSeat('alpha', 'lead');
      const seatTurn = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'owner-check', messages: [] });
      const msg3 = fx.store.enqueue({ team: 'alpha', seat: 'lead', sender: 'team@alpha', text: 'private' });
      await expect(fx.api.stream({
        command: 'send wait', args: { id: msg3.id }, cwd: join(fx.box.home, 'repo-alpha'), pid: 0, mark: 'owner-check',
      }, new AbortController().signal)).rejects.toThrow('only its sender waits for its answer');
      await expect(fx.api.stream({
        command: 'send wait', args: { id: msg3.id, legacy: 'alice@other' }, cwd: join(fx.box.home, 'repo-alpha'), pid: 10,
      }, new AbortController().signal)).rejects.toThrow('only its sender waits for its answer');

      fx.store.addClient({
        name: 'beta-sender', entity: 'cedar', token: hash('beta-tok'), secret: 's', url: null,
        allow: ['send'], teams: ['beta'],
      });
      await expect(fx.api.stream({
        command: 'send wait', args: { id: msg3.id }, cwd: join(fx.box.home, 'repo-alpha'), pid: 0, client: 'beta-tok',
      }, new AbortController().signal)).rejects.toThrow('refused:');

      // 6. Abort during wait releases all listeners immediately.
      const abortCtrl = new AbortController();
      const waitStream = await fx.api.stream({
        command: 'send wait', args: { id: msg3.id }, cwd: join(fx.box.home, 'repo-alpha'), pid: 10,
      }, abortCtrl.signal);
      expect(fx.store.listenerCounts).toEqual({
        events: baseCounts.events + 1, turns: baseCounts.turns + 1, removals: baseCounts.removals + 1,
      });
      abortCtrl.abort();
      await readStreamFrames(waitStream);
      expect(fx.store.listenerCounts).toEqual(baseCounts);
      fx.store.endTurn(seatTurn.id, { outcome: 'done', text: 'ok', tokens: 1, answered: true });

      // 7. End-to-end real CLI `team send lead@alpha ... --wait --json` streams transitions over /stream and prints final answer.
      fx.store.setState('alpha', 'lead', 'stopped');
      const cliWait = spawnCli(['send', 'lead@alpha', 'cli wait test', '--wait', '--json'], join(fx.box.home, 'repo-alpha'), fx.env);
      try {
        await until('cli send --wait printed waiting notice', () => cliWait.stderr().includes('waiting: lead@alpha is stopped'));
        const queued = fx.store.waiting('alpha', 'lead').find((m) => m.text === 'cli wait test');
        expect(queued).toBeDefined();
        const cliTurn = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'cli-sw', messages: [queued!.id] });
        await until('cli send --wait printed working notice', () => cliWait.stderr().includes('lead@alpha is working on it'));
        fx.store.endTurn(cliTurn.id, { outcome: 'done', text: 'cli push answer', tokens: 4, answered: true });
        const exit = await cliWait.exited;
        expect(exit.code).toBe(0);
        expect(JSON.parse(cliWait.lines.join('\n'))).toMatchObject({ id: queued!.id, to: 'lead@alpha', answer: 'cli push answer' });
      } finally {
        await cliWait.stop();
      }
      await until('cli send --wait listeners released', () =>
        fx.store.listenerCounts.events === baseCounts.events
        && fx.store.listenerCounts.turns === baseCounts.turns
        && fx.store.listenerCounts.removals === baseCounts.removals);
    } finally {
      fx.cleanup();
    }
  }, 20_000);

  test('send --wait never retries the send mutation when stream drops or fails', async () => {
    let sendCalls = 0;
    let pollAnswerCalls = 0;
    const prev = process.env[POLL_FALLBACK_ENV];
    delete process.env[POLL_FALLBACK_ENV];
    try {
      // Stream ends early without terminal frame -> throws visibly, zero retry of `send` and zero fallback to polling.
      await expect(sendCmd.run({
        words: ['lead@alpha', 'do once'],
        options: { wait: true },
        call: async (cmd) => {
          if (cmd === 'send') {
            sendCalls += 1;
            return { id: '00000000-0000-7000-8000-000000000001', to: 'lead@alpha', word: 'queued' };
          }
          pollAnswerCalls += 1;
          return { state: 'working' };
        },
        stream: async (_cmd, _args, onItem) => {
          onItem({ state: 'working' } satisfies SendWaitState);
          // EOF without terminal answered/elsewhere!
        },
        print: () => {},
      })).rejects.toThrow('stopped waiting');
      expect(sendCalls).toBe(1);
      expect(pollAnswerCalls).toBe(0);

      // Stream throws error -> throws visibly, zero retry of `send` and zero automatic polling fallback.
      sendCalls = 0;
      await expect(sendCmd.run({
        words: ['lead@alpha', 'do once'],
        options: { wait: true },
        call: async (cmd) => {
          if (cmd === 'send') {
            sendCalls += 1;
            return { id: '00000000-0000-7000-8000-000000000002', to: 'lead@alpha', word: 'queued' };
          }
          pollAnswerCalls += 1;
          return { state: 'working' };
        },
        stream: async () => { throw new UserError('stream broken'); },
        print: () => {},
      })).rejects.toThrow('stream broken');
      expect(sendCalls).toBe(1);
      expect(pollAnswerCalls).toBe(0);
    } finally {
      if (prev === undefined) delete process.env[POLL_FALLBACK_ENV];
      else process.env[POLL_FALLBACK_ENV] = prev;
    }
  });
});

describe('lock --wait interruptible blocking kernel lock', () => {
  test('waitLock acquires immediately on release and AbortSignal cancels without overwriting lock file PID', async () => {
    const box = machine();
    try {
      const file = join(box.home, 'k.lock');
      const fd1 = tryLock(file);
      expect(fd1).not.toBeNull();
      const holderPid = readFileSync(file, 'utf8').trim();
      expect(holderPid).toBe(String(process.pid));

      // Cancel while blocked: resolves null immediately; when holder later releases, file is not clobbered.
      const ctrl = new AbortController();
      const cancelledWait = waitLock(file, ctrl.signal);
      await Bun.sleep(40);
      ctrl.abort();
      expect(await cancelledWait).toBeNull();

      // Active waiter wakes immediately (<150ms) when fd1 closes!
      const waiter = waitLock(file);
      await Bun.sleep(40);
      const t0 = Date.now();
      closeSync(fd1!);
      const fd2 = await waiter;
      const elapsed = Date.now() - t0;
      expect(fd2).not.toBeNull();
      expect(elapsed).toBeLessThan(200);
      expect(tryLock(file)).toBeNull();
      closeSync(fd2!);
      const fd3 = tryLock(file);
      expect(fd3).not.toBeNull();
      closeSync(fd3!);
    } finally {
      rmSync(box.home, { recursive: true, force: true });
    }
  }, 15_000);

  test('CLI team lock --wait interrupts immediately on SIGTERM without running command or corrupting holder PID', async () => {
    const box = machine();
    const env = { ...box.env, TEAM_HOME: join(box.home, 't'), TALKYAI_HOME: join(box.home, 'h') };
    const ranFile = join(box.home, 'ran.txt');
    try {
      const holder = spawnCli(['lock', 'build', '--', process.execPath, '-e', 'await Bun.sleep(15000)'], box.root, env);
      try {
        const lockFile = join(env.TEAM_HOME, 'locks', 'build');
        const holderPid = await until('holder pid written', () => {
          try {
            const text = readFileSync(lockFile, 'utf8').trim();
            return Number(text) > 0 ? Number(text) : null;
          } catch { return null; }
        });
        expect(holderPid).toBe(holder.child.pid!);

        const waiter = spawnCli(
          ['lock', 'build', '--wait', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(ranFile)}, 'ran')`],
          box.root,
          env,
        );
        await until('waiter printed waiting notice', () => waiter.stderr().includes(`waiting for the lock build, held by process ${holderPid}`));

        const t0 = Date.now();
        waiter.child.kill('SIGTERM');
        const result = await waiter.exited;
        expect(Date.now() - t0).toBeLessThan(1_000);
        expect(result.code).toBe(128 + 15);
        expect(readFileSync(lockFile, 'utf8').trim()).toBe(String(holderPid));
        expect(spawnSync('test', ['-e', ranFile]).status).not.toBe(0);
      } finally {
        await holder.stop();
      }
    } finally {
      rmSync(box.home, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('explicit opt-in polling fallback (TEAM_POLL_FALLBACK=1)', () => {
  test('usePollFallback activates strictly on TEAM_POLL_FALLBACK=1 and routes local events/log/send/lock to polling loops', async () => {
    expect(usePollFallback({})).toBe(false);
    expect(usePollFallback({ [POLL_FALLBACK_ENV]: '0' })).toBe(false);
    expect(usePollFallback({ [POLL_FALLBACK_ENV]: 'false' })).toBe(false);
    expect(usePollFallback({ [POLL_FALLBACK_ENV]: '1' })).toBe(true);

    const prev = process.env[POLL_FALLBACK_ENV];
    process.env[POLL_FALLBACK_ENV] = '1';
    try {
      // 1. events -f with TEAM_POLL_FALLBACK=1 uses `call('events')` and never calls `stream`.
      let evStreamCalls = 0;
      let evPollCalls = 0;
      const stopErr = new Error('stop');
      await expect(eventsCmd.run({
        words: ['@alpha'],
        options: { follow: true },
        json: true,
        call: async (cmd) => {
          expect(cmd).toBe('events');
          evPollCalls += 1;
          if (evPollCalls === 1) return [{ id: 1, at: '2026-12-28T20:00:00.000Z', type: 'command', team: 'alpha', seat: null, data: {} }];
          throw stopErr;
        },
        stream: async () => { evStreamCalls += 1; },
        print: () => {},
      })).rejects.toThrow('stop');
      expect(evStreamCalls).toBe(0);
      expect(evPollCalls).toBe(2);

      // 2. log -f with TEAM_POLL_FALLBACK=1 uses `call('log')` and never calls `stream`.
      let logStreamCalls = 0;
      let logPollCalls = 0;
      await expect(logCmd.run({
        words: ['lead@alpha'],
        options: { follow: true },
        json: true,
        call: async (cmd) => {
          expect(cmd).toBe('log');
          logPollCalls += 1;
          if (logPollCalls === 1) return [];
          throw stopErr;
        },
        stream: async () => { logStreamCalls += 1; },
        print: () => {},
      })).rejects.toThrow('stop');
      expect(logStreamCalls).toBe(0);
      expect(logPollCalls).toBe(2);

      // 3. send --wait with TEAM_POLL_FALLBACK=1 calls `send` ONCE then polls `send answer`, never calls `stream`.
      let sendStreamCalls = 0;
      let sendMutCalls = 0;
      let answerPollCalls = 0;
      const printed: unknown[] = [];
      await sendCmd.run({
        words: ['lead@alpha', 'hi'],
        options: { wait: true },
        call: async (cmd) => {
          if (cmd === 'send') {
            sendMutCalls += 1;
            return { id: '00000000-0000-7000-8000-000000000003', to: 'lead@alpha', word: 'queued' };
          }
          expect(cmd).toBe('send answer');
          answerPollCalls += 1;
          return answerPollCalls === 1 ? { state: 'working' } : { state: 'answered', text: 'polled ok' };
        },
        stream: async () => { sendStreamCalls += 1; },
        print: (res) => printed.push(res),
      });
      expect(sendStreamCalls).toBe(0);
      expect(sendMutCalls).toBe(1);
      expect(answerPollCalls).toBe(2);
      expect(printed).toEqual([{ id: '00000000-0000-7000-8000-000000000003', to: 'lead@alpha', word: 'queued', answer: 'polled ok' }]);
    } finally {
      if (prev === undefined) delete process.env[POLL_FALLBACK_ENV];
      else process.env[POLL_FALLBACK_ENV] = prev;
    }

    // 4. End-to-end CLI with TEAM_POLL_FALLBACK=1 works for events -f and lock --wait under isolated homes.
    const fx = makeDaemon({ teams: ['alpha'], parents: PERSON_CHAIN });
    try {
      const fbEnv = { ...fx.env, [POLL_FALLBACK_ENV]: '1' };
      fx.store.event('command', 'alpha', null, { fb: 1 });
      const evProc = spawnCli(['events', '-f', '--json'], fx.box.root, fbEnv);
      try {
        await until('fallback polled initial event', () => evProc.lines.length >= 1);
        fx.store.event('command', 'alpha', null, { fb: 2 });
        await until('fallback polled live event', () => evProc.lines.length >= 2);
        expect(evProc.lines.map((l) => (JSON.parse(l) as { data: { fb: number } }).data.fb)).toEqual([1, 2]);
      } finally {
        await evProc.stop();
      }

      const orderFile = join(fx.box.home, 'fb-lock.log');
      const one = spawnCli(['lock', 'fb', '--wait', '--', process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(orderFile)}, '1\\n'); await Bun.sleep(300);`], fx.box.root, fbEnv);
      await until('fallback lock held', () => {
        try { return Number(readFileSync(join(fx.place.home, 'locks', 'fb'), 'utf8').trim()) > 0; } catch { return false; }
      });
      const two = spawnCli(['lock', 'fb', '--wait', '--', process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(orderFile)}, '2\\n')`], fx.box.root, fbEnv);
      expect(await Promise.all([one.exited.then((r) => r.code), two.exited.then((r) => r.code)])).toEqual([0, 0]);
      expect(readFileSync(orderFile, 'utf8')).toBe('1\n2\n');
    } finally {
      fx.cleanup();
    }
  }, 25_000);
});

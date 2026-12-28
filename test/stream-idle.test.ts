import { describe, expect, spyOn, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { parse, stringify } from 'yaml';
import { Api, type Request } from '../src/api.ts';
import { Config } from '../src/config.ts';
import { UserError } from '../src/errors.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import type { ProcessFacts } from '../src/process.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import {
  createChildStreamSource, STREAM_KEEPALIVE_MS, STREAM_STALL_MS, WIRE_KEEPALIVE_LINE,
  type StreamFrame, type StreamLimits, type StreamRequest, type StreamTransport,
} from '../src/stream.ts';
import { machine, teamRunner, until } from './sandbox.ts';

const MAIN = join(import.meta.dir, '../src/main.ts');
const PERSON_CHAIN = (): ProcessFacts[] => [{ pid: 10, ppid: 1, start: '1', names: ['zsh'], terminal: true }];
const SSHD_CHAIN = (): ProcessFacts[] => [
  { pid: 10, ppid: 2, start: '1', names: ['team'], terminal: false },
  { pid: 2, ppid: 1, start: '1', names: ['sshd: user@notty'], terminal: false },
];

function makeTestDaemon(options: {
  teams?: string[];
  streamLimits?: StreamLimits;
  streamTransport?: StreamTransport;
  parents?: (pid: number) => ProcessFacts[] | null;
  remoteMachines?: Record<string, { ssh?: string; team?: string }>;
  remoteTeams?: Record<string, string>;
} = {}) {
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
  const place: Paths = paths(env);
  mkdirSync(place.home, { recursive: true, mode: 0o700 });
  const config = new Config(place);
  for (const team of options.teams ?? ['alpha']) {
    const root = join(box.home, `repo-${team}`);
    mkdirSync(root, { recursive: true });
    config.createTeam({ team, entity: 'cedar', root, lab: 'claude', host: 'local' });
  }

  if (options.remoteMachines || options.remoteTeams) {
    const entityFile = join(place.home, 'cedar', 'entity.yaml');
    const parsed = parse(readFileSync(entityFile, 'utf8')) as Record<string, unknown>;
    parsed.machines = { ...((parsed.machines as Record<string, unknown>) ?? {}), ...(options.remoteMachines ?? {}) };
    parsed.teams = { ...((parsed.teams as Record<string, unknown>) ?? {}), ...(options.remoteTeams ?? {}) };
    writeFileSync(entityFile, stringify(parsed));
  }

  const store = new Store(place.db);
  const turns = new Turns(place.turns);
  const seats = new Seats({
    config, store, turns, paths: place,
    readKey: async () => { throw new Error('tests must not read credentials'); },
  });
  const post = new Post({ config, store, seats, hub: null });
  const api = new Api({
    config, store, seats, turns, post, paths: place, stop: () => {},
    ...(options.streamTransport ? { streamTransport: options.streamTransport } : {}),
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
  let partial = '';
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
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });

  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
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

  return { child, lines, stderr: () => stderr, exited, stop };
}

async function readRawFrames(stream: ReadableStream<Uint8Array>, count: number): Promise<StreamFrame[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  const out: StreamFrame[] = [];
  let pending = '';
  try {
    while (out.length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value!, { stream: true });
      const parts = pending.split('\n');
      pending = parts.pop()!;
      for (const raw of parts) {
        if (raw === '') continue;
        out.push(JSON.parse(raw) as StreamFrame);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return out;
}

describe('stream idle heartbeat and Bun Unix socket liveness', () => {
  test('defaults to 4s daemon->CLI heartbeat and preserves 45s SSH stall deadline', () => {
    expect(STREAM_KEEPALIVE_MS).toBe(4_000);
    expect(STREAM_STALL_MS).toBe(45_000);
  });

  test('emits immediate + periodic private keepalives on ALL /stream endpoints with zero extra DB reads, filtered on normal CLI and forwarded only on --from', async () => {
    const transport: StreamTransport = () => {
      const child = Bun.spawn(['/bin/sh', '-c', 'sleep 30'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      return createChildStreamSource(child, 150);
    };
    const fx = makeTestDaemon({
      teams: ['alpha'],
      parents: PERSON_CHAIN,
      remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
      remoteTeams: { away: 'far' },
      streamTransport: transport,
      streamLimits: { keepaliveMs: 50, stallTimeoutMs: 5_000 },
    });

    try {
      const baseCounts = fx.store.listenerCounts;
      fx.store.addSeat('alpha', 'lead');
      fx.store.setState('alpha', 'lead', 'stopped');
      const msg = fx.store.enqueue({ team: 'alpha', seat: 'lead', sender: 'team@alpha', text: 'idle wait' });

      const eventsSpy = spyOn(fx.store, 'events');
      const turnsSpy = spyOn(fx.store, 'turns');
      const msgSpy = spyOn(fx.store, 'message');

      // Verify immediate + periodic keepalives across local events (exact & unqualified), local log, send wait, and remote relay.
      const cases: StreamRequest[] = [
        { command: 'events follow', args: { team: 'alpha', localOnly: true }, cwd: fx.box.root, pid: 10 },
        { command: 'events follow', args: { localOnly: true }, cwd: fx.box.root, pid: 10 },
        { command: 'log follow', args: { seat: 'lead', team: 'alpha', localOnly: true }, cwd: fx.box.root, pid: 10 },
        { command: 'send wait', args: { id: msg.id }, cwd: join(fx.box.home, 'repo-alpha'), pid: 10 },
        { command: 'events follow', args: { team: 'away' }, cwd: fx.box.root, pid: 10 },
      ];

      for (const req of cases) {
        const ctrl = new AbortController();
        const stream = await fx.api.stream(req, ctrl.signal);
        const readsEventsBefore = eventsSpy.mock.calls.length;
        const readsTurnsBefore = turnsSpy.mock.calls.length;
        const readsMsgBefore = msgSpy.mock.calls.length;

        // First frame must be an immediate keepalive, followed by periodic keepalives (send wait also emits initial waiting state).
        const want = req.command === 'send wait' ? 4 : 3;
        const frames = await readRawFrames(stream, want);
        ctrl.abort();

        expect(frames[0]).toEqual({ ok: true, keepalive: true });
        const keepalives = frames.filter((f) => f.ok && 'keepalive' in f);
        expect(keepalives.length).toBeGreaterThanOrEqual(3);

        // Heartbeats perform zero extra DB reads.
        expect(eventsSpy.mock.calls.length).toBe(readsEventsBefore);
        expect(turnsSpy.mock.calls.length).toBe(readsTurnsBefore);
        expect(msgSpy.mock.calls.length).toBe(readsMsgBefore);
      }

      // Abort cleanup: all subscriptions released cleanly.
      expect(fx.store.listenerCounts).toEqual(baseCounts);
      eventsSpy.mockRestore();
      turnsSpy.mockRestore();
      msgSpy.mockRestore();

      // Normal CLI strips private daemon->CLI keepalives completely (zero stdout lines while idle).
      const normalCli = spawnCli(['events', '@alpha', '-f', '--json'], fx.box.root, fx.env);
      try {
        await Bun.sleep(220);
        expect(normalCli.child.exitCode).toBeNull();
        expect(normalCli.lines).toEqual([]);
        expect(normalCli.stderr()).toBe('');
      } finally {
        await normalCli.stop();
      }
      await until('normal CLI listener released', () => fx.store.listenerCounts.events === baseCounts.events);

      // Forwarded `--from` CLI emits private WIRE_KEEPALIVE_LINE immediately and periodically.
      const farFx = makeTestDaemon({
        teams: ['away'],
        parents: SSHD_CHAIN,
        streamLimits: { keepaliveMs: 50 },
      });
      try {
        const fwdCli = spawnCli(['--from', 'person', 'events', '@away', '-f', '--json'], farFx.box.root, farFx.env);
        try {
          await until('multiple wire keepalives from --from CLI', () => fwdCli.lines.length >= 3);
          expect(fwdCli.lines.every((line) => line === WIRE_KEEPALIVE_LINE)).toBe(true);
          expect(fwdCli.stderr()).toBe('');
        } finally {
          await fwdCli.stop();
        }
      } finally {
        farFx.cleanup();
      }
    } finally {
      fx.cleanup();
    }
  }, 20_000);

  test('local 4s/50ms daemon->CLI heartbeats do NOT mask an actual hung remote SSH process stall deadline', async () => {
    const pids: number[] = [];
    const transport: StreamTransport = () => {
      // Hung remote process: emits 1 valid event, then hangs silently with NO wire keepalives.
      const child = Bun.spawn(['/bin/sh', '-c', `printf '{"id":1,"at":"2026-12-28T20:00:00Z","type":"command","entity":"cedar","team":"away","seat":null,"data":{"ok":true}}\n'; sleep 30`], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      pids.push(child.pid);
      return createChildStreamSource(child, 200);
    };

    const fx = makeTestDaemon({
      teams: ['alpha'],
      parents: PERSON_CHAIN,
      remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
      remoteTeams: { away: 'far' },
      streamTransport: transport,
      // Local daemon->CLI heartbeat fires every 50ms (6x inside 300ms), yet upstream stall MUST still fire at 300ms!
      streamLimits: { keepaliveMs: 50, stallTimeoutMs: 300 },
    });

    try {
      const proc = spawnCli(['events', '@away', '-f', '--json'], fx.box.root, fx.env);
      const code = await proc.exited;
      expect(code).toBe(1);
      expect(proc.lines.map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ id: 1, team: 'away' })]);
      expect(proc.stderr()).toContain('remote stream on far stalled');
      await until('hung remote child reaped', () => {
        try { process.kill(pids[0]!, 0); return false; } catch { return true; }
      });
    } finally {
      fx.cleanup();
    }
  }, 15_000);

  test('real daemon Unix socket keeps idle streams live >25s (empty before first frame, after 50+ rows, log -f, and send --wait) with no ECONNRESET and resumes cleanly', async () => {
    const box = machine();
    const teamHome = join(box.home, 'team');
    const talkyHome = join(box.home, 'talky');
    const tmpRoot = realpathSync(tmpdir());
    expect(teamHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
    expect(talkyHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);

    const env: Record<string, string> = {
      ...box.env,
      TEAM_HOME: teamHome,
      TALKYAI_HOME: talkyHome,
      TEAM_MACHINE: 'local',
    };
    const runTeam = teamRunner(box);
    const team = (args: string[]) => runTeam(args, { env });
    const ask = async <T>(...args: string[]): Promise<T> => {
      const res = await team([...args, '--json']);
      if (res.code !== 0) throw new Error(`team ${args.join(' ')}: ${res.err}`);
      return JSON.parse(res.out) as T;
    };

    try {
      const git = (...args: string[]) => spawnSync('git', ['-C', box.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'first');

      await ask('init', 'alpha', '--entity', 'cedar');
      writeFileSync(join(teamHome, 'cedar/recipes.yaml'), 'claude: { cli: claude, model: claude-opus-5-5, account: a }\n');
      const proved = await ask<{ lab: string; ok: boolean; detail: string }[]>('doctor', '--recipes');
      expect(proved.map(({ lab, ok }) => ({ lab, ok }))).toEqual([{ lab: 'claude', ok: true }]);

      // Seed 55 command events cleanly before starting the live daemon so `events -f --json` hits
      // the full 50-row snapshot before going idle, while `events @alpha -f --json --type turn`
      // starts completely empty (before first business frame).
      await team(['daemon', 'stop']);
      const seedStore = new Store(join(teamHome, 'state.db'));
      seedStore.atomic(() => {
        for (let i = 1; i <= 55; i += 1) {
          seedStore.event('command', 'alpha', null, { command: 'seed', seq: i });
        }
      });
      seedStore.close();
      // Start the real daemon via `daemon status` before opening all 4 concurrent streams.
      await ask('daemon', 'status');

      // Open 4 concurrent real CLI streams over the REAL daemon (`src/daemon.ts`) Unix socket.
      // Start `send --wait` first and wait until it has committed its `message` + `command` events
      // and entered its idle waiting stream, so unqualified `events -f --json` deterministically
      // receives its exact 50-row initial snapshot with no concurrent mutation racing in.
      // 1. Idle `send lead@alpha "after idle" --wait --json` (seat is stopped, stays waiting >25s!)
      const idleSendWait = spawnCli(['send', 'lead@alpha', 'after idle', '--wait', '--json'], box.root, env);
      let emptyEvents: ReturnType<typeof spawnCli> | null = null;
      let post50Events: ReturnType<typeof spawnCli> | null = null;
      let idleLog: ReturnType<typeof spawnCli> | null = null;

      try {
        await until('send --wait printed stopped waiting notice', () => idleSendWait.stderr().includes('waiting: lead@alpha is stopped'));

        // 2. Empty before first business frame: `events @alpha -f --json --type turn`
        emptyEvents = spawnCli(['events', '@alpha', '-f', '--json', '--type', 'turn'], box.root, env);
        // 3. After 50 initial rows: unqualified `events -f --json`
        post50Events = spawnCli(['events', '-f', '--json'], box.root, env);
        // 4. Idle local `log lead@alpha -f --json`
        idleLog = spawnCli(['log', 'lead@alpha', '-f', '--json'], box.root, env);

        await until('post-50 snapshot received', () => post50Events!.lines.length === 50);
        expect(emptyEvents.lines).toEqual([]);
        expect(idleLog.lines).toEqual([]);

        // Hold ALL FOUR real Unix socket streams completely idle for >25 seconds (well past Bun's 10s/11.55s idle timeout)!
        const idleStart = Date.now();
        await Bun.sleep(26_000);
        const idleElapsed = Date.now() - idleStart;
        expect(idleElapsed).toBeGreaterThanOrEqual(25_000);

        // Every stream MUST still be alive with zero errors and zero keepalive pollution on stdout!
        for (const [label, proc] of [
          ['emptyEvents', emptyEvents],
          ['post50Events', post50Events],
          ['idleLog', idleLog],
          ['idleSendWait', idleSendWait],
        ] as const) {
          expect(proc.child.exitCode, `${label} exited early; stderr=${proc.stderr()}`).toBeNull();
        }
        expect(emptyEvents.lines).toEqual([]);
        expect(emptyEvents.stderr()).toBe('');
        expect(post50Events.lines).toHaveLength(50);
        expect(post50Events.stderr()).toBe('');
        expect(idleLog.lines).toEqual([]);
        expect(idleLog.stderr()).toBe('');

        // Now start `alpha` -> queued message runs and ALL FOUR idle streams resume delivering live frames cleanly!
        await ask('up', '@alpha');

        const sendExit = await idleSendWait.exited;
        expect(sendExit).toBe(0);
        expect(JSON.parse(idleSendWait.lines.join('\n'))).toMatchObject({ to: 'lead@alpha', answer: 'ok: after idle' });

        await until('emptyEvents resumed with turn.ended', () =>
          emptyEvents!.lines.some((line) => (JSON.parse(line) as { type: string }).type === 'turn.ended'));
        await until('post50Events resumed after 50 rows', () =>
          post50Events!.lines.length > 50 && post50Events!.lines.some((line) => (JSON.parse(line) as { type: string }).type === 'turn.ended'));
        await until('idleLog resumed with start/work/end', () =>
          idleLog!.lines.some((line) => (JSON.parse(line) as { type: string }).type === 'end'));

        const logRows = idleLog.lines.map((line) => JSON.parse(line) as { type: string; team: string; seat: string; outcome?: string });
        expect(logRows[0]).toMatchObject({ type: 'start', team: 'alpha', seat: 'lead' });
        expect(logRows.some((r) => r.type === 'work')).toBe(true);
        expect(logRows.at(-1)).toMatchObject({ type: 'end', team: 'alpha', seat: 'lead', outcome: 'done' });
        expect(emptyEvents.stderr()).toBe('');
        expect(post50Events.stderr()).toBe('');
        expect(idleLog.stderr()).toBe('');
      } finally {
        await Promise.all([
          emptyEvents?.stop(),
          post50Events?.stop(),
          idleLog?.stop(),
          idleSendWait.stop(),
        ]);
      }
    } finally {
      await team(['daemon', 'stop']);
      rmSync(box.home, { recursive: true, force: true });
    }
  }, 55_000);
});

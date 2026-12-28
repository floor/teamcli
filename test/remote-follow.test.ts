import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { Api, type Request } from '../src/api.ts';
import { Config } from '../src/config.ts';
import { UserError } from '../src/errors.ts';
import { fromWord } from '../src/forward.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import type { ProcessFacts } from '../src/process.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { hash, Store } from '../src/store.ts';
import {
  buildRemoteFollowArgv, createChildStreamSource, parseEventsFollowArgs, parseLogFollowArgs,
  validateStreamItem, type LogStreamItem, type RemoteFollowSpec, type StreamFrame,
  type StreamLimits, type StreamRequest, type StreamTransport,
} from '../src/stream.ts';
import { machine, until, type Machine } from './sandbox.ts';

const MAIN = join(import.meta.dir, '../src/main.ts');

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
  machineName: string;
  teams: string[];
  securityCallers?: 'off' | 'on';
  streamTransport?: StreamTransport;
  streamLimits?: StreamLimits;
  parents?: (pid: number) => ProcessFacts[] | null;
  remoteMachines?: Record<string, { ssh?: string; team?: string }>;
  remoteTeams?: Record<string, string>;
  extraEntity?: { name: string; team: string };
}): DaemonFixture {
  const box = machine();
  const teamHome = join(box.home, 't');
  const talkyHome = join(box.home, 'h');
  const env: Record<string, string> = {
    ...box.env,
    TEAM_HOME: teamHome,
    TALKYAI_HOME: talkyHome,
    TEAM_MACHINE: options.machineName,
  };
  const place = paths(env);
  mkdirSync(place.home, { recursive: true, mode: 0o700 });
  const config = new Config(place);

  for (const team of options.teams) {
    const root = join(box.home, `repo-${team}`);
    mkdirSync(root, { recursive: true });
    config.createTeam({ team, entity: 'cedar', root, lab: 'claude', host: options.machineName });
  }
  if (options.extraEntity !== undefined) {
    const root = join(box.home, `repo-${options.extraEntity.team}`);
    mkdirSync(root, { recursive: true });
    config.createTeam({
      team: options.extraEntity.team,
      entity: options.extraEntity.name,
      root,
      lab: 'claude',
      host: options.machineName,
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

function spawnCliStream(args: string[], cwd: string, env: Record<string, string>) {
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

async function runCliOnce(args: string[], cwd: string, env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

const PERSON_CHAIN = (): ProcessFacts[] => [{ pid: 10, ppid: 1, start: '1', names: ['zsh'], terminal: true }];
const AGENT_CHAIN = (): ProcessFacts[] => [{ pid: 10, ppid: 1, start: '1', names: ['claude'], terminal: false }];
const SSHD_CHAIN = (): ProcessFacts[] => [
  { pid: 10, ppid: 2, start: '1', names: ['team'], terminal: false },
  { pid: 2, ppid: 1, start: '1', names: ['sshd: user@notty'], terminal: false },
];

describe('remote follow argument reconstruction and NDJSON schema validation', () => {
  test('reconstructs strictly fixed remote follow argv and rejects malformed args', () => {
    expect(buildRemoteFollowArgv({ kind: 'events', team: 'away' })).toEqual(['events', '@away', '-f', '--json']);
    expect(buildRemoteFollowArgv({ kind: 'events', team: 'away', after: '42', type: 'turn.ended' }))
      .toEqual(['events', '@away', '-f', '--json', '--after', '42', '--type', 'turn.ended']);
    expect(buildRemoteFollowArgv({ kind: 'log', team: 'away', seat: 'lead' }))
      .toEqual(['log', 'lead@away', '-f', '--json']);

    expect(() => parseEventsFollowArgs({})).toThrow('exact @<team>');
    expect(() => parseEventsFollowArgs({ team: 'Bad_Team' })).toThrow('exact @<team>');
    expect(() => parseEventsFollowArgs({ team: 'away', after: '-1' })).toThrow('--after');
    expect(() => parseEventsFollowArgs({ team: 'away', type: '--inject' })).toThrow('--type');
    expect(() => parseLogFollowArgs({ seat: 'lead' })).toThrow('<seat>@<team>');
    expect(() => parseLogFollowArgs({ seat: 'team', team: 'away' })).toThrow('<seat>@<team>');
    expect(() => parseLogFollowArgs({ seat: '@away' })).toThrow('<seat>@<team>');
  });

  test('validates NDJSON stream items against exact target team and seat', () => {
    const validEvent = { id: 5, at: '2026-12-28T19:00:00.000Z', type: 'command', entity: 'cedar', team: 'away', seat: null, data: { command: 'up' } };
    expect(validateStreamItem('events', 'away', undefined, validEvent)).toEqual(validEvent);
    expect(() => validateStreamItem('events', 'away', undefined, { ...validEvent, team: 'other' })).toThrow('outside @away');
    expect(() => validateStreamItem('events', 'away', undefined, { ...validEvent, team: null })).toThrow('outside @away');

    const validLog: LogStreamItem = { type: 'work', turn: 3, team: 'away', seat: 'lead', line: 'working' };
    expect(validateStreamItem('log', 'away', 'lead', validLog)).toEqual(validLog);
    expect(() => validateStreamItem('log', 'away', 'lead', { ...validLog, team: 'other' })).toThrow('outside lead@away');
    expect(() => validateStreamItem('log', 'away', 'lead', { ...validLog, seat: 'builder' })).toThrow('outside lead@away');
    expect(() => validateStreamItem('log', 'away', 'lead', { type: 'end', turn: 3, team: 'away', seat: 'lead', outcome: 'bogus' }))
      .toThrow('invalid record');
  });
});

describe('local exact-team NDJSON streaming over daemon /stream (paginated backpressure + push)', () => {
  test('events @<team> -f --json scopes exact team before limit, streams first line before EOF, and excludes other teams/global events', async () => {
    const fx = makeDaemon({ machineName: 'local', teams: ['alpha', 'beta'], parents: PERSON_CHAIN });
    try {
      fx.store.atomic(() => {
        fx.store.event('command', 'alpha', null, { command: 'seed-alpha' });
        fx.store.event('activity.global', null, null, { global: true });
        for (let i = 0; i < 80; i += 1) fx.store.event('command', 'beta', null, { i });
      });

      const proc = spawnCliStream(['events', '@alpha', '-f', '--json'], fx.box.root, fx.env);
      try {
        const first = await until('initial alpha event before EOF', () => proc.lines.length >= 1 ? JSON.parse(proc.lines[0]!) as Record<string, unknown> : null);
        expect(first).toMatchObject({ team: 'alpha', type: 'command', data: { command: 'seed-alpha' } });
        expect(proc.child.exitCode).toBeNull();

        fx.store.event('command', 'beta', null, { command: 'noise-beta' });
        fx.store.event('activity.global', null, null, { noise: true });
        fx.store.event('alarm.opened', 'alpha', 'lead', { state: 'silent' });

        await until('live alpha event', () => proc.lines.length >= 2);
        const rows = proc.lines.map((line) => JSON.parse(line) as { team: string | null; type: string });
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => row.team === 'alpha')).toBe(true);
        expect(rows[1]!.type).toBe('alarm.opened');
        expect(proc.stderr()).toBe('');
      } finally {
        await proc.stop();
      }
    } finally {
      fx.cleanup();
    }
  }, 20_000);

  test('--after drains >1000 matching events under slow-consumer backpressure without skipping, duplicating, or overflowing', async () => {
    const fx = makeDaemon({
      machineName: 'local',
      teams: ['alpha', 'beta'],
      parents: PERSON_CHAIN,
      streamLimits: { pageSize: 50, maxQueue: 16 },
    });
    try {
      const expectedSeq: number[] = [];
      fx.store.atomic(() => {
        for (let i = 1; i <= 1250; i += 1) {
          fx.store.event('command', 'alpha', null, { seq: i });
          expectedSeq.push(i);
          if (i % 10 === 0) fx.store.event('command', 'beta', null, { noise: i });
        }
      });

      const controller = new AbortController();
      const stream = await fx.api.stream({
        command: 'events follow',
        args: { team: 'alpha', after: '0', type: 'command' },
        cwd: fx.box.root,
        pid: 10,
      }, controller.signal);

      const reader = stream.getReader();
      const decoder = new TextDecoder('utf-8');
      const seenSeq: number[] = [];
      const seenIds: number[] = [];
      let pending = '';
      let injectedLive = false;

      try {
        while (seenSeq.length < 1270) {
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
            const ev = frame.item as { id: number; team: string; data: { seq: number } };
            expect(ev.team).toBe('alpha');
            seenIds.push(ev.id);
            seenSeq.push(ev.data.seq);
          }
          // Simulate slow consumer + live writes arriving mid-drain under backpressure.
          if (!injectedLive && seenSeq.length >= 200) {
            injectedLive = true;
            await Bun.sleep(10);
            for (let j = 1251; j <= 1270; j += 1) {
              fx.store.event('command', 'alpha', null, { seq: j });
              expectedSeq.push(j);
            }
          }
        }
      } finally {
        controller.abort();
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }

      expect(seenSeq).toEqual(expectedSeq);
      for (let i = 1; i < seenIds.length; i += 1) {
        expect(seenIds[i]!).toBeGreaterThan(seenIds[i - 1]!);
      }
    } finally {
      fx.cleanup();
    }
  }, 30_000);

  test('log <seat>@<team> -f --json skips ended history and pushes start/work/end immediately via daemon /stream', async () => {
    const fx = makeDaemon({ machineName: 'local', teams: ['alpha', 'beta'], parents: PERSON_CHAIN });
    try {
      const old = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'm0', messages: [] });
      fx.store.endTurn(old.id, { outcome: 'done', text: 'old', tokens: 1, answered: true });

      const proc = spawnCliStream(['log', 'lead@alpha', '-f', '--json'], fx.box.root, fx.env);
      try {
        await Bun.sleep(150);
        expect(proc.lines).toEqual([]);

        const other = fx.store.beginTurn({ team: 'beta', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'mb', messages: [] });
        fx.store.endTurn(other.id, { outcome: 'done', text: 'beta', tokens: 1, answered: true });

        const live = fx.store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'm1', messages: [] });
        const startRow = await until('start row before turn ends', () => proc.lines.length >= 1 ? JSON.parse(proc.lines[0]!) as Record<string, unknown> : null);
        expect(startRow).toEqual({ type: 'start', turn: live.id, team: 'alpha', seat: 'lead', lab: 'claude' });
        expect(proc.child.exitCode).toBeNull();

        mkdirSync(join(fx.place.turns, 'alpha', 'lead'), { recursive: true });
        writeFileSync(fx.turns.file(live, 'jsonl'), `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'checking diff' }] } })}\n`);
        fx.store.endTurn(live.id, { outcome: 'done', text: 'finished', tokens: 5, answered: true });

        await until('end row', () => proc.lines.length >= 3);
        const rows = proc.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(rows).toEqual([
          { type: 'start', turn: live.id, team: 'alpha', seat: 'lead', lab: 'claude' },
          { type: 'work', turn: live.id, team: 'alpha', seat: 'lead', line: 'checking diff' },
          { type: 'end', turn: live.id, team: 'alpha', seat: 'lead', outcome: 'done' },
        ]);
        expect(proc.stderr()).toBe('');
      } finally {
        await proc.stop();
      }
    } finally {
      fx.cleanup();
    }
  }, 20_000);
});

describe('configured SSH streaming transport and two-daemon hermetic remote follow', () => {
  test('default SSH transport uses configured ssh with ServerAlive probes, fixed flags, no 120s cap, and fails visibly on unlit/unreachable hosts', async () => {
    const fx = makeDaemon({
      machineName: 'local',
      teams: ['alpha'],
      parents: PERSON_CHAIN,
      remoteMachines: {
        far: { ssh: 'me@far', team: '~/bin/far-stream.sh' },
        dark: {},
        down: { ssh: 'nobody@unreachable', team: 'team1' },
      },
      remoteTeams: { away: 'far', unlit: 'dark', dead: 'down' },
    });
    const prevPath = process.env.PATH;
    const prevHome = process.env.HOME;
    try {
      // Point PATH/HOME to sandbox fake ssh so default `forwardStream` invokes fake-ssh.ts hermetically.
      process.env.PATH = fx.env.PATH;
      process.env.HOME = fx.box.home;

      const farBin = join(fx.box.home, 'far', 'me@far', 'bin');
      mkdirSync(farBin, { recursive: true });
      writeFileSync(
        join(farBin, 'far-stream.sh'),
        `#!/bin/sh\nprintf '{"id":7,"at":"2026-12-28T19:00:00.000Z","type":"command","entity":"cedar","team":"away","seat":null,"data":{"args":%s}}\n' "$(printf '%s' "$*" | sed 's/"/\\\\"/g' | awk '{printf "\\"%s\\"", $0}')"\nwhile true; do sleep 1; done\n`,
        { mode: 0o755 },
      );

      const proc = spawnCliStream(['events', '@away', '-f', '--json', '--after', '6', '--type', 'command'], fx.box.root, fx.env);
      try {
        const first = await until('first SSH-streamed line before EOF', () => proc.lines.length >= 1 ? JSON.parse(proc.lines[0]!) as Record<string, unknown> : null);
        expect(first).toMatchObject({
          id: 7, team: 'away', type: 'command',
          data: { args: '--from person events @away -f --json --after 6 --type command' },
        });
        expect(proc.child.exitCode).toBeNull();
      } finally {
        await proc.stop();
      }

      const sshLog = readFileSync(join(fx.box.home, 'ssh-calls.log'), 'utf8');
      expect(sshLog).toContain('-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -T me@far');
      expect(sshLog).toContain("'--from' 'person' 'events' '@away' '-f' '--json' '--after' '6' '--type' 'command'");

      // Machine without ssh fails cleanly before spawning.
      const unlit = await runCliOnce(['events', '@unlit', '-f', '--json'], fx.box.root, fx.env);
      expect(unlit.code).toBe(1);
      expect(unlit.stderr).toContain('has no machines.dark.ssh');

      // Unreachable SSH host fails visibly on stderr with non-zero exit.
      const down = await runCliOnce(['events', '@dead', '-f', '--json'], fx.box.root, fx.env);
      expect(down.code).toBe(1);
      expect(down.stdout).toBe('');
      expect(down.stderr).toContain('Connection refused');

      // Non-follow remote events refuses machine mixing; remote non-follow log snapshot still forwards normally.
      const snapEv = await runCliOnce(['events', '@away', '--json'], fx.box.root, fx.env);
      expect(snapEv.code).toBe(1);
      expect(snapEv.stderr).toContain('away runs on far, not on this machine');
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      fx.cleanup();
    }
  }, 25_000);

  test('streams remote events @away -f --json and log lead@away -f --json end-to-end with private keepalives stripped from public NDJSON', async () => {
    const far = makeDaemon({
      machineName: 'far',
      teams: ['away', 'other-far'],
      parents: SSHD_CHAIN,
      streamLimits: { keepaliveMs: 80 },
    });
    const observedSpecs: RemoteFollowSpec[] = [];
    const childPids: number[] = [];

    const transport: StreamTransport = (spec) => {
      observedSpecs.push(spec);
      const child = Bun.spawn([process.execPath, MAIN, '--from', fromWord(spec.caller), ...spec.argv], {
        cwd: far.box.root,
        env: far.env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      childPids.push(child.pid);
      return createChildStreamSource(child);
    };

    const local = makeDaemon({
      machineName: 'local',
      teams: ['alpha'],
      parents: PERSON_CHAIN,
      remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
      remoteTeams: { away: 'far' },
      streamTransport: transport,
      // Stall timeout (350ms) is SHORTER than idle wait (550ms), proving private keepalives keep healthy idle stream alive!
      streamLimits: { stallTimeoutMs: 350 },
    });

    try {
      local.store.event('command', 'alpha', null, { command: 'local-only' });
      far.store.event('command', 'other-far', null, { command: 'wrong-far-team' });

      // 1. Idle remote events follow survives past stallTimeoutMs via private keepalives while emitting ZERO public keepalive lines!
      const evProc = spawnCliStream(['events', '@away', '-f', '--json', '--type', 'command'], local.box.root, local.env);
      try {
        await Bun.sleep(550);
        expect(evProc.child.exitCode).toBeNull();
        expect(evProc.lines).toEqual([]);
        expect(evProc.stderr()).toBe('');
        expect(observedSpecs[0]!.argv).toEqual(['events', '@away', '-f', '--json', '--type', 'command']);

        // Emit noise + real event on far daemon -> ONLY exact @away command event arrives!
        local.store.event('command', 'alpha', null, { command: 'local-live-noise' });
        far.store.event('command', 'other-far', null, { command: 'other-far-noise' });
        far.store.event('alarm.opened', 'away', 'lead', { state: 'silent' });
        far.store.event('command', 'away', null, { command: 'live-away' });

        const first = await until('live remote event after idle keepalives', () => evProc.lines.length >= 1 ? JSON.parse(evProc.lines[0]!) as Record<string, unknown> : null);
        expect(first).toMatchObject({ team: 'away', type: 'command', data: { command: 'live-away' } });
        expect(evProc.lines).toHaveLength(1);
        expect(evProc.stderr()).toBe('');
      } finally {
        await evProc.stop();
      }

      const firstPid = childPids[0]!;
      await until('first remote child reaped', () => {
        try { process.kill(firstPid, 0); return false; } catch { return true; }
      });

      // 2. Remote log follow survives idle keepalive window then streams exact start/work/end schema before EOF.
      const logProc = spawnCliStream(['log', 'lead@away', '-f', '--json'], local.box.root, local.env);
      try {
        await until('second transport invoked', () => observedSpecs.length >= 2);
        expect(observedSpecs[1]!.argv).toEqual(['log', 'lead@away', '-f', '--json']);

        await Bun.sleep(500);
        expect(logProc.child.exitCode).toBeNull();
        expect(logProc.lines).toEqual([]);

        const turn = far.store.beginTurn({ team: 'away', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'far-m1', messages: [] });
        const startRow = await until('remote start row before EOF', () => logProc.lines.length >= 1 ? JSON.parse(logProc.lines[0]!) as Record<string, unknown> : null);
        expect(startRow).toEqual({ type: 'start', turn: turn.id, team: 'away', seat: 'lead', lab: 'claude' });
        expect(logProc.child.exitCode).toBeNull();

        mkdirSync(join(far.place.turns, 'away', 'lead'), { recursive: true });
        writeFileSync(far.turns.file(turn, 'jsonl'), `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'remote step 1' }] } })}\n`);
        far.store.endTurn(turn.id, { outcome: 'done', text: 'remote done', tokens: 9, answered: true });

        await until('remote end row', () => logProc.lines.length >= 3);
        const rows = logProc.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(rows).toEqual([
          { type: 'start', turn: turn.id, team: 'away', seat: 'lead', lab: 'claude' },
          { type: 'work', turn: turn.id, team: 'away', seat: 'lead', line: 'remote step 1' },
          { type: 'end', turn: turn.id, team: 'away', seat: 'lead', outcome: 'done' },
        ]);
        expect(logProc.stderr()).toBe('');
      } finally {
        await logProc.stop();
      }

      const secondPid = childPids[1]!;
      await until('second remote child reaped', () => {
        try { process.kill(secondPid, 0); return false; } catch { return true; }
      });
    } finally {
      local.cleanup();
      far.cleanup();
    }
  }, 30_000);

  test('enforces caller checks on both sides, rejects clients on remote, rejects second hops, rejects cross-entity seats, and never forwards user argv', async () => {
    const far = makeDaemon({
      machineName: 'far',
      teams: ['away'],
      securityCallers: 'on',
      parents: SSHD_CHAIN,
    });
    let transportCalls = 0;
    const seenArgvs: string[][] = [];
    const transport: StreamTransport = (spec) => {
      transportCalls += 1;
      seenArgvs.push(spec.argv);
      const child = Bun.spawn([process.execPath, MAIN, '--from', fromWord(spec.caller), ...spec.argv], {
        cwd: far.box.root,
        env: far.env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return createChildStreamSource(child);
    };

    const local = makeDaemon({
      machineName: 'local',
      teams: ['alpha', 'beta'],
      securityCallers: 'off',
      parents: AGENT_CHAIN,
      remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
      remoteTeams: { away: 'far' },
      extraEntity: { name: 'outsider', team: 'ext' },
      streamTransport: transport,
    });

    try {
      local.store.addClient({
        name: 'viewer',
        entity: 'cedar',
        token: hash('viewer-token'),
        secret: 's',
        url: null,
        allow: ['events', 'log'],
        teams: ['alpha'],
      });

      // 1. Client on local beta is refused; client on remote away is refused BEFORE transport!
      for (const req of [
        { command: 'events follow', args: { team: 'beta' }, cwd: local.box.root, pid: 0, client: 'viewer-token' },
        { command: 'log follow', args: { seat: 'lead', team: 'beta' }, cwd: local.box.root, pid: 0, client: 'viewer-token' },
        { command: 'events follow', args: { team: 'away' }, cwd: local.box.root, pid: 0, client: 'viewer-token' },
        { command: 'log follow', args: { seat: 'lead', team: 'away' }, cwd: local.box.root, pid: 0, client: 'viewer-token' },
      ] satisfies StreamRequest[]) {
        await expect(local.api.stream(req, new AbortController().signal)).rejects.toThrow('refused:');
      }
      expect(transportCalls).toBe(0);

      // 2. Second hop: a remote caller (--from person via sshd) targeting remote away is refused BEFORE transport!
      const secondHopLocal = makeDaemon({
        machineName: 'local',
        teams: ['alpha'],
        securityCallers: 'off',
        parents: SSHD_CHAIN,
        remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
        remoteTeams: { away: 'far' },
        streamTransport: transport,
      });
      try {
        await expect(secondHopLocal.api.stream({
          command: 'events follow', args: { team: 'away' }, cwd: secondHopLocal.box.root, pid: 0, from: 'person',
        }, new AbortController().signal)).rejects.toThrow('not sent on to another machine');
        await expect(secondHopLocal.api.stream({
          command: 'log follow', args: { seat: 'lead', team: 'away' }, cwd: secondHopLocal.box.root, pid: 0, from: 'person',
        }, new AbortController().signal)).rejects.toThrow('not sent on to another machine');
      } finally {
        secondHopLocal.cleanup();
      }
      expect(transportCalls).toBe(0);

      // 3. Far-side caller check rejects an outside agent on `log follow` even when local has security.callers: off!
      const deniedFar = await runCliOnce(['log', 'lead@away', '-f', '--json'], local.box.root, local.env);
      expect(deniedFar.code).toBe(1);
      expect(deniedFar.stdout).toBe('');
      expect(deniedFar.stderr).toContain('refused: an agent outside TeamCLI may not run "log" on away');
      expect(transportCalls).toBe(1);
      expect(seenArgvs[0]).toEqual(['log', 'lead@away', '-f', '--json']);

      // 4. Cross-entity seat with security.callers: on is refused on local side BEFORE transport!
      const strictLocal = makeDaemon({
        machineName: 'local',
        teams: ['alpha'],
        securityCallers: 'on',
        parents: PERSON_CHAIN,
        remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
        remoteTeams: { away: 'far' },
        extraEntity: { name: 'outsider', team: 'ext' },
        streamTransport: transport,
      });
      try {
        strictLocal.store.beginTurn({ team: 'ext', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'ext-mark', messages: [] });
        const beforeCalls = transportCalls;
        await expect(strictLocal.api.stream({
          command: 'events follow', args: { team: 'away' }, cwd: strictLocal.box.root, pid: 0, mark: 'ext-mark',
        }, new AbortController().signal)).rejects.toThrow('refused:');
        await expect(strictLocal.api.stream({
          command: 'log follow', args: { seat: 'lead', team: 'away' }, cwd: strictLocal.box.root, pid: 0, mark: 'ext-mark',
        }, new AbortController().signal)).rejects.toThrow('refused:');
        expect(transportCalls).toBe(beforeCalls);
      } finally {
        strictLocal.cleanup();
      }

      // 5. Forged --from directly against strict far daemon without sshd parent is refused!
      const noSshdFar = makeDaemon({
        machineName: 'far',
        teams: ['away'],
        securityCallers: 'on',
        parents: () => [{ pid: 9, ppid: 1, start: '1', names: ['cron'], terminal: false }],
      });
      try {
        await expect(noSshdFar.api.stream({
          command: 'log follow', args: { seat: 'lead', team: 'away' }, cwd: noSshdFar.box.root, pid: 9, from: 'person',
        }, new AbortController().signal)).rejects.toThrow('--from is only for a command that came in by ssh');
      } finally {
        noSshdFar.cleanup();
      }
    } finally {
      local.cleanup();
      far.cleanup();
    }
  }, 30_000);

  test('detects hung remote process via liveness deadline, fails visibly on disconnect, bounds line size, rejects cross-team spoofing, and reaps stubborn children', async () => {
    const spawnedPids: number[] = [];
    let scriptBody = '';

    const transport: StreamTransport = () => {
      const child = Bun.spawn(['/bin/sh', '-c', scriptBody], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      spawnedPids.push(child.pid);
      return createChildStreamSource(child, 250);
    };

    const local = makeDaemon({
      machineName: 'local',
      teams: ['alpha'],
      parents: PERSON_CHAIN,
      remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
      remoteTeams: { away: 'far' },
      streamTransport: transport,
      streamLimits: { maxLineBytes: 512, maxQueue: 8, stallTimeoutMs: 300 },
    });

    try {
      // 1. Hung remote process (emits 1 line then blocks silently with no keepalives): trips stall deadline visibly and reaps child!
      scriptBody = `printf '{"id":1,"at":"2026-12-28T19:00:00Z","type":"command","entity":"cedar","team":"away","seat":null,"data":{"ok":true}}\n'; sleep 30`;
      const hung = await runCliOnce(['events', '@away', '-f', '--json'], local.box.root, local.env);
      expect(hung.code).toBe(1);
      expect(JSON.parse(hung.stdout)).toMatchObject({ id: 1, team: 'away' });
      expect(hung.stderr).toContain('remote stream on far stalled');
      await until('hung child reaped', () => {
        try { process.kill(spawnedPids[0]!, 0); return false; } catch { return true; }
      });

      // 2. Unexpected remote disconnect (EOF with exit 0) fails visibly on stderr with non-zero exit!
      scriptBody = `printf '{"id":2,"at":"2026-12-28T19:00:00Z","type":"command","entity":"cedar","team":"away","seat":null,"data":{"ok":true}}\n'`;
      const disc = await runCliOnce(['events', '@away', '-f', '--json'], local.box.root, local.env);
      expect(disc.code).toBe(1);
      expect(JSON.parse(disc.stdout)).toMatchObject({ id: 2, team: 'away' });
      expect(disc.stderr).toContain('remote stream on far disconnected');

      // 3. Oversized line (> 512 bytes) terminates stream cleanly and reaps upstream child.
      scriptBody = `printf '{"id":3,"at":"2026-12-28T19:00:00Z","type":"command","entity":"cedar","team":"away","seat":null,"data":{"blob":"%0600d"}}\n' 0; sleep 30`;
      const over = await runCliOnce(['events', '@away', '-f', '--json'], local.box.root, local.env);
      expect(over.code).toBe(1);
      expect(over.stdout).toBe('');
      expect(over.stderr).toContain('512-byte line limit');
      await until('oversized child reaped', () => {
        try { process.kill(spawnedPids[2]!, 0); return false; } catch { return true; }
      });

      // 4. Spoofed cross-team event from far side is rejected by local schema/team guard and child is reaped.
      scriptBody = `printf '{"id":4,"at":"2026-12-28T19:00:00Z","type":"command","entity":"cedar","team":"hijacked","seat":null,"data":{}}\n'; sleep 30`;
      const spoofed = await runCliOnce(['events', '@away', '-f', '--json'], local.box.root, local.env);
      expect(spoofed.code).toBe(1);
      expect(spoofed.stdout).toBe('');
      expect(spoofed.stderr).toContain('outside @away');
      await until('spoofed child reaped', () => {
        try { process.kill(spawnedPids[3]!, 0); return false; } catch { return true; }
      });

      // 5. Stubborn child trapping SIGTERM emits first line before EOF, then is reaped via SIGKILL on client disconnect.
      scriptBody = `trap '' TERM; printf '{"id":5,"at":"2026-12-28T19:00:00Z","type":"command","entity":"cedar","team":"away","seat":null,"data":{"ok":true}}\n'; while true; do sleep 1; done`;
      const proc = spawnCliStream(['events', '@away', '-f', '--json'], local.box.root, local.env);
      try {
        const first = await until('first line from stubborn child', () => proc.lines.length >= 1 ? JSON.parse(proc.lines[0]!) as Record<string, unknown> : null);
        expect(first).toMatchObject({ id: 5, team: 'away' });
      } finally {
        await proc.stop();
      }
      await until('stubborn child reaped via SIGKILL', () => {
        try { process.kill(spawnedPids[4]!, 0); return false; } catch { return true; }
      });
    } finally {
      local.cleanup();
    }
  }, 30_000);
});

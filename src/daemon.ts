// The one background process of this account on this machine. It answers on a Unix socket and
// follows the turns. Stopping it, or killing it, hurts no turn: the next one takes up the rest.
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Api, type Request } from './api.ts';
import { MAX_ATTACH_REQUEST_BYTES, MAX_RPC_BODY_BYTES, readBoundedJson } from './attachments.ts';
import { Config } from './config.ts';
import { ConfigWatcher, type DirectoryWatchFactory } from './config-watch.ts';
import { systemClock, type Clock, type TimerHandle } from './deadlines.ts';
import { UserError } from './errors.ts';
import { tryLock } from './flock.ts';
import { checkHubIsolation, type Paths } from './paths.ts';
import { Turns } from './runner.ts';
import { Post } from './post.ts';
import { which } from './process.ts';
import { WITH_AGENT } from './runner.ts';
import { Seats } from './seats.ts';
import { MAX_HOOK_BODY_BYTES, useTerminalProbeFallback } from './state-hooks.ts';
import { Store } from './store.ts';
import { POLL_FALLBACK_ENV, type StreamRequest } from './stream.ts';
import { Hub, hubHome } from './talky.ts';
import { Terminals } from './terminal.ts';
import { Webhooks } from './webhook.ts';

export const TICK_MS = 60_000;
/** Explicit opt-in environment variable restoring the 60 s minute-wide daemon polling scan (kept >=24h). */
export const DAEMON_TICK_FALLBACK_ENV = 'TEAM_DAEMON_TICK';
export const useDaemonTickFallback = (env: Record<string, string | undefined> = process.env): boolean =>
  env[DAEMON_TICK_FALLBACK_ENV] === '1' || env[POLL_FALLBACK_ENV] === '1';

export interface DaemonScheduler {
  readonly legacyTick: boolean;
  readonly configWatcher: ConfigWatcher | null;
  close(): void;
}

/**
 * Starts daemon-level scheduling:
 * - Default mode: zero interval scans; watches config directories (handling atomic replacement and
 *   degraded rescan recovery) and wakes startup webhook deliveries/retries while per-item deadlines
 *   live in `Seats`, `Post`, and `Webhooks`.
 * - Explicit opt-in fallback (`TEAM_DAEMON_TICK=1` or `TEAM_POLL_FALLBACK=1`): restores the
 *   previous 60 s minute-wide `seats.tick()`, `post.sync()`, and `webhooks.deliver(true)` loop.
 */
export function startDaemonScheduler(parts: {
  home: string;
  seats: Seats;
  post: Post;
  webhooks: Webhooks;
  legacyTick?: boolean;
  tickMs?: number;
  clock?: Clock;
  watchDir?: DirectoryWatchFactory;
}): DaemonScheduler {
  const legacyTick = parts.legacyTick ?? useDaemonTickFallback();
  const clock = parts.clock ?? systemClock;
  const tickMs = parts.tickMs ?? TICK_MS;
  let closed = false;
  let legacyTimer: TimerHandle | null = null;
  let configWatcher: ConfigWatcher | null = null;

  if (legacyTick) {
    const scheduleTick = (): void => {
      if (closed) return;
      legacyTimer = clock.setTimeout(() => {
        legacyTimer = null;
        if (closed) return;
        try {
          parts.seats.tick(clock.now());
          void parts.post.sync().catch((error: Error) => console.error(error));
          void parts.webhooks.deliver(true);
        } catch (error) {
          console.error(error);
        }
        scheduleTick();
      }, tickMs);
    };
    scheduleTick();
  } else {
    parts.webhooks.open();
    configWatcher = new ConfigWatcher({
      home: parts.home,
      clock,
      ...(parts.watchDir === undefined ? {} : { watchDir: parts.watchDir }),
      onChange: () => {
        parts.seats.reconcileConfig();
        void parts.post.sync().catch((error: Error) => console.error(error));
      },
    });
    configWatcher.open();
  }

  return {
    legacyTick,
    configWatcher,
    close: () => {
      closed = true;
      if (legacyTimer !== null) {
        clock.clearTimeout(legacyTimer);
        legacyTimer = null;
      }
      if (configWatcher !== null) {
        configWatcher.close();
        configWatcher = null;
      }
    },
  };
}
/** The locked file, open for as long as this process lives. */
let held: number | null = null;

/** `team` inside a turn is always this program, whatever else the machine has by that name. */
function writeLauncher(home: string): string {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const main = join(import.meta.dir, 'main.ts');
  writeFileSync(join(bin, 'team'), `#!/bin/sh\nexec "${process.execPath}" "${main}" "$@"\n`, { mode: 0o755 });
  return bin;
}

/** TalkyAI's hub, started if it is installed and not running. Null: messages stay on this machine. */
async function hub(): Promise<Hub | null> {
  const talky = which('talky');
  if (talky === null) return null;
  const found = new Hub(hubHome());
  const env = Object.fromEntries(WITH_AGENT.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
  if (await found.start(talky, env)) return found;
  console.error(`TalkyAI's hub did not start (${talky} hub); messages stay on this machine`);
  return null;
}

export async function runDaemon(paths: Paths): Promise<void> {
  checkHubIsolation(paths);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  // So two commands that start a daemon at the same moment get one daemon.
  held = tryLock(join(paths.home, 'daemon.lock'));
  if (held === null) return console.error(`${new Date().toISOString()} another daemon holds ${join(paths.home, 'daemon.lock')}; this one leaves`);

  const legacyTick = useDaemonTickFallback();
  const legacyTerminalProbe = useTerminalProbeFallback();
  const config = new Config(paths);
  const store = new Store(paths.db);
  const turns = new Turns(paths.turns, writeLauncher(paths.home));
  const found = await hub();
  const tmux = which('tmux');
  const talky = which('talky');
  const terminals = found && tmux && talky ? new Terminals({ tmux, talky, hub: found, paths }) : null;
  const seats = new Seats({ config, store, turns, paths, terminals, legacyTick, legacyTerminalProbe });
  const post = new Post({ config, store, seats, hub: found, legacyTick });
  const webhooks = new Webhooks({ store, config, legacyTick });
  let scheduler: DaemonScheduler | null = null;
  const stop = (): void => {
    scheduler?.close();
    webhooks.close();
    post.close();
    seats.close();
    terminals?.close();
    turns.close();
    store.close();
    process.exit(0); // the lock goes with the process, and only then
  };
  const api = new Api({ config, store, seats, turns, post, terminals, paths, stop });

  try {
    await seats.open();
    await post.open();
  } catch (error) {
    // A mistake in one settings file must not keep every command from answering.
    console.error(error);
  }
  scheduler = startDaemonScheduler({ home: paths.home, seats, post, webhooks, legacyTick });
  if (existsSync(paths.socket)) unlinkSync(paths.socket); // left by a daemon that was killed
  // Bun's Unix HTTP server honors `idleTimeout: 0` at runtime (`bun-types` omits it from UnixServeOptions).
  Bun.serve({
    unix: paths.socket,
    maxRequestBodySize: MAX_ATTACH_REQUEST_BYTES,
    idleTimeout: 0,
    fetch: async (request: globalThis.Request, server: Bun.Server<undefined>) => {
      server.timeout(request, 0); // stopping a stubborn turn or following a stream takes longer than the default 10 s
      const pathname = new URL(request.url).pathname;
      if (pathname === '/stream') {
        try {
          const body = await readBoundedJson<StreamRequest>(request, MAX_RPC_BODY_BYTES);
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
          if (!(error instanceof UserError)) console.error(error);
          const hint = error instanceof UserError ? error.hint : undefined;
          const status = (error as Error).message.includes('request body exceeds') ? 413 : 400;
          return Response.json(
            { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
            { status },
          );
        }
      }
      if (pathname === '/hook') {
        try {
          const body = await readBoundedJson<unknown>(request, MAX_HOOK_BODY_BYTES);
          const result = await api.hook(body);
          return Response.json({ ok: true, result });
        } catch (error) {
          if (!(error instanceof UserError)) console.error(error);
          const hint = error instanceof UserError ? error.hint : undefined;
          const status = (error as Error).message.includes('request body exceeds') ? 413 : 400;
          return Response.json(
            { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
            { status },
          );
        }
      }
      if (pathname === '/attach') {
        try {
          if (request.body === null) throw new UserError('attachment upload requires a request body');
          const result = await api.attach(request.body, request.signal);
          return Response.json({ ok: true, result });
        } catch (error) {
          if (!(error instanceof UserError)) console.error(error);
          const hint = error instanceof UserError ? error.hint : undefined;
          return Response.json(
            { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
            { status: 400 },
          );
        }
      }
      try {
        return Response.json(await api.answer(await readBoundedJson<Request>(request, MAX_RPC_BODY_BYTES)));
      } catch (error) {
        if (!(error instanceof UserError)) console.error(error);
        const hint = error instanceof UserError ? error.hint : undefined;
        const status = (error as Error).message.includes('request body exceeds') ? 413 : 400;
        return Response.json(
          { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
          { status },
        );
      }
    },
  } as unknown as Bun.Serve.Options<undefined>);
  writeFileSync(paths.pid, `${process.pid}\n`);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

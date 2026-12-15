// Dedicated confined-outbox relay lane in the daemon host process.
//
// Sandboxed seats (such as macOS Seatbelt Grok seats) cannot hold the message key or write outside
// their own seat-state folder, so `team ack`, `team send`, `team reply`, and `team drops --read`
// write requests into `.agents/seat-state/<session>/<seat>/outbox-v2/`.
//
// Running the relay in its own lane inside the daemon host — completely decoupled from the
// supervised chores children and their multi-team read passes — ensures confined seat commands
// are never starved behind slow pane/read passes and are served even when watches run in chores.
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { relayConfinedOutboxes } from '../commands/watch.ts';
import type { TeamFile } from '../file/types.ts';
import { cliHookStatePath } from '../launch/cli-hook.ts';

/** Fallback poll interval (ms) for confined-outbox requests when `fs.watch` misses an event
 *  or a seat's `outbox-v2` folder is created after the lane starts. */
export const OUTBOX_RELAY_POLL_MS = 1_000;

export type OutboxRelayRoute = {
  root: string;
  session: string;
};

export type OutboxRelayLaneInput = {
  home: string;
  routes: () => readonly OutboxRelayRoute[];
  teamFor: (root: string) => TeamFile | undefined;
  now: () => Date;
  log: (line: string) => void;
  pollMs?: number;
  relay?: (
    dir: string,
    root: string,
    home: string,
    session: string,
    team: TeamFile,
    now: () => Date,
  ) => Promise<void>;
};

export type OutboxRelayLane = {
  trigger: (root?: string) => void;
  stop: () => void;
};

export function startOutboxRelayLane(input: OutboxRelayLaneInput): OutboxRelayLane {
  const pollMs = input.pollMs ?? OUTBOX_RELAY_POLL_MS;
  const runRelay = input.relay ?? ((dir, root, home, session, team, now) =>
    relayConfinedOutboxes(dir, root, home, session, team, null, now));
  let stopped = false;
  const inFlight = new Set<string>();
  const rerunQueued = new Set<string>();
  const watchers = new Map<string, { handle: FSWatcher; root: string }>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const watchDir = (path: string, root: string): void => {
    if (stopped || watchers.has(path) || !existsSync(path)) return;
    try {
      // One shared subscription per current session, not three per seat. This bounded tree
      // contains only hook state and outboxes: never watch the checkout or all prior sessions.
      const handle = watch(path, { recursive: true }, (_event, file) => {
        if (stopped) return;
        if (file !== null) {
          const parts = String(file).split(sep).join('/').split('/');
          // A relay's taking/results/partial-output/consumed files, and the CLI's state or
          // staging files, cannot introduce work. In particular, our own writes never requeue
          // a pass. A missing filename still gets one conservative catch-up below.
          if (parts.length !== 3 || (parts[1] !== 'outbox' && parts[1] !== 'outbox-v2')
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.request\.json$/.test(parts[2]!)) return;
          const team = input.teamFor(root);
          if (!team?.seats.some(seat => seat.name === parts[0]) || !existsSync(join(path, String(file)))) return;
        }
        const prev = debounceTimers.get(root);
        if (prev !== undefined) clearTimeout(prev);
        const timer = setTimeout(() => {
          debounceTimers.delete(root);
          scheduleRoute(root);
        }, 50);
        timer.unref?.();
        debounceTimers.set(root, timer);
      });
      handle.on('error', () => {
        if (watchers.get(path)?.handle !== handle) return;
        watchers.delete(path);
        try { handle.close(); } catch { /* ignore */ }
      });
      handle.unref?.();
      watchers.set(path, { handle, root });
    } catch {
      // Best-effort: fallback poll still covers any directory that cannot be watched.
    }
  };

  const sessionPath = (route: OutboxRelayRoute, team: TeamFile): string | null => {
    const dir = join(route.root, '.agents');
    for (const seat of team.seats) {
      const statePath = cliHookStatePath(dir, route.session, seat.name);
      if (statePath === null) continue;
      return dirname(dirname(statePath));
    }
    return null;
  };

  const ensureWatchers = (route: OutboxRelayRoute, team: TeamFile): void => {
    const path = sessionPath(route, team);
    for (const [prior, held] of watchers) {
      if (held.root !== route.root || prior === path) continue;
      held.handle.close(); watchers.delete(prior);
    }
    if (path !== null) watchDir(path, route.root);
  };

  const retireWatchers = (): void => {
    const wanted = new Set(input.routes().flatMap(route => {
      const team = input.teamFor(route.root);
      const path = team === undefined ? null : sessionPath(route, team);
      return path === null ? [] : [path];
    }));
    for (const [path, held] of watchers) {
      if (wanted.has(path)) continue;
      held.handle.close(); watchers.delete(path);
      const timer = debounceTimers.get(held.root);
      if (timer !== undefined) { clearTimeout(timer); debounceTimers.delete(held.root); }
    }
  };

  const scheduleRoute = (root: string): void => {
    if (stopped) return;
    if (inFlight.has(root)) {
      rerunQueued.add(root);
      return;
    }
    const route = input.routes().find((one) => one.root === root);
    if (route === undefined) return;
    const team = input.teamFor(route.root);
    if (team === undefined) return;
    ensureWatchers(route, team);
    const dir = join(route.root, '.agents');
    inFlight.add(root);
    void runRelay(dir, route.root, input.home, route.session, team, input.now)
      .catch((error: unknown) => {
        input.log(`outbox relay (${route.root}): ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        inFlight.delete(root);
        if (!stopped && rerunQueued.delete(root)) {
          scheduleRoute(root);
        }
      });
  };

  const trigger = (root?: string): void => {
    if (stopped) return;
    retireWatchers();
    if (root !== undefined) {
      scheduleRoute(root);
      return;
    }
    for (const route of input.routes()) {
      scheduleRoute(route.root);
    }
  };

  const interval = setInterval(() => trigger(), pollMs);
  interval.unref?.();
  // Kick one immediate pass on startup so any pending requests are answered without waiting a tick.
  trigger();

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(interval);
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
    for (const { handle } of watchers.values()) {
      try { handle.close(); } catch { /* ignore */ }
    }
    watchers.clear();
  };

  return { trigger, stop };
}

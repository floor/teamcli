// Dedicated confined-outbox relay lane in the daemon host process.
//
// Sandboxed seats (such as macOS Seatbelt Grok seats) cannot hold the message key or write outside
// their own seat-state folder, so `team ack`, `team send`, `team reply`, and `team drops --read`
// write requests into `.agents/seat-state/<session>/<seat>/outbox-v2/`.
//
// Running the relay in its own lane inside the daemon host — completely decoupled from the
// supervised chores children and their multi-team read passes — ensures confined seat commands
// are never starved behind slow pane/read passes and are served even when watches run in chores.
//
// Event-driven design (zero blanket periodic poll):
//   - For each hosted route, one `FSWatcher` attaches at the deepest existing directory in the
//     chain `.agents/seat-state/<session>` -> `.agents/seat-state` -> `.agents`.
//   - Parent watchers promote automatically when `seat-state` or `<session>` is created and run
//     one catch-up pass to close the mkdir-to-watch window.
//   - The recursive `<session>` watcher reacts to `<seat>/outbox[-v2]/<uuid>.request.json` and to
//     first-seen `<seat>` or `<seat>/outbox[-v2]` subfolder creation (closing the Linux inotify
//     recursive-watch mkdir race without retriggering on steady-state relay writes).
//   - Bursts above `RELAY_PER_PASS` (3) drain continuously via the returned count.
//   - Narrow timers exist ONLY for two cases events cannot cover:
//       1. An unwatchable/errored route (`degradedRoots`), polled at `pollMs` until its watcher
//          re-attaches, then cleared immediately.
//       2. An unfinished `.taking` crash-recovery file left in an outbox, armed as a single
//          one-shot `TAKEN_STALE_MS` (5 min) timer for that route only.
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { relayConfinedOutboxes } from '../commands/watch.ts';
import type { TeamFile } from '../file/types.ts';
import { cliHookSessionDir } from '../launch/cli-hook.ts';
import { nextStaleTakeDelayMs, RELAY_PER_PASS } from '../send/confined-outbox.ts';
import { EVIDENCE_LOG_FILE } from '../send/evidence-outbox.ts';

/** Narrow degraded-only fallback interval (ms) used ONLY for a route whose `fs.watch` failed
 *  to attach or errored (never a blanket poll for watched routes). `pollMs: 0` disables it. */
export const OUTBOX_RELAY_POLL_MS = 1_000;

/** Debounce window (ms) coalescing rapid file events (e.g. mkdir + rename) into one pass. */
const OUTBOX_DEBOUNCE_MS = 20;

const REQUEST_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.request\.json$/;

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
  /** Degraded-only fallback interval (ms) when a route cannot be watched; `0` disables fallback polling. */
  pollMs?: number;
  /** Test seam: custom `fs.watch` implementation to verify degraded fallback and recovery. */
  watchFn?: typeof watch;
  relay?: (
    dir: string,
    root: string,
    home: string,
    session: string,
    team: TeamFile,
    now: () => Date,
  ) => Promise<number | void>;
};

export type OutboxRelayLane = {
  trigger: (root?: string) => void;
  /** Reconciles route watchers against `input.routes()` without running passes on unchanged idle routes. */
  sync: () => void;
  stop: () => void;
};

type WatchTarget = 'session' | 'seat-state' | 'agents';

type RouteWatchState = {
  root: string;
  session: string;
  agentsDir: string;
  seatStateDir: string;
  sessionDir: string;
  sessionFolder: string;
  target: WatchTarget | null;
  handle: FSWatcher | null;
  knownDirs: Set<string>;
};

export function startOutboxRelayLane(input: OutboxRelayLaneInput): OutboxRelayLane {
  const pollMs = input.pollMs ?? OUTBOX_RELAY_POLL_MS;
  const watchImpl = input.watchFn ?? watch;
  const runRelay = input.relay ?? ((dir, root, home, session, team, now) =>
    relayConfinedOutboxes(dir, root, home, session, team, null, now));
  let stopped = false;
  const inFlight = new Set<string>();
  const rerunQueued = new Set<string>();
  const routeWatches = new Map<string, RouteWatchState>();
  const degradedRoots = new Set<string>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const staleTakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let degradedTimer: ReturnType<typeof setInterval> | null = null;

  const closeHandle = (state: RouteWatchState): void => {
    const handle = state.handle;
    state.handle = null;
    state.target = null;
    if (handle !== null) {
      try { handle.close(); } catch { /* ignore */ }
    }
  };

  const clearRouteTimers = (root: string): void => {
    const debounce = debounceTimers.get(root);
    if (debounce !== undefined) {
      clearTimeout(debounce);
      debounceTimers.delete(root);
    }
    const stale = staleTakeTimers.get(root);
    if (stale !== undefined) {
      clearTimeout(stale);
      staleTakeTimers.delete(root);
    }
  };

  const updateDegradedTimer = (): void => {
    if (stopped || degradedRoots.size === 0 || pollMs <= 0) {
      if (degradedTimer !== null) {
        clearInterval(degradedTimer);
        degradedTimer = null;
      }
      return;
    }
    if (degradedTimer !== null) return;
    // Narrow degraded-only fallback: polls ONLY roots whose watcher failed to attach or errored,
    // and clears itself as soon as every degraded route re-attaches.
    degradedTimer = setInterval(() => {
      if (stopped) return;
      for (const root of [...degradedRoots]) {
        const route = input.routes().find((one) => one.root === root);
        const team = route === undefined ? undefined : input.teamFor(route.root);
        if (route === undefined || team === undefined) {
          degradedRoots.delete(root);
          continue;
        }
        const state = ensureRouteState(route, team);
        if (state !== null) attachRouteWatcher(state, team, false);
        scheduleRoute(root);
      }
      updateDegradedTimer();
    }, pollMs);
    degradedTimer.unref?.();
  };

  const markDegraded = (root: string): void => {
    if (stopped) return;
    degradedRoots.add(root);
    updateDegradedTimer();
  };

  const clearDegraded = (root: string): void => {
    if (degradedRoots.delete(root)) updateDegradedTimer();
  };

  const debounceSchedule = (root: string): void => {
    if (stopped) return;
    const prev = debounceTimers.get(root);
    if (prev !== undefined) clearTimeout(prev);
    const timer = setTimeout(() => {
      debounceTimers.delete(root);
      scheduleRoute(root);
    }, OUTBOX_DEBOUNCE_MS);
    timer.unref?.();
    debounceTimers.set(root, timer);
  };

  const populateKnownDirs = (state: RouteWatchState, team: TeamFile): void => {
    state.knownDirs.clear();
    for (const seat of team.seats) {
      const seatDir = join(state.sessionDir, seat.name);
      if (!existsSync(seatDir)) continue;
      state.knownDirs.add(seat.name);
      if (existsSync(join(seatDir, 'outbox'))) state.knownDirs.add(`${seat.name}/outbox`);
      if (existsSync(join(seatDir, 'outbox-v2'))) state.knownDirs.add(`${seat.name}/outbox-v2`);
    }
  };

  const ensureRouteState = (route: OutboxRelayRoute, _team: TeamFile): RouteWatchState | null => {
    const agentsDir = join(route.root, '.agents');
    const sessionDir = cliHookSessionDir(agentsDir, route.session);
    if (sessionDir === null) return null;
    const existing = routeWatches.get(route.root);
    if (existing !== undefined && existing.session === route.session && existing.sessionDir === sessionDir) {
      return existing;
    }
    if (existing !== undefined) {
      closeHandle(existing);
      clearRouteTimers(route.root);
    }
    const created: RouteWatchState = {
      root: route.root,
      session: route.session,
      agentsDir,
      seatStateDir: join(agentsDir, 'seat-state'),
      sessionDir,
      sessionFolder: basename(sessionDir),
      target: null,
      handle: null,
      knownDirs: new Set<string>(),
    };
    routeWatches.set(route.root, created);
    return created;
  };

  const attachRouteWatcher = (state: RouteWatchState, team: TeamFile, fromParentEvent: boolean): void => {
    if (stopped) return;
    const wasSession = state.target === 'session';

    // 1. Deepest target: recursive watch on `.agents/seat-state/<session>`.
    if (existsSync(state.sessionDir)) {
      if (state.target === 'session' && state.handle !== null) {
        clearDegraded(state.root);
        return;
      }
      closeHandle(state);
      try {
        populateKnownDirs(state, team);
        // One shared subscription per current session, not three per seat. This bounded tree
        // contains only hook state and outboxes: never watch the checkout or all prior sessions.
        const handle = watchImpl(state.sessionDir, { recursive: true }, (_event, file) => {
          if (stopped) return;
          if (file !== null) {
            const parts = String(file).split(sep).join('/').split('/');
            const currentTeam = input.teamFor(state.root);
            if (currentTeam === undefined) return;
            const seatName = parts[0];
            if (seatName === undefined || !currentTeam.seats.some((seat) => seat.name === seatName)) return;
            if (parts.length === 3) {
              // A relay's taking/results/partial-output/consumed files, and the CLI's state or
              // staging files, cannot introduce work. Our own writes never requeue a pass.
              if ((parts[1] !== 'outbox' && parts[1] !== 'outbox-v2') || (!REQUEST_FILE.test(parts[2]!) && !EVIDENCE_LOG_FILE.test(parts[2]!))) return;
              if (!existsSync(join(state.sessionDir, String(file)))) return;
            } else if (parts.length === 2 && (parts[1] === 'outbox' || parts[1] === 'outbox-v2')) {
              // First-seen outbox folder creation closes the Linux inotify recursive mkdir race
              // without retriggering on steady-state directory mtime updates.
              const rel = `${seatName}/${parts[1]}`;
              if (!existsSync(join(state.sessionDir, rel))) {
                state.knownDirs.delete(rel);
                return;
              }
              if (state.knownDirs.has(rel)) return;
              state.knownDirs.add(rel);
            } else if (parts.length === 1) {
              // First-seen seat folder creation (e.g. `mkdirSync(seat/outbox-v2, { recursive: true })`).
              if (!existsSync(join(state.sessionDir, seatName))) {
                state.knownDirs.delete(seatName);
                state.knownDirs.delete(`${seatName}/outbox`);
                state.knownDirs.delete(`${seatName}/outbox-v2`);
                return;
              }
              if (state.knownDirs.has(seatName)) return;
              state.knownDirs.add(seatName);
            } else {
              return;
            }
          }
          debounceSchedule(state.root);
        });
        handle.on('error', () => {
          if (state.handle !== handle) return;
          closeHandle(state);
          const currentTeam = input.teamFor(state.root);
          if (!stopped && currentTeam !== undefined && routeWatches.get(state.root) === state) {
            // If the session folder was removed, fall back to watching its parent; otherwise mark degraded.
            if (!existsSync(state.sessionDir)) {
              attachRouteWatcher(state, currentTeam, false);
            } else {
              markDegraded(state.root);
            }
          }
        });
        handle.unref?.();
        state.handle = handle;
        state.target = 'session';
        clearDegraded(state.root);
        // Close the mkdir-to-watch race when promoting from a parent watcher or recovering from degraded.
        if (fromParentEvent || !wasSession) {
          if (fromParentEvent) debounceSchedule(state.root);
        }
        return;
      } catch {
        closeHandle(state);
        markDegraded(state.root);
        return;
      }
    }

    // 2. `.agents/seat-state` exists, waiting for `<session>` to be created.
    if (existsSync(state.seatStateDir)) {
      if (state.target === 'seat-state' && state.handle !== null) {
        clearDegraded(state.root);
        return;
      }
      closeHandle(state);
      try {
        const handle = watchImpl(state.seatStateDir, (_event, file) => {
          if (stopped || state.handle !== handle) return;
          if (file !== null && String(file) !== state.sessionFolder) return;
          const currentTeam = input.teamFor(state.root);
          if (currentTeam !== undefined && existsSync(state.sessionDir)) {
            attachRouteWatcher(state, currentTeam, true);
          }
        });
        handle.on('error', () => {
          if (state.handle !== handle) return;
          closeHandle(state);
          const currentTeam = input.teamFor(state.root);
          if (!stopped && currentTeam !== undefined && routeWatches.get(state.root) === state) {
            if (!existsSync(state.seatStateDir)) {
              attachRouteWatcher(state, currentTeam, false);
            } else {
              markDegraded(state.root);
            }
          }
        });
        handle.unref?.();
        state.handle = handle;
        state.target = 'seat-state';
        clearDegraded(state.root);
        // Close the installation race if `<session>` appeared while attaching the parent watcher.
        if (existsSync(state.sessionDir)) {
          attachRouteWatcher(state, team, true);
        }
        return;
      } catch {
        closeHandle(state);
        markDegraded(state.root);
        return;
      }
    }

    // 3. `.agents` exists, waiting for `seat-state` to be created.
    if (existsSync(state.agentsDir)) {
      if (state.target === 'agents' && state.handle !== null) {
        clearDegraded(state.root);
        return;
      }
      closeHandle(state);
      try {
        const handle = watchImpl(state.agentsDir, (_event, file) => {
          if (stopped || state.handle !== handle) return;
          if (file !== null && String(file) !== 'seat-state') return;
          const currentTeam = input.teamFor(state.root);
          if (currentTeam !== undefined && existsSync(state.seatStateDir)) {
            attachRouteWatcher(state, currentTeam, true);
          }
        });
        handle.on('error', () => {
          if (state.handle !== handle) return;
          closeHandle(state);
          if (!stopped && routeWatches.get(state.root) === state) {
            markDegraded(state.root);
          }
        });
        handle.unref?.();
        state.handle = handle;
        state.target = 'agents';
        clearDegraded(state.root);
        // Close the installation race if `seat-state` appeared while attaching `.agents` watcher.
        if (existsSync(state.seatStateDir)) {
          attachRouteWatcher(state, team, true);
        }
        return;
      } catch {
        closeHandle(state);
        markDegraded(state.root);
        return;
      }
    }

    // `.agents` itself does not exist yet: narrow degraded fallback only for this route.
    closeHandle(state);
    markDegraded(state.root);
  };

  const armStaleTakeIfNeeded = (route: OutboxRelayRoute, team: TeamFile): void => {
    if (stopped) return;
    const prev = staleTakeTimers.get(route.root);
    if (prev !== undefined) {
      clearTimeout(prev);
      staleTakeTimers.delete(route.root);
    }
    const dir = join(route.root, '.agents');
    const seatNames = team.seats.map((seat) => seat.name);
    const delayMs = nextStaleTakeDelayMs(dir, route.session, seatNames, input.now().getTime());
    if (delayMs === null) return;
    // One-shot crash-recovery timer ONLY when an unfinished `.taking` file actually stands on disk,
    // scheduled for its exact stale deadline (+ 25 ms margin so `nowMs - mtimeMs >= TAKEN_STALE_MS`).
    const timer = setTimeout(() => {
      staleTakeTimers.delete(route.root);
      if (!stopped) scheduleRoute(route.root);
    }, delayMs + 25);
    timer.unref?.();
    staleTakeTimers.set(route.root, timer);
  };

  const sync = (): void => {
    if (stopped) return;
    const currentRoutes = input.routes();
    const activeRoots = new Set<string>();
    for (const route of currentRoutes) {
      const team = input.teamFor(route.root);
      if (team === undefined) continue;
      activeRoots.add(route.root);
      const state = ensureRouteState(route, team);
      if (state !== null) attachRouteWatcher(state, team, false);
    }
    for (const [root, state] of routeWatches) {
      if (activeRoots.has(root)) continue;
      closeHandle(state);
      routeWatches.delete(root);
      clearRouteTimers(root);
      clearDegraded(root);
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
    const state = ensureRouteState(route, team);
    if (state !== null) attachRouteWatcher(state, team, false);
    const dir = join(route.root, '.agents');
    inFlight.add(root);
    let ranMore = false;
    void runRelay(dir, route.root, input.home, route.session, team, input.now)
      .then((ran) => {
        if (typeof ran === 'number' && ran >= RELAY_PER_PASS) {
          ranMore = true;
        }
      })
      .catch((error: unknown) => {
        input.log(`outbox relay (${route.root}): ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        inFlight.delete(root);
        if (stopped) return;
        if (ranMore || rerunQueued.delete(root)) {
          rerunQueued.delete(root);
          scheduleRoute(root);
          return;
        }
        armStaleTakeIfNeeded(route, team);
      });
  };

  const trigger = (root?: string): void => {
    if (stopped) return;
    sync();
    if (root !== undefined) {
      scheduleRoute(root);
      return;
    }
    for (const route of input.routes()) {
      scheduleRoute(route.root);
    }
  };

  // Kick one immediate pass on startup so any pending requests are answered and watchers attach.
  trigger();

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (degradedTimer !== null) {
      clearInterval(degradedTimer);
      degradedTimer = null;
    }
    degradedRoots.clear();
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
    for (const timer of staleTakeTimers.values()) clearTimeout(timer);
    staleTakeTimers.clear();
    for (const state of routeWatches.values()) {
      closeHandle(state);
    }
    routeWatches.clear();
  };

  return { trigger, sync, stop };
}

// The daemon's restore watch for sessions that were not running when it looked.
//
// After a machine restart the terminal host brings back only the sessions the owner attaches;
// every other team's session stays stopped until he does, which can be an hour later. The
// daemon-start restore pass used to fold those sessions into its load-guard retry: it spawned a
// restore child per stopped session only to hear "stopped", waited its whole 315 s retry budget
// on them, and then gave up, so a session attached after that got no pass at all (labels and
// model lines missing, restored seats left untied; 16 Nov reboot).
//
// This watch holds those routes instead. TeamCLI lifecycle notifications wake it with the
// shared session observation; a route is attempted only when its own session reads running.
// A stopped route parks without a timer. Only a known held attempt or its once-only retry
// arms a bounded retry delay. The pending row names the hold and when retries end.
import { lstatSync } from 'node:fs';
import type { HerdrSession } from '../../herdr.ts';
import type { HostedRoute } from '../routes.ts';
import type { DaemonRootRestore } from '../state.ts';
import type { BootObservationChange } from './observe-events.ts';

export type RestoreHold = { reason: 'load' | 'prerequisite'; detail?: string };
/** What one attempt at a watched route came to. */
export type RestoreAttachAttempt =
  /** The pass ran, or a refusal/lifecycle rule settled it: nothing more to do here. */
  | 'done'
  /** The restore child found the session not running after all: keep watching. */
  | 'not-running'
  /** A guard or another prerequisite held the pass: retry within the existing budget. */
  | RestoreHold
  /** The pass ran and asked for one more (a seat timed out): run it on the next change/retry. The caller
   *  owns the once-only limit. */
  | 'retry';

/** The pending reading a route carries in the daemon state record while it waits. */
export type RestorePending = DaemonRootRestore;

export type RestoreAttachWatchInput = {
  /** Retry delay for a known load/prerequisite hold, not a session-list poll. */
  pollMs: number;
  /** Production lifecycle cursor; an injected legacy scheduler can omit it. */
  changed?: BootObservationChange;
  /** How long a held route is retried, from its first consecutive hold. */
  loadBudgetMs: number;
  /** One read of the terminal host's sessions: name to running. Null when the host did not answer. */
  sessionsRunning: () => Promise<ReadonlyMap<string, boolean> | null>;
  attempt: (route: HostedRoute) => Promise<RestoreAttachAttempt>;
  /** Waits `ms`; false when the daemon is closing. */
  wait: (ms: number) => Promise<boolean>;
  closing: () => boolean;
  now: () => number;
  log: (line: string) => void;
  onPending: (route: HostedRoute, pending: RestorePending | null) => void;
};

type Watched = { route: HostedRoute; heldSince: number | null; retry?: boolean; pending?: RestorePending };

export type RestoreAttachWatch = {
  /** Starts watching a route whose session was not running. A route already watched stays once. */
  add(route: HostedRoute): void;
  /** No more routes will be added: `run` ends once nothing is left to watch. */
  seal(): void;
  /** The watch loop; resolves when sealed and empty, or when the daemon closes. */
  run(): Promise<void>;
  /** The roots being watched, for tests and the state record. */
  roots(): string[];
};

export function createRestoreAttachWatch(input: RestoreAttachWatchInput): RestoreAttachWatch {
  const watched = new Map<string, Watched>();
  let sealed = false;
  let wake: (() => void) | null = null;
  const iso = (ms: number): string => new Date(ms).toISOString();

  const add = (route: HostedRoute): void => {
    if (watched.has(route.root)) return;
    watched.set(route.root, { route, heldSince: null });
    input.onPending(route, { reason: 'stopped', since: iso(input.now()) });
    input.log(`restore ${route.root}: the session "${route.session}" is not running; the restore runs when it is attached`);
    wake?.();
  };

  const seal = (): void => {
    sealed = true;
    wake?.();
  };

  // While nothing is watched and more may come, the loop parks here instead of polling.
  const idle = (): Promise<void> => new Promise((resolve) => {
    wake = () => { wake = null; resolve(); };
  });

  const run = async (): Promise<void> => {
    while (!input.closing()) {
      if (watched.size === 0) {
        if (sealed) return;
        await idle();
        continue;
      }
      const retrying = [...watched.values()].some(entry => entry.heldSince !== null || entry.retry);
      const interrupt = new AbortController();
      wake = () => interrupt.abort();
      const changed = await (input.changed?.(retrying ? input.pollMs : undefined, interrupt.signal) ?? input.wait(input.pollMs));
      wake = null;
      if (!changed || input.closing()) return;
      const running = await input.sessionsRunning();
      // An unanswered read says nothing: every route stays watched for the next change.
      if (running === null) continue;
      for (const entry of [...watched.values()]) {
        if (input.closing()) return;
        const { route } = entry;
        if (running.get(route.session) !== true) continue;
        entry.retry = false;
        let outcome: RestoreAttachAttempt;
        try {
          outcome = await input.attempt(route);
        } catch (error) {
          input.log(`restore ${route.root}: ${error instanceof Error ? error.message : String(error)}`);
          outcome = 'done';
        }
        if (outcome === 'done') {
          watched.delete(route.root);
          input.onPending(route, null);
        } else if (outcome === 'retry') {
          entry.retry = true;
          entry.heldSince = null;
          delete entry.pending;
          input.onPending(route, null);
        } else if (outcome === 'not-running') {
          entry.heldSince = null;
          delete entry.pending;
          input.onPending(route, { reason: 'stopped', since: iso(input.now()) });
        } else {
          const at = input.now();
          if (entry.heldSince === null) entry.heldSince = at;
          const since = entry.pending?.reason === outcome.reason ? entry.pending.since : iso(at);
          const pending = { ...outcome, since };
          if (at - entry.heldSince >= input.loadBudgetMs) {
            watched.delete(route.root);
            input.onPending(route, { ...pending, reason: `${outcome.reason}-bound` });
            const why = outcome.detail ?? (outcome.reason === 'load' ? 'the load guard holds it' : 'a restore prerequisite is still unmet');
            input.log(`restore ${route.root}: pending (${why}; retry wait bound reached)`);
          } else {
            entry.pending = pending;
            input.onPending(route, pending);
          }
        }
      }
    }
  };

  return { add, seal, run, roots: () => [...watched.keys()] };
}

/** The production session read: one terminal-host session list, as name to running. */
export async function sessionsRunningMap(
  list: () => Promise<readonly { name: string; running: boolean }[] | null>,
): Promise<ReadonlyMap<string, boolean> | null> {
  const sessions = await list();
  if (sessions === null) return null;
  return new Map(sessions.map((session) => [session.name, session.running]));
}

/** A session socket is recreated with the host. A failed or partial list proves no change. */
export function restoreSocketGenerations(sessions: readonly HerdrSession[]): Map<string, string> {
  const reading = new Map<string, string>();
  for (const session of sessions) {
    if (!session.running || session.socketPath == null) continue;
    try {
      const socket = lstatSync(session.socketPath, { bigint: true });
      if (socket.isSocket()) reading.set(session.name, `${socket.dev}:${socket.ino}:${socket.birthtimeNs}`);
    } catch { /* a socket that is still starting will be read on the next pass */ }
  }
  return reading;
}

/** Preserve the last proven socket over host gaps. An initial reading is a baseline. */
export function changedRestoreSockets(prior: Map<string, string>, current: ReadonlyMap<string, string>): string[] {
  const restored: string[] = [];
  for (const [session, socket] of current) {
    const before = prior.get(session);
    if (before !== undefined && before !== socket) restored.push(session);
    prior.set(session, socket);
  }
  return restored;
}

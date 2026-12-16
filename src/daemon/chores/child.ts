import { createFallbackStats, fallbackCheck } from '../../diagnostics/fallback-stats.ts';
import { FALLBACK_HOUSEKEEPING_TURN_MS } from './fallback.ts';
import { setPriority } from 'node:os';
import { childPool, withChildPool } from '../../child-pool.ts';
import { paceStoreScan } from '../../file/scan-pacing.ts';
import { createChildSteps, traceChildStep, withChildRoot } from '../../diagnostics/child-steps.ts';
// The chores child's own loop: one process per group of roots, started by the machine daemon
// through a one-use token.
//
// The child owns its heartbeat and its pass cadence. It sends one heartbeat per daemon beat
// whether or not a pass is running, so a pass that is honestly slow stays alive while a pass
// that holds the process still is ended by the supervisor, never waited for.
//
// Every root has its own FIFO, holding at most one requested pass, and the child serves the
// roots round-robin: one slice per root in turn, yielding to the event loop between slices. A
// slice runs a pass, which may wait on the outside world; the next root's slice starts without
// waiting for it, so one root's slow read delays another root's chores by a slice and never the
// heartbeat. A pass that respects its slice budget is what keeps that promise; a pass that holds
// the event loop still is what the supervisor's missed-beat kill is for. Nothing here touches a
// socket: the child speaks one newline-framed JSON line per message on its standard streams and
// nothing else.
//
// The child leaves when its host asks it to and when its input ends — a daemon that died closes
// the pipe, so a child never outlives the daemon that started it.
import { markerCacheStats } from '../../send/fallback-events.ts';
import { eventLogSettingsFor } from '../../bus/log-settings.ts';
import type { ReminderProvider } from '../../reminder/provider.ts';
import type { ReminderSend, ReminderSpec } from '../../reminder/run.ts';
import { createFallbackPass } from './fallback.ts';
import { createPresencePass, type ChoresPresencePass } from './presence.ts';
import { createSidebarPass } from './sidebar.ts';
import type { ChoresWatch, ChoresWatchInput } from './watch.ts';
import { holdGitRoots } from '../../file/load.ts';
import type { WatchSources } from '../../commands/watch.ts';
import { runWatchdogSlice, watchdogState, type WatchdogSeat, type WatchdogState } from '../../seat-health/pass.ts';
import type { RestartReady } from '../../seat-health/restart.ts';
import {
  collectHeapCensus,
  sanitizeHeapTeamLabel,
  topChoresPhaseGrowth,
  type ChoresActivePhase,
  type ChoresPhaseGrowth,
  type ChoresPhaseName,
  type WatchSubstep,
} from '../heap-census.ts';
import {
  CHORES_FRAME_LIMIT,
  CHORES_FRAME_NOTICE_MS,
  parseChoresFrame,
  readHostMessage,
  type ChoresChildConfig,
  type ChoresChildMessage,
  type ChoresChildRoute,
  type ChoresMarkerCache,
  type ChoresPresenceProof,
  type ChoresPresenceReading,
} from './protocol.ts';

/** The bounded seam one root's pass runs under: the slice budget it may spend at a stretch, and
 *  the yield that lets the heartbeat out. */
export type ChoresSlices = {
  sliceMs: number;
  /** True once a stop is known: a pass must leave at its next slice boundary. */
  stopping(): boolean;
  /** Yields to the event loop; resolves false when the child is stopping. */
  yield(): Promise<boolean>;
};

/** One root's pass. Resolves with the notes the daemon's log should carry; a throw is reported
 *  as that root's failure and never stops the sibling roots in the same pass. */
export type ChoresPass = (input: {
  route: ChoresChildRoute;
  at: Date;
  slices: ChoresSlices;
}) => Promise<string[]>;

export type ServeChoresChildInput = {
  config: ChoresChildConfig;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  now?: () => Date;
  /** The real chores. The default is the fallback sweep this step moved here; the presence
   *  steps are the second set, and the sidebar display refresh is the third. A test injects its
   *  own to observe the budget and the notes. */
  pass?: ChoresPass;
  /** The sidebar display-agent TTL refresh pass. A test injects its own; when `pass` is
   *  injected alone to observe slice scheduling, this is skipped unless explicitly provided. */
  sidebar?: ChoresPass;
  /** The presence steps (activity, reconcile, publisher). A test injects its own. */
  presence?: ChoresPresencePass;
  /** The machine reminder's own seams: the list reader and the transport. A test injects its
   *  own so a scene drives the beat without a machine folder or a socket; production builds the
   *  reader from the token's hosted checkouts and the transport from the verified daemon
   *  sender, which proves the daemon this child runs under before every leg. */
  reminder?: { provider?: ReminderProvider; send?: ReminderSend };
  /** Builds the hosted watches a token's routes name. The default loads the production module
   *  only when a route carries a watch; a test injects its own to observe the frames. */
  watchFactory?: (input: ChoresWatchInput) => ChoresWatch;
  /** Test seam: the read sources the injected or real watches run over. */
  watchBase?: WatchSources;
  /** The seat-health watchdog. A test injects one. When the token asks for it and nothing is
   *  injected, the child builds the real one after its first heartbeat. */
  watchdog?: SeatHealthPorts;
  /** The marker cache whose counts ride the heartbeat. The default is this process's own, which
   *  is the cache the fallback sweep fills; a test injects a quiet reading so its scene never
   *  depends on another test's files. */
  markerCacheStats?: () => ChoresMarkerCache;
  /** Maximum heavy passes or bus publications in flight (default 2). */
  maxConcurrent?: number;
  /** Test seam for proof admission; production permits one sliced proof pass per hosted root. */
  maxPresenceConcurrent?: number;
  /** Cap on per-root exponential backoff after slow or failing passes (default 60_000 ms). */
  maxBackoffMs?: number;
  /** Ends the child on a terminate signal through the same stop path as a host frame, so the
   *  watches release their authority before the process leaves. The supervisor still forces a
   *  child that does not leave within its kill grace. The program entry sets this; a test does
   *  not, because a test process must not install handlers it cannot take back. */
  signals?: boolean;
};

/** Default nice level for background chores children so they yield CPU to interactive seats. */
export const CHORES_NICE_PRIORITY = 10;

/** Best-effort priority reduction for the chores child process. Never throws in restricted sandboxes. */
export function lowerChoresPriority(apply: (pid: number, priority: number) => void = setPriority): boolean {
  try {
    apply(0, CHORES_NICE_PRIORITY);
    return true;
  } catch {
    return false;
  }
}

/** One root's watchdog: the seats it sees, the restart it starts, and the lead message it sends.
 *  The restart's promise is not awaited by the slice. */
export type SeatHealthPorts = {
  /** Fresh caller-owned read snapshots, once before scheduling this tick's roots. */
  beginTick?(): void;
  seats(route: ChoresChildRoute): Promise<readonly WatchdogSeat[]>;
  restart(route: ChoresChildRoute, seat: string, args: readonly string[]): Promise<RestartReady | { kind: 'failed' }>;
  lead(route: ChoresChildRoute, text: string): void;
  /** The wait and the restart count. Absent, the release defaults apply. */
  limits?(route: ChoresChildRoute): { afterMs: number; autoRestart: number };
};

/** The chore the child's pass runs. The one implementation is the fallback sweep (`fallback.ts`);
 *  a test that injects a pass stands in for it, and the row still names what the child ran. */
const PASS_CHORE = 'fallback';

/** A positive whole number of milliseconds, or null. */
function readMillis(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null;
}

/** Whether a token's config is one this child can serve. A refusal names the field. */
export function choresConfigProblem(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'the token carries no configuration';
  const config = raw as Record<string, unknown>;
  if (config.version !== 1) return 'the token names an unknown format';
  if (typeof config.home !== 'string' || config.home === '') return 'the token names no home';
  if (readMillis(config.beatMs) === null) return 'the token names no heartbeat interval';
  if (readMillis(config.sliceMs) === null) return 'the token names no slice budget';
  if (typeof config.since !== 'string' || config.since === '') return 'the token names no start instant';
  const machine = config.machine;
  if (machine !== undefined) {
    if (!machine || typeof machine !== 'object' || Array.isArray(machine)) return 'the token names a malformed machine chore';
    const hygiene = (machine as Record<string, unknown>).diskHygiene;
    if (hygiene !== undefined && hygiene !== true) return 'the token names malformed disk hygiene';
    const reminders = (machine as Record<string, unknown>).reminders;
    if (!reminders || typeof reminders !== 'object' || Array.isArray(reminders)) return 'the token names a machine chore without its reminders';
    const enabled = (reminders as Record<string, unknown>).enabled;
    if (enabled !== undefined && typeof enabled !== 'boolean') return 'the token names malformed machine reminders';
    const hosted = (reminders as Record<string, unknown>).hosted;
    if (!Array.isArray(hosted) || hosted.some((root) => typeof root !== 'string' || root === '')) {
      return 'the token names reminders without their hosted checkouts';
    }
  }
  // A child may serve no routes when it carries the machine chores: the reminder's recipients
  // span roots, so its worker is the machine's, not one root's.
  if (!Array.isArray(config.routes)) return 'the token names no roots';
  if (config.routes.length === 0 && machine === undefined) return 'the token names no roots';
  for (const item of config.routes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return 'the token names a malformed root';
    const route = item as Record<string, unknown>;
    if (typeof route.root !== 'string' || route.root === '') return 'the token names a root without a folder';
    if (typeof route.team !== 'string') return 'the token names a root without a team';
    if (typeof route.session !== 'string') return 'the token names a root without a session';
    if (route.stateDir !== undefined && (typeof route.stateDir !== 'string' || route.stateDir === '')) {
      return 'the token names a root with a malformed state folder';
    }
    if (route.teamFile !== undefined && (route.teamFile === null || typeof route.teamFile !== 'object' || Array.isArray(route.teamFile))) {
      return 'the token names a malformed team file';
    }
    if (route.watch !== undefined) {
      if (route.watch === null || typeof route.watch !== 'object' || Array.isArray(route.watch)) {
        return 'the token names a malformed watch';
      }
      const watch = route.watch as Record<string, unknown>;
      if (typeof watch.teamFile !== 'string' || watch.teamFile === '') {
        return 'the token names a watch without a team file';
      }
      if (typeof watch.presence !== 'boolean') {
        return 'the token names a watch without a presence flag';
      }
    }
  }
  return null;
}

/**
 * Serves one token's configuration until a stop or the end of the input. Resolves with the exit
 * code the command reports; never throws for a peer that left or a frame it could not read.
 */
// Source: the 2026-12-15 incident hosted twelve roots. One fixed process-wide allowance of
// twelve read children covers scans, probes, recovery and sibling chores together; it is not
// multiplied by route count or by phase. Non-host children using the shared runner count too.
export const CHORES_READ_CHILD_LIMIT = 12;

export function serveChoresChild(input: ServeChoresChildInput): Promise<number> {
  // Two reader classes share the incident-derived allowance: long per-seat status waits may
  // use half, leaving the other half for scans, proof reads and notices with short deadlines.
  return withChildPool(childPool(CHORES_READ_CHILD_LIMIT, { longPollLimit: CHORES_READ_CHILD_LIMIT / 2 }),
    () => servePooledChoresChild(input));
}

async function servePooledChoresChild(input: ServeChoresChildInput): Promise<number> {
  const { config } = input;
  const now = input.now ?? (() => new Date());
  // This child reads the same roots every beat: git names each once, not once per read.
  const releaseGitRoots = holdGitRoots();
  const pass = input.pass ?? createFallbackPass(config);
  const sidebar = input.sidebar ?? (input.pass === undefined ? createSidebarPass(config) : null);
  const presence = input.presence ?? createPresencePass(config);
  const stdout = input.stdout;
  const stdin = input.stdin;

  let stopping = false;
  let draining = false;
  /** One requested pass per root, at the instant its beat asked for it: a root that falls behind
   *  misses beats rather than growing a backlog. */
  const pending = new Map<string, string>();
  /** The pass in flight per root: one at a time. A stop lets each reach its next slice boundary
   *  and leave; the supervisor's kill bound owns a pass that never reaches one. */
  const running = new Map<string, Promise<void>>();
  /** One presence pass in flight per root; a nudge that lands while one runs is dropped, exactly
   *  as the daemon skips a route whose previous pass is still running. */
  const presenceRuns = new Map<string, Promise<void>>();
  const presencePublications = new Map<string, Promise<void>>();
  const pendingPublications = new Map<string, { route: ChoresChildRoute; at: Date }>();
  const lastPresencePublicationNote = new Map<string, string>();
  /** Currently executing chores phases, keyed by phase + route, for opt-in heap census. */
  const activePhases = new Map<string, ChoresActivePhase>();
  /** In-flight phase delta trackers; any concurrent phase marks both sides overlapped so
   *  overlapping spans never pollute another phase's heapUsed/RSS delta attribution. */
  const activePhaseRuns = new Map<string, {
    phase: ChoresPhaseName;
    teamLabel: string | null;
    beforeHeap: number;
    beforeRss: number;
    overlapped: boolean;
  }>();
  /** Cumulative per-`(phase, root)` non-overlapping `heapUsed`/RSS deltas since child start (bounded to 256 buckets). */
  const phaseGrowth = new Map<string, ChoresPhaseGrowth>();
  const recordPhaseDelta = (
    phase: ChoresPhaseName,
    teamLabel: string | null,
    beforeHeap: number,
    beforeRss: number,
    overlapped: boolean,
  ): void => {
    const bucketKey = `${phase}:${teamLabel ?? ''}`;
    const existing = phaseGrowth.get(bucketKey);
    const at = now().toISOString();
    if (overlapped) {
      if (existing !== undefined) {
        existing.overlappingRuns = (existing.overlappingRuns ?? 0) + 1;
        existing.lastAt = at;
        return;
      }
      if (phaseGrowth.size >= 256) return;
      phaseGrowth.set(bucketKey, {
        phase,
        root: teamLabel,
        runs: 0,
        overlappingRuns: 1,
        heapUsedDeltaBytes: 0,
        rssDeltaBytes: 0,
        maxHeapDeltaBytes: 0,
        lastAt: at,
      });
      return;
    }
    const after = process.memoryUsage();
    const dHeap = Math.trunc(after.heapUsed - beforeHeap);
    const dRss = Math.trunc(after.rss - beforeRss);
    if (existing !== undefined) {
      existing.runs += 1;
      existing.heapUsedDeltaBytes += dHeap;
      existing.rssDeltaBytes += dRss;
      if (dHeap > existing.maxHeapDeltaBytes) existing.maxHeapDeltaBytes = dHeap;
      existing.lastAt = at;
      return;
    }
    if (phaseGrowth.size >= 256) return;
    phaseGrowth.set(bucketKey, {
      phase,
      root: teamLabel,
      runs: 1,
      overlappingRuns: 0,
      heapUsedDeltaBytes: dHeap,
      rssDeltaBytes: dRss,
      maxHeapDeltaBytes: Math.max(0, dHeap),
      lastAt: at,
    });
  };
  const beginPhase = (
    key: string,
    phase: ChoresPhaseName,
    team: string | null | undefined,
  ): void => {
    if (activePhaseRuns.has(key)) return;
    const teamLabel = sanitizeHeapTeamLabel(team);
    const overlapped = activePhaseRuns.size > 0;
    if (overlapped) {
      for (const runningPhase of activePhaseRuns.values()) runningPhase.overlapped = true;
    }
    const before = process.memoryUsage();
    activePhaseRuns.set(key, {
      phase,
      teamLabel,
      beforeHeap: before.heapUsed,
      beforeRss: before.rss,
      overlapped,
    });
    activePhases.set(key, {
      phase,
      root: teamLabel,
      startedAt: now().toISOString(),
    });
  };
  const endPhase = (key: string): void => {
    const run = activePhaseRuns.get(key);
    activePhaseRuns.delete(key);
    activePhases.delete(key);
    if (run === undefined) return;
    recordPhaseDelta(run.phase, run.teamLabel, run.beforeHeap, run.beforeRss, run.overlapped);
  };
  const setPhaseSubstep = (key: string, substep: WatchSubstep | null): void => {
    const active = activePhases.get(key);
    if (active === undefined) return;
    if (substep === null) delete active.substep;
    else active.substep = substep;
  };
  const withActivePhase = <T>(
    key: string,
    phase: ChoresPhaseName,
    team: string | null | undefined,
    fn: () => Promise<T>,
  ): Promise<T> => {
    beginPhase(key, phase, team);
    return fn().finally(() => {
      endPhase(key);
    });
  };
  /** Where the next round-robin turn starts. */
  let cursor = 0;
  let afterStop: (() => void) | null = null;
  const stopped = new Promise<void>((resolve) => {
    afterStop = resolve;
  });

  const lastFrameNotice = new Map<ChoresChildMessage['type'], number>();
  const write = (message: ChoresChildMessage): void => {
    try {
      let line = JSON.stringify(message);
      const bytes = Buffer.byteLength(line);
      if (bytes > CHORES_FRAME_LIMIT) {
        const at = performance.now();
        const last = lastFrameNotice.get(message.type);
        if (last !== undefined && at - last < CHORES_FRAME_NOTICE_MS) return;
        lastFrameNotice.set(message.type, at);
        line = JSON.stringify({ type: 'note', text: `dropped oversized child ${message.type} frame (${bytes} bytes)` });
      }
      stdout.write(`${line}\n`);
    } catch {
      // The host is gone; the input's own end settles this child.
    }
  };

  const diagnostics = createChildSteps((text) => write({ type: 'note', text }));
  const historyLogged = new Set<string>();
  for (const route of config.routes) {
    if (historyLogged.has(route.root)) continue;
    historyLogged.add(route.root);
    const history = eventLogSettingsFor(route.root, config.home, now());
    const unknown = history.unknown?.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 512) ?? null;
    write({ type: 'note', text: `bus history ${JSON.stringify({ root: route.root,
      signedHistory: history.signedHistory, level: history.signedHistoryLevel, unknown,
      policyHome: config.home,
    })}` });
  }
  const firstCycles = new Set(config.routes.filter((route) => route.watch !== undefined).map((route) => route.root));
  const firstPasses = new Set(config.routes.map((route) => route.root));
  const finishDiagnostics = (): void => {
    if (firstCycles.size === 0 && firstPasses.size === 0) diagnostics.stop();
  };
  finishDiagnostics();

  const slices: ChoresSlices = {
    sliceMs: config.sliceMs,
    stopping: () => stopping,
    yield: () => new Promise<boolean>((resolve) => {
      if (stopping) {
        resolve(false);
        return;
      }
      void paceStoreScan(config.sliceMs).then(() => resolve(!stopping));
    }),
  };

  /** The machine reminder beat this token carries, or null. Its list read — the entity record,
   *  the registry and every addressed team file — and each send walk run on this child's loop,
   *  never the daemon's; the beat is driven by the host's ticks, exactly as the daemon's own
   *  beat drove it. One tick at a time is not enforced here: the tick module skips a reminder
   *  whose earlier walk is still running, so a tick that lands mid-walk leaves it and the next
   *  tick notices whatever is still due. */
  let reminderBeat: (() => void) | null = null;
  /** The machine's CI-wait delivery (src/ci/wait.ts), on the same beat and the same send as the
   *  reminders: one notice per ended wait. One tick at a time; a beat that lands mid-tick skips. */
  let ciBeat: (() => void) | null = null;
  let diskHygiene: ReturnType<typeof import('./disk.ts')['createMachineDiskHygiene']> | null = null;
  let usageDigest: ReturnType<typeof import('./usage-digest.ts')['createMachineUsageDigest']> | null = null;
  if (config.machine?.diskHygiene === true) {
    const [{ createMachineDiskHygiene }, { createMachineUsageDigest }] = await Promise.all([
      import('./disk.ts'),
      import('./usage-digest.ts'),
    ]);
    diskHygiene = createMachineDiskHygiene({ home: config.home, now, note: text => write({ type: 'reminder-note', text }) });
    usageDigest = createMachineUsageDigest({ home: config.home, now, note: text => write({ type: 'reminder-note', text }) });
  }
  if (config.machine !== undefined && config.machine.reminders.enabled !== false) {
    // The reminder modules load only for a token that carries machine work: a per-root child's
    // cold start is unchanged, and the send command's own module is not paid for by children
    // that never send.
    const [{ realHost }, { sendDaemonDirect }, { createReminderProvider }, { reminderTick }] = await Promise.all([
      import('../../commands/send.ts'),
      import('../../reminder/direct-send.ts'),
      import('../../reminder/provider.ts'),
      import('../../reminder/run.ts'),
    ]);
    const hosted = config.machine.reminders.hosted;
    const provider = input.reminder?.provider ?? createReminderProvider({ home: config.home, hosted });
    // Every line the beat writes crosses as its own frame: stdout carries frames only, so the
    // run's words take the protocol, and the daemon logs each as the line it is.
    const note = (line: string): void => {
      for (const one of line.split('\n')) {
        const text = one.trimEnd();
        if (text !== '') write({ type: 'reminder-note', text });
      }
    };
    const send: ReminderSend = input.reminder?.send ?? ((context, request) =>
      sendDaemonDirect(context, request, { ...realHost, home: config.home }, { stdout: note, stderr: note }));
    reminderBeat = (): void => {
      let specs: readonly ReminderSpec[];
      try {
        specs = provider(note);
      } catch (error) {
        note(`reminders: the configured list could not be read — ${error instanceof Error ? error.message : String(error)}; nothing fires this beat`);
        return;
      }
      if (specs.length === 0) return;
      void withActivePhase('reminders', 'reminders', null, () =>
        reminderTick({ home: config.home, now: now(), specs, send, log: note }),
      ).catch((error: unknown) => {
        note(`reminders: the beat failed — ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    const [{ ciWaitTick }, { ciLaneBeat }, { githubAppRefreshBeat }] = await Promise.all([
      import('../../ci/wait.ts'),
      import('../../ci/lane-runtime.ts'),
      import('../../github-app/refresh.ts'),
    ]);
    let ciRunning = false;
    ciBeat = (): void => {
      if (ciRunning) return;
      ciRunning = true;
      void withActivePhase('ci', 'ci', null, () =>
        ciWaitTick({ home: config.home, now: now(), hosted, send, log: note })
          .then(() => ciLaneBeat({ home: config.home, now: now(), hosted, send, log: note }))
          .then(() => githubAppRefreshBeat({ home: config.home, now: now(), hosted, log: note })),
      )
        .catch((error: unknown) => {
          note(`ci waits: the beat failed — ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          ciRunning = false;
        });
    };
  }

  /** The next root whose pass may start: its own turn in round-robin order, with a pass
   *  requested and none in flight. */
  const eligible = (): ChoresChildRoute | undefined => {
    for (let step = 0; step < config.routes.length; step += 1) {
      const index = (cursor + step) % config.routes.length;
      const route = config.routes[index];
      if (route === undefined) continue;
      if (pending.has(route.root) && !running.has(route.root)) return route;
    }
    return undefined;
  };

  const maxConcurrent = Math.max(1, input.maxConcurrent ?? 2);
  // Source: the 2026-12-16 eleven-root caught-up run had millisecond proof bodies but ten-second
  // caller timeouts after silent rejection at the heavy-work cap. Proofs already yield and are
  // exclusive per root; admit all configured roots independently. Heavy publishers stay capped.
  const maxPresenceConcurrent = Math.max(1, input.maxPresenceConcurrent ?? config.routes.length);
  const maxBackoffMs = Math.max(config.beatMs, input.maxBackoffMs ?? 60_000);
  const passSlowStreak = new Map<string, number>();
  const passNextAllowedAt = new Map<string, number>();
  const presenceSlowStreak = new Map<string, number>();
  const presenceNextAllowedAt = new Map<string, number>();
  const recordBackoff = (
    root: string,
    slowOrFailed: boolean,
    streaks: Map<string, number>,
    nextAt: Map<string, number>,
  ): void => {
    if (!slowOrFailed) {
      streaks.delete(root);
      nextAt.delete(root);
      return;
    }
    const streak = Math.min((streaks.get(root) ?? 0) + 1, 4);
    streaks.set(root, streak);
    const delay = Math.min(config.beatMs * (1 << streak), maxBackoffMs);
    nextAt.set(root, now().getTime() + delay);
  };

  /** One root's slice: runs its pass, then reports it under that root alone, so a slow sibling
   *  never delays the report another root has already finished. */
  const runOne = (route: ChoresChildRoute, at: string): Promise<void> => (async (): Promise<void> => {
    const startedAt = now().getTime();
    const instant = new Date(at);
    let notes: string[];
    let failed = false;
    const fallbackStats = createFallbackStats(at, FALLBACK_HOUSEKEEPING_TURN_MS);
    const measuredSlices: ChoresSlices = { ...slices, stopping: () => {
      const stopped = slices.stopping(); fallbackCheck('stop', stopped); return stopped;
    } };
    try {
      notes = [...(await withActivePhase(`fallback:${route.root}`, 'fallback', route.team, () =>
        traceChildStep('fallback pass', () => fallbackStats.run(() => pass({ route, at: instant, slices: measuredSlices }))),
      ))];
      // Lead decision 2026-11-11 05:53Z: display labels are optional and must not spend the
      // hosted watch's first-cycle/start budget. The display pass itself is awaited/bounded.
      if (sidebar !== null && !slices.stopping() && !firstCycles.has(route.root)) {
        notes.push(...(await withActivePhase(`sidebar:${route.root}`, 'sidebar', route.team, () =>
          traceChildStep('sidebar pass', () => sidebar!({ route, at: instant, slices })),
        )));
      }
    } catch (error) {
      // One root's failure is that root's own: the sibling roots still run, and the daemon log
      // names this one through the note list.
      failed = true;
      const why = error instanceof Error ? error.message : String(error);
      notes = [`the pass failed: ${why}`];
    }
    // The row's own reading of this pass: what ran and how long it took on this child's clock.
    const ms = Math.max(0, now().getTime() - startedAt);
    recordBackoff(route.root, failed || ms >= config.beatMs, passSlowStreak, passNextAllowedAt);
    if (!stopping) {
      // Numeric diagnostics have their own bounded frame: a large refusal-note list must not
      // make the measurements disappear with an oversized pass frame.
      write({ type: 'fallback-stats', root: route.root, stats: fallbackStats.reading() });
      write({ type: 'pass', passes: [{ root: route.root, at, notes, chore: PASS_CHORE, ms }] });
      if (firstPasses.delete(route.root)) {
        diagnostics.complete(route.root);
        write({ type: 'note', text: `first chores pass completed: ${route.root}` });
        finishDiagnostics();
      }
    }
  })();

  const drainPublications = (): void => {
    const publish = presence.publish;
    if (stopping || publish === undefined) return;
    while (!stopping && presencePublications.size < maxConcurrent && pendingPublications.size > 0) {
      // An in-flight root may already have a dirty follow-up. Leave it queued, and use any
      // free slot for the oldest eligible sibling; only the selected entry is removed.
      let next: [string, { route: ChoresChildRoute; at: Date }] | undefined;
      for (const entry of pendingPublications) {
        if (presencePublications.has(entry[0])) continue;
        next = entry;
        break;
      }
      if (next === undefined) break;
      const [rootKey, item] = next;
      pendingPublications.delete(rootKey);
      const publication = (async (): Promise<void> => {
        if (!await slices.yield()) return;
        let published: string[];
        try {
          published = await withActivePhase(`presence-publish:${item.route.root}`, 'presence-publish', item.route.team, () =>
            publish(item.route, { at: item.at, slices }),
          );
        } catch (error) {
          published = [`the publish step failed: ${error instanceof Error ? error.message : String(error)}`];
        }
        const note = published.join(' / ');
        if (stopping || note === '' || lastPresencePublicationNote.get(item.route.root) === note) return;
        lastPresencePublicationNote.set(item.route.root, note);
        write({ type: 'note', text: `presence ${item.route.root}: ${note}` });
      })().finally(() => {
        presencePublications.delete(rootKey);
        drainPublications();
      });
      presencePublications.set(rootKey, publication);
    }
  };

  /** One presence nudge always answers admission. A duplicate cannot run the root twice, and
   *  a backed-off root names the exact retry instant instead of leaving a ten-second silence. */
  const runPresence = (message: { id: string; root: string; at: string; readings: ChoresPresenceReading[] }): void => {
    if (stopping) return;
    const at = new Date(message.at);
    if (Number.isNaN(at.getTime())) {
      write({
        type: 'presence-result',
        id: message.id,
        root: message.root,
        at: message.at,
        proofs: message.readings.map((reading) => ({ seat: reading.seat, miss: 'the presence nudge names no valid instant' })),
        notes: ['a presence nudge named no valid instant'],
        ms: null,
      });
      return;
    }
    const route = config.routes.find((item) => item.root === message.root);
    if (route === undefined) {
      write({
        type: 'presence-result',
        id: message.id,
        root: message.root,
        at: message.at,
        proofs: message.readings.map((reading) => ({ seat: reading.seat, miss: 'the chores child does not serve this root' })),
        notes: ['a presence nudge named a root this child does not serve'],
        ms: null,
      });
      return;
    }
    const nowMs = now().getTime();
    const nextAllowedAt = presenceNextAllowedAt.get(message.root) ?? 0;
    if (nowMs < nextAllowedAt) {
      write({ type: 'presence-deferred', id: message.id, root: message.root, reason: 'backoff',
        retryAt: new Date(nextAllowedAt).toISOString() });
      return;
    }
    if (presenceRuns.has(message.root) || presenceRuns.size >= maxPresenceConcurrent) {
      // One configured work slice is the earliest useful retry; the caller retains this wait.
      write({ type: 'presence-deferred', id: message.id, root: message.root, reason: 'busy',
        retryAt: new Date(nowMs + Math.max(1, config.sliceMs)).toISOString() });
      return;
    }
    const work = (async (): Promise<void> => {
      const startedAt = now().getTime();
      let proofs: ChoresPresenceProof[];
      let notes: string[];
      let presenceFailed = false;
      try {
        const outcome = await withActivePhase(`presence:${route.root}`, 'presence', route.team, () =>
          presence.run(route, { at, readings: message.readings, slices }),
        );
        proofs = outcome.proofs;
        notes = outcome.notes;
      } catch (error) {
        presenceFailed = true;
        // One root's presence failure is that root's own: the daemon still gets a proof row per
        // reading, and the log names the failure through the notes.
        const why = error instanceof Error ? error.message : String(error);
        proofs = message.readings.map((reading) => ({ seat: reading.seat, miss: `the presence pass failed: ${why}` }));
        notes = [`the presence pass failed: ${why}`];
      }
      const ms = Math.max(0, now().getTime() - startedAt);
      const slowThreshold = Math.max(1_000, Math.floor(config.beatMs / 2));
      recordBackoff(route.root, presenceFailed || ms >= slowThreshold, presenceSlowStreak, presenceNextAllowedAt);
      if (!stopping) {
        write({ type: 'presence-result', id: message.id, root: message.root, at: message.at, proofs, notes, ms });
        // The bus replay is independent of the wake proof. Its own in-flight slot guards the
        // publisher cursor while later presence nudges can still get fresh proof answers; a
        // bounded FIFO caps concurrent publications to `maxConcurrent` so all hosted roots never
        // stampede the bus logs simultaneously.
        // Source: the 2026-12-16 event-driven soak stranded the final canonical event when its
        // proof completed after an active publisher had captured its cursor. Keep one dirty
        // follow-up even while publishing; completion drains it without another external nudge.
        if (presence.publish !== undefined) {
          pendingPublications.set(route.root, { route, at });
          drainPublications();
        }
      }
    })();
    presenceRuns.set(message.root, work);
    void work.then(() => {
      presenceRuns.delete(message.root);
    });
  };

  /** Serves the requested passes, one slice per root in turn. It starts the next slice without
   *  awaiting the one in flight, so a pass waiting on the outside world does not hold the turn
   *  of the roots after it. */
  const drain = (): void => {
    if (draining || stopping) return;
    draining = true;
    void (async (): Promise<void> => {
      try {
        while (!stopping) {
          const route = running.size < maxConcurrent ? eligible() : undefined;
          if (route === undefined) {
            if (running.size === 0) break;
            await Promise.race([...running.values()]);
            continue;
          }
          const at = pending.get(route.root) ?? now().toISOString();
          pending.delete(route.root);
          cursor = (config.routes.indexOf(route) + 1) % config.routes.length;
          const work = withChildRoot(route.root, () => runOne(route, at));
          running.set(route.root, work);
          void work.then(() => {
            running.delete(route.root);
            drain();
          });
          await slices.yield();
        }
      } finally {
        draining = false;
      }
    })();
  };

  /** Asks for one pass per root that has none waiting, at this beat's instant. */
  const enqueue = (): void => {
    if (stopping) return;
    const nowMs = now().getTime();
    const at = new Date(nowMs).toISOString();
    for (const route of config.routes) {
      if (running.has(route.root) || pending.has(route.root)) continue;
      if (nowMs < (passNextAllowedAt.get(route.root) ?? 0)) continue;
      pending.set(route.root, at);
    }
    drain();
  };

  const heartbeat = (): void => {
    const memory = process.memoryUsage();
    // The child answers for itself: its own cumulative CPU time, in milliseconds, read from its
    // own process. The daemon needs no process query to know that a child which keeps beating is
    // making progress; it asks the process table only for one that has gone silent.
    const usage = process.cpuUsage();
    write({
      type: 'heartbeat',
      at: now().toISOString(),
      rssBytes: memory.rss,
      busy: running.size > 0 ? 'chores' : null,
      markerCache: (input.markerCacheStats ?? markerCacheStats)(),
      cpuMs: Math.round((usage.user + usage.system) / 1000),
    });
  };

  write({ type: 'ready', pid: process.pid, at: now().toISOString() });
  heartbeat();
  // The beat is armed before the watches load and build. Loading a watch module on a cold
  // process and building a watcher for every route take real time, and the daemon hears the
  // child only through this beat: armed after that work, the pipe would be silent through it and
  // the child would be judged on silence it did not choose. The timers are unref'd, so they never
  // hold the process open past its stop.
  const beatTimer = setInterval(heartbeat, config.beatMs);
  beatTimer.unref();
  const passTimer = setInterval(enqueue, config.beatMs);
  passTimer.unref();
  // The hosted watches this token asked for. The production module loads only when a route
  // carries one, so a child started before the watch isolation carries the chores alone. Every
  // state, pulse and fault answer crosses the same newline-framed pipe as the chores messages.
  let watch: ChoresWatch | null = null;
  if (config.routes.some((route) => route.watch !== undefined)) {
    const teamByRoot = new Map(config.routes.map((route) => [route.root, route.team]));
    const make = input.watchFactory ?? (await import('./watch.ts')).createChoresWatch;
    watch = make({
      routes: config.routes,
      log: (text) => write({ type: 'note', text }),
      report: (root, state) => write({ type: 'watch-state', root, state }),
      pulse: (root, at) => write({ type: 'watch-pulse', root, at: at.toISOString() }),
      cycle: (root, at) => {
        write({ type: 'watch-cycle', root, at: at.toISOString() });
        if (firstCycles.delete(root)) {
          diagnostics.complete(root);
          write({ type: 'note', text: `first-cycle completed: ${root}` });
          finishDiagnostics();
        }
      },
      passStart: (root) => beginPhase(`watch:${root}`, 'watch', teamByRoot.get(root)),
      passEnd: (root) => endPhase(`watch:${root}`),
      passSubstep: (root, substep) => setPhaseSubstep(`watch:${root}`, substep),
      faultResult: (root, outcome, why) => write({ type: 'watch-fault-result', root, outcome, why }),
      maxConcurrent,
      slowThresholdMs: config.beatMs,
      now,
      ...(input.watchBase === undefined ? {} : { base: input.watchBase }),
    });
  }

  const healthStates = new Map<string, WatchdogState>();
  const healthRuns = new Set<string>();
  const healthPending = new Set<string>();
  let healthCursor = 0;
  let health = input.watchdog ?? null;
  if (health === null && config.seatHealth === true) {
    try {
      const live = await import('../../seat-health/live.ts');
      health = live.liveSeatHealth(config);
    } catch (error) {
      write({ type: 'note', text: `seat health could not start: ${error instanceof Error ? error.message : 'the reader failed'}` });
    }
  }
  const eligibleHealth = (): ChoresChildRoute | undefined => {
    for (let step = 0; step < config.routes.length; step += 1) {
      const index = (healthCursor + step) % config.routes.length;
      const route = config.routes[index];
      if (route === undefined) continue;
      if (healthPending.has(route.root) && !healthRuns.has(route.root)) {
        healthCursor = (index + 1) % config.routes.length;
        return route;
      }
    }
    return undefined;
  };
  const drainHealth = (): void => {
    if (health === null || stopping) return;
    const ports = health;
    while (!stopping && healthRuns.size < maxConcurrent && healthPending.size > 0) {
      const route = eligibleHealth();
      if (route === undefined) break;
      healthPending.delete(route.root);
      healthRuns.add(route.root);
      void withActivePhase(`seat-health:${route.root}`, 'seat-health', route.team, async (): Promise<void> => {
        try {
          const seats = await ports.seats(route);
          let state = healthStates.get(route.root);
          if (state === undefined) {
            state = watchdogState();
            healthStates.set(route.root, state);
          }
          await runWatchdogSlice(state, {
            seats,
            now: now().getTime(),
            ...(ports.limits === undefined ? {} : { limits: ports.limits(route) }),
            restart: (seat, args) => ports.restart(route, seat, args),
            lead: (text) => ports.lead(route, text),
          });
        } catch (error) {
          write({ type: 'note', text: `seat health: ${error instanceof Error ? error.message : 'the slice failed'}` });
        } finally {
          healthRuns.delete(route.root);
          drainHealth();
        }
      });
    }
  };
  const enqueueHealth = (): void => {
    if (health === null || stopping) return;
    for (const route of config.routes) {
      if (healthRuns.has(route.root) || healthPending.has(route.root)) continue;
      healthPending.add(route.root);
    }
    drainHealth();
  };

  let buffer = '';
  let overflow = false;
  stdin.setEncoding('utf8');
  stdin.on('data', (chunk: string | Buffer) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (overflow) {
        overflow = false;
        continue;
      }
      if (line.trim() === '') continue;
      if (line.length > CHORES_FRAME_LIMIT) {
        write({ type: 'note', text: 'a host frame exceeded the frame limit and was dropped' });
        continue;
      }
      const parsed = parseChoresFrame(line);
      const message = parsed === null ? null : readHostMessage(parsed);
      if (message === null) {
        write({ type: 'note', text: 'a host frame was not a message this child understands' });
        continue;
      }
      if (message.type === 'tick') {
        enqueue();
        // The machine chores ride the same nudge: through a whole daemon stall the child was
        // never asked, and the tick after it is where the reminder notices what is still due.
        // The seat-health slice starts here and returns while a restart is still running.
        if (!stopping) {
          reminderBeat?.();
          ciBeat?.();
          void diskHygiene?.beat();
          void usageDigest?.beat();
          try {
            health?.beginTick?.();
            enqueueHealth();
          } catch (error) {
            write({ type: 'note', text: `seat health: ${error instanceof Error ? error.message : 'the tick could not be read'}` });
          }
        }
      } else if (message.type === 'presence') {
        withChildRoot(message.root, () => runPresence(message));
      } else if (message.type === 'watch-beat') {
        watch?.beat(message.root, new Date(message.at), message.presence);
      } else if (message.type === 'heap-census') {
        const heap = collectHeapCensus(now);
        write({
          type: 'heap-census-result',
          id: message.id,
          at: now().toISOString(),
          heap,
          activePhases: [...activePhases.values()],
          phaseGrowth: topChoresPhaseGrowth(phaseGrowth.values()),
        });
      } else if (message.type === 'watch-fault') {
        watch?.fault(message.root, message.why);
      } else {
        stopping = true;
        healthPending.clear();
        break;
      }
    }
    if (buffer.length > CHORES_FRAME_LIMIT) {
      buffer = '';
      overflow = true;
    }
    if (stopping) afterStop?.();
  });
  const finish = (): void => {
    stopping = true;
    afterStop?.();
  };
  stdin.on('end', finish);
  stdin.on('close', finish);
  // A terminate signal takes the same path as a host stop: every watch ends at its seam and
  // releases the epoch it holds before this process leaves. The supervisor's kill grace owns a
  // stop that does not finish; it signals exactly once and forces after the grace.
  if (input.signals === true) {
    process.once('SIGTERM', finish);
    process.once('SIGINT', finish);
  }

  await stopped;

  diagnostics.complete();
  diagnostics.stop();
  clearInterval(beatTimer);
  clearInterval(passTimer);
  const destroyable = stdin as unknown as { destroy?: () => void };
  if (typeof destroyable.destroy === 'function') destroyable.destroy();
  // A pass that is still running saw the same stop at its next slice boundary; the supervisor's
  // kill bound owns a pass that never reaches one. The watches stop beside them: each one ends
  // its run at the loop's own seam and releases the epoch it holds, so a stopping child leaves
  // no authority standing behind it.
  const stoppingWatch = watch === null
    ? Promise.resolve()
    : watch.stop('the daemon asked this child to stop');
  pendingPublications.clear();
  const inFlight = [...running.values(), ...presenceRuns.values(), ...presencePublications.values()];
  if (inFlight.length > 0) await Promise.allSettled(inFlight);
  await stoppingWatch;
  await diskHygiene?.close();
  await usageDigest?.close();
  write({ type: 'stopped', why: 'the daemon asked this child to stop' });
  releaseGitRoots();
  // exit: daemon.chores-ended
  return 0;
}

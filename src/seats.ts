// The life of each seat: its queue, its turns, its state, and what happens when it cannot go on.
// A seat is a record and a conversation; a process runs only while it answers something. This
// module never talks to a CLI directly.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, watch } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { seatAttachmentsDir } from './attachments.ts';
import type { CliAdapter, Launch, RunEvent } from './cli/adapter.ts';
import { EFFORTS } from './cli/efforts.ts';
import { ADAPTERS } from './cli/index.ts';
import { PROJECT_ORCHESTRATOR, RESERVED, type Config, type Recipe, type Role, type SeatConfig, type Team } from './config.ts';
import { DeadlineQueue, systemClock, type Clock } from './deadlines.ts';
import { UserError } from './errors.ts';
import { addWorktree, commonDir, isRepository, removeWorktree, uncommitted } from './git.ts';
import { clock, Health } from './health.ts';
import { modelLabOf } from './model-lab.ts';
import type { Paths } from './paths.ts';
import { PASSED, type Ended, type Run, type TurnActivity, type Turns } from './runner.ts';
import { unproved } from './doctor.ts';
import { KEYS } from './policy.ts';
import { which, processFacts } from './process.ts';
import { briefFor, skillsOf } from './roles.ts';
import { readKey, type Key, type KeyRef } from './secrets.ts';
import { isTerminalHookCli, useTerminalProbeFallback, type RunnerStateHook, type StateHookReport } from './state-hooks.ts';
import type { HubEvent } from './talky.ts';
import {
  JOIN_MS, type Launched, type Seen, type TerminalExitWatchHandle, type TerminalLaunchInfo, type Terminals,
} from './terminal.ts';
import { hash, shortId, type ContextReading, type ConversationBinding, type LimitRow, type MessageRow, type SeatRow, type SeatState, type Store, type TerminalHookRow, type TurnRow } from './store.ts';

/** Turns that run at once on this machine. The others wait in their queues. */
/** A turn that breaks is tried once more; the second break in a row makes the seat `failed`. */
const MAX_ERRORS = 2;
/** Retry delay for unremovable turn files, and legacy prune interval in opt-in fallback mode. */
const PRUNE_MS = 3_600_000;
const USAGE_MS = 60_000;
/** Targeted degraded probe cadence for live terminal seats lacking TalkyAI presence/tmux exit push events. */
export const TERMINAL_PROBE_MS = 60_000;
/** Shorter targeted probe cadence while a live terminal seat awaits safe idle for a pending restart. */
export const TERMINAL_PENDING_PROBE_MS = 5_000;
const ADOPT_PID_WAIT_MS = 1_000;
/** The default of `turn.silent`. */
export const SILENT_MS = KEYS['turn.silent'].fallback;
/** A limit whose reset time nobody knows is tried again after this long. */
export const RETRY_MS = 60 * 60_000;
const CUT_NOTE = 'Your last turn was cut before it ended. Check what was already done before you go on.\n\n';
const BRIEF_NOTE = 'Your role brief has changed since this conversation began. This one replaces the brief you started with:\n\n';
/** The states in which a seat cannot work until something changes. Each opens an episode. */
const TROUBLE: ReadonlySet<SeatState> = new Set(['blocked', 'out of quota', 'failed']);

export interface SeatStatus {
  seat: string;
  /** Optional human display name from `seats.<seat>.name`; omitted when absent. */
  name?: string;
  team: string;
  project: string | null;
  [PROJECT_ORCHESTRATOR.json]: string | null;
  machine: string;
  state: SeatState;
  since: number;
  reason: string | null;
  role: string;
  /** The recipe name from the team config; kept alongside `recipe` for compatibility. */
  lab: string;
  recipe: string;
  cli: string | null;
  model: string;
  modelLab: string | null;
  effort: string | null;
  context: ContextReading | null;
  waiting: number;
  turn: number | null;
  folder: string;
  bypass: boolean;
  /** The conversation began with a brief that has changed since. */
  oldBrief: boolean;
}

export interface ModelChoice {
  recipe: string;
  model: string;
  modelLab: string | null;
  cli: string;
  account: string;
  efforts: readonly string[];
  current: boolean;
  proved: boolean;
  supported: boolean;
  apply: 'next-turn' | 'restart-resume' | 'unsupported';
  history: 'resume' | 'none';
  restarts: boolean;
  reason: string | null;
}

export interface ModelChoices {
  seat: string;
  team: string;
  cli: string;
  current: {
    recipe: string;
    model: string;
    modelLab: string | null;
    effort: string | null;
  };
  efforts: readonly string[];
  effortLocked: boolean;
  activeTurn: boolean;
  choices: ModelChoice[];
}

export interface ModelChangeResult {
  seat: string;
  team: string;
  cli: string;
  from: { recipe: string; model: string; modelLab: string | null; effort: string | null };
  to: { recipe: string; model: string; modelLab: string | null; effort: string | null };
  apply: 'next-turn' | 'restart-resume';
  history: 'resume';
  restarts: boolean;
  pending: boolean;
}

interface Active {
  turn: TurnRow;
  run: Run;
  /** We stopped it, so a cut is not a fault of the CLI. */
  asked: boolean;
  wrongModel: string | null;
  settled: Promise<void>;
  /** Last observed output activity timestamp (clock epoch ms). */
  lastActivity: number;
  /** Last observed JSONL byte count (for missed-notification fallback checks). */
  lastBytes: number;
}

export type TerminalControl = {
  alive: Terminals['alive'];
  launch: (team: string, seat: string, launch: Launched) => TerminalLaunchInfo | void;
  stop: Terminals['stop'];
  see: Terminals['see'];
  panePid?: Terminals['panePid'];
  watchExit?: Terminals['watchExit'];
  close?: Terminals['close'];
};

export interface TerminalHookOutcome {
  accepted: boolean;
  deduplicated?: boolean;
  reason?: string;
  state?: SeatState;
  restarted?: boolean;
}

export interface SeatsOptions {
  config: Config;
  store: Store;
  turns: Turns;
  paths: Paths;
  readKey?: (ref: KeyRef, entity: string) => Promise<Key>;
  /** Null: no tmux, TalkyAI or hub here, and a terminal seat cannot run. */
  terminals?: TerminalControl | null;
  /** Injectable clock for deterministic tests (defaults to systemClock). */
  clock?: Clock;
  /** Restore legacy minute-tick behavior (disable per-item deadline scheduling). */
  legacyTick?: boolean;
  /** Explicit opt-in fallback keeping targeted 60s/5s terminal probes even when hooks are proven. */
  legacyTerminalProbe?: boolean;
  /** Targeted degraded probe interval for live terminal seats (default 60_000 ms). */
  terminalProbeMs?: number;
  /** Shorter targeted probe interval while a live terminal seat has a pending restart (default 5_000 ms). */
  terminalPendingProbeMs?: number;
}

const address = (team: string, seat: string): string => `${seat}@${team}`;

/** The same model, whatever date or context size the CLI adds to its name. */
export function sameModel(asked: string, reported: string): boolean {
  const plain = (name: string): string => name.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
  return plain(asked) === plain(reported);
}

function inputOf(messages: MessageRow[], note: string): string {
  return note + messages.map(({ id, sender, kind, at, text }) => {
    const source = kind === 'owner' ? 'Owner (TeamCLI delivers your final text to the owner inbox automatically. No reply command is needed.)' : sender;
    return `Message ${shortId(id)} from ${source}, ${new Date(at).toISOString()}:\n\n${text}\n`;
  }).join('\n---\n\n');
}

const until = (limit: LimitRow): string =>
  `${limit.resets === null ? 'reset time unknown' : `until ${clock(limit.resets)}`}: ${limit.reason}`;

export class Seats {
  readonly #config: Config;
  readonly #store: Store;
  readonly #turns: Turns;
  readonly #paths: Paths;
  readonly #health: Health;
  readonly #clock: Clock;
  readonly #deadlines: DeadlineQueue;
  readonly #legacyTick: boolean;
  readonly #legacyTerminalProbe: boolean;
  readonly #terminalProbeMs: number;
  readonly #terminalPendingProbeMs: number;
  readonly #readKey: (ref: KeyRef, entity: string) => Promise<Key>;
  readonly #active = new Map<string, Active>();
  readonly #launching = new Map<string, Promise<void>>();
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #readyQueue = new Set<string>();
  readonly #terminalLive = new Set<string>();
  readonly #terminalExitWatches = new Map<string, { turnId: number; handle: TerminalExitWatchHandle }>();
  readonly #terminalExitProven = new Map<string, number>();
  readonly #terminalJoined = new Map<string, number>();
  readonly #terminalJoinCheckBackoff = new Map<string, number>();
  readonly #terminals: TerminalControl | null;
  /** When each account's usage was last read after a turn. */
  readonly #usageRead = new Map<string, number>();
  /** When old records were last pruned in legacy minute-tick fallback mode. */
  #pruned = 0;
  /** Since when a terminal seat has had a message unread. */
  readonly #unread = new Map<string, number>();
  readonly #runnerHookSeq = new Map<number, number>();
  readonly #unsubActivity: () => void;
  readonly #unsubState: () => void;
  readonly #unsubRetention: () => void;
  #closed = false;

  /**
   * How TeamCLI's own notices travel: alarms, warnings, automatic answers. Without TalkyAI, only
   * to the seats of this machine; `post.ts` sends them through TalkyAI when it runs.
   */
  notify = (from: Team, to: string, text: string): void => {
    const [seat = '', name = ''] = to.split('@');
    const local = this.#config.localTeams().find((team) => team.name === name);
    if (local?.seats[seat] !== undefined) this.receive(local, seat, { sender: `${RESERVED}@${from.name}`, text, kind: 'notice' });
  };

  constructor(options: SeatsOptions) {
    this.#config = options.config;
    this.#store = options.store;
    this.#turns = options.turns;
    this.#paths = options.paths;
    this.#clock = options.clock ?? systemClock;
    this.#deadlines = new DeadlineQueue(this.#clock);
    this.#legacyTick = options.legacyTick === true;
    this.#legacyTerminalProbe = options.legacyTerminalProbe ?? useTerminalProbeFallback();
    this.#terminalProbeMs = options.terminalProbeMs ?? TERMINAL_PROBE_MS;
    this.#terminalPendingProbeMs = options.terminalPendingProbeMs ?? TERMINAL_PENDING_PROBE_MS;
    this.#readKey = options.readKey ?? readKey;
    this.#terminals = options.terminals ?? null;
    this.#health = new Health(options.config, options.store, (from, to, text) => this.notify(from, to, text));
    this.#unsubActivity = this.#turns.listenActivity((entry) => this.#onTurnActivity(entry));
    this.#unsubState = this.#turns.listenState((hook) => this.#onRunnerStateHook(hook));
    this.#unsubRetention = this.#store.listenRetention((expiresAt) => this.#onRetentionHint(expiresAt));
  }

  /** Sorted keys of armed per-item deadlines (for inspection and deterministic tests). */
  get pendingDeadlines(): string[] {
    return this.#deadlines.keys();
  }

  /** Number of underlying clock timers held by this scheduler (0 when idle). */
  get timerCount(): number {
    return this.#deadlines.timerCount;
  }

  /** Number of seats currently queued waiting for launch capacity. */
  get readyQueueSize(): number {
    return this.#readyQueue.size;
  }

  /** Takes up where the last daemon stopped: follows its turns, then starts what waits. */
  async open(): Promise<void> {
    for (const turn of this.#store.openTurns()) {
      if (this.#isTerminal(turn.team, turn.seat)) {
        // A terminal outlives the daemon; its record ends only when the terminal does.
        if (!this.#terminals?.alive(turn.team, turn.seat)) {
          this.#store.endTurn(turn.id, { outcome: 'cut', text: 'its terminal closed', tokens: 0, answered: false });
        } else {
          if (turn.pid === null && this.#terminals.panePid !== undefined) {
            const panePid = this.#terminals.panePid(turn.team, turn.seat);
            if (panePid !== null) {
              this.#store.turnProcess(turn.id, panePid, processFacts(panePid)?.start ?? '');
            }
          }
          const latest = this.#store.turn(turn.id) ?? turn;
          this.#attachTerminalExitWatch(turn.team, turn.seat, latest);
          const seatRow = this.#store.seat(turn.team, turn.seat);
          if (seatRow !== null && seatRow.state !== 'starting' && seatRow.state !== 'stopped' && seatRow.state !== 'failed') {
            this.#terminalJoined.set(address(turn.team, turn.seat), turn.id);
          }
        }
        continue;
      }
      const adapter = ADAPTERS[turn.cli];
      const on = (event: RunEvent): void => this.#on(turn, event);
      // A turn recorded a moment ago may not have its process id on disk yet.
      let run = adapter && this.#turns.adopt(turn, adapter, on);
      if (adapter && !run && this.#clock.now() - turn.began < 2000) {
        await this.#waitForPidFile(turn, ADOPT_PID_WAIT_MS);
        run = this.#turns.adopt(turn, adapter, on);
      }
      if (run) this.#track(turn, run, true);
      else this.#store.endTurn(turn.id, { outcome: 'cut', text: 'it never started', tokens: 0, answered: false });
    }
    const teams = this.#config.localTeams();
    for (const team of teams) {
      for (const seat of Object.keys(team.seats)) {
        const row = this.#store.addSeat(team.name, seat);
        const adoptedTerminal = this.#isTerminal(team.name, seat)
          && this.#terminals?.alive(team.name, seat) === true
          && this.#terminalTurn(team.name, seat) !== null;
        const lost = (row.state === 'working' || row.state === 'starting')
          && !this.#active.has(address(team.name, seat))
          && !adoptedTerminal;
        if (lost) this.#ready(team.name, seat);
        // The last daemon may have stopped before it told anyone.
        if (TROUBLE.has(row.state) && this.#store.episode(team.name, seat) === null) this.#trouble(team.name, seat);
      }
    }
    const now = this.#clock.now();
    if (this.#legacyTick) {
      this.tick(now);
      return;
    }
    // Check adopted turns that may already have crossed turn.silent while the daemon was down.
    for (const active of this.#active.values()) {
      const team = teams.find((one) => one.name === active.turn.team);
      if (team !== undefined) {
        this.#silence(team, active, now);
        this.#scheduleSilenceFor(active);
      }
    }
    this.#expireLimits(now, teams, true);
    this.#rebuildReadyQueue(teams);
    void this.#watch(now).catch((error: Error) => console.error(error));
    this.#onRetentionDue(now, teams);
  }

  /** Starts nothing more. The turns that run go on without us. */
  close(): void {
    this.#closed = true;
    this.#deadlines.close();
    this.#readyQueue.clear();
    this.#terminalLive.clear();
    for (const entry of this.#terminalExitWatches.values()) entry.handle.close();
    this.#terminalExitWatches.clear();
    this.#terminalExitProven.clear();
    this.#terminalJoined.clear();
    this.#terminalJoinCheckBackoff.clear();
    this.#unsubActivity();
    this.#unsubState();
    this.#unsubRetention();
    this.#runnerHookSeq.clear();
  }

  /**
   * Re-evaluates silence deadlines, quota/fallback choices, ready queues, live terminals, and
   * retention deadlines after a config, policy, recipe, or proof change.
   */
  reconcileConfig(): void {
    if (this.#closed) return;
    let teams: Team[];
    try {
      teams = this.#config.localTeams();
    } catch (error) {
      console.error(error);
      return;
    }
    const now = this.#clock.now();
    const liveKeys = new Set<string>();
    for (const team of teams) {
      for (const seat of Object.values(team.seats)) {
        liveKeys.add(address(team.name, seat.name));
        this.#store.addSeat(team.name, seat.name);
      }
    }
    for (const [key, active] of this.#active) {
      const team = teams.find((one) => one.name === active.turn.team);
      if (team !== undefined) {
        this.#silence(team, active, now);
        this.#scheduleSilenceFor(active);
      } else {
        this.#deadlines.cancel(`silence:${key}`);
      }
    }
    this.#reconsiderQuotaSeats(teams, new Set());
    this.#scheduleLimits();
    this.#rebuildReadyQueue(teams);
    for (const key of [...this.#terminalLive]) {
      if (!liveKeys.has(key)) {
        const [seat = '', team = ''] = key.split('@');
        this.#clearTerminalDeadlines(team, seat);
      }
    }
    if (this.#terminals !== null) {
      void this.#watch(now).catch((error: Error) => console.error(error));
    }
    this.#scheduleRetention(teams);
  }

  /**
   * Handles TalkyAI `/v0/events` push notifications relevant to terminal seats (`ready`, `message`,
   * `read`). Arms or cancels unread deadlines immediately and reconciles live terminals on reconnect.
   */
  onHubEvent(event: HubEvent): void {
    if (this.#closed || this.#terminals === null) return;
    const now = this.#clock.now();
    if (event.type === 'ready') {
      void this.#watch(now).catch((error: Error) => console.error(error));
      return;
    }
    const [seatName = '', teamName = ''] = event.seat.split('@');
    if (seatName === '' || teamName === '' || !this.#isTerminal(teamName, seatName)) return;
    const team = this.#teamOrNull(teamName);
    if (team === null) return;
    const row = this.#store.seat(teamName, seatName);
    if (row === null || row.state === 'stopped' || row.state === 'failed' || row.state === 'out of quota') return;
    const key = address(teamName, seatName);
    if (event.type === 'message') {
      if (!this.#unread.has(key)) this.#unread.set(key, now);
      this.#scheduleTerminalDeadlines(team, seatName, row, null, now);
      void this.#checkTerminal(teamName, seatName, now).catch((error: Error) => console.error(error));
      return;
    }
    if (event.type === 'read') {
      if (event.unread === 0) {
        this.#unread.delete(key);
        this.#deadlines.cancel(`term-unread:${key}`);
        this.#store.closeEpisode(teamName, seatName, true);
      } else {
        if (!this.#unread.has(key)) this.#unread.set(key, now);
        this.#scheduleTerminalDeadlines(team, seatName, row, null, now);
      }
    }
  }

  /**
   * Runs one full reconciliation sweep at `now`. Used by the explicit opt-in legacy minute-tick
   * fallback (`TEAM_DAEMON_TICK=1` / `TEAM_POLL_FALLBACK=1`) and manual test assertions.
   */
  tick(now = this.#clock.now()): void {
    if (this.#closed) return;
    const teams = this.#config.localTeams();
    // Silence first: a turn this tick starts has not had its chance to speak.
    for (const team of teams) {
      for (const seat of Object.keys(team.seats)) {
        const active = this.#active.get(address(team.name, seat));
        if (active !== undefined) this.#silence(team, active, now);
      }
    }
    this.#expireLimits(now, teams, true);
    this.#pumpAll(teams);
    void this.#watch(now).catch((error: Error) => console.error(error));
    if (this.#legacyTick) {
      if (now - this.#pruned >= PRUNE_MS) {
        this.#pruned = now;
        this.#prune(teams, now);
      }
    } else if (now - this.#pruned >= PRUNE_MS) {
      this.#pruned = now;
      this.#onRetentionDue(now, teams);
    }
  }

  /** Watches for a freshly launched turn's `.pid` file up to `timeoutMs` instead of blindly sleeping. */
  async #waitForPidFile(turn: TurnRow, timeoutMs: number): Promise<void> {
    const pidFile = this.#turns.file(turn, 'pid');
    const dir = dirname(pidFile);
    const hasPid = (): boolean => {
      try {
        const text = readFileSync(pidFile, 'utf8');
        if (!text.endsWith('\n')) return false;
        const pid = Number(text);
        return Number.isInteger(pid) && pid > 1;
      } catch {
        return false;
      }
    };
    if (hasPid()) return;
    await new Promise<void>((resolveWait) => {
      let settled = false;
      let watcher: ReturnType<typeof watch> | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this.#clock.clearTimeout(timer);
        if (watcher !== null) {
          try { watcher.close(); } catch { /* already closed */ }
          watcher = null;
        }
        resolveWait();
      };
      const timer = this.#clock.setTimeout(done, timeoutMs);
      if (existsSync(dir)) {
        try {
          watcher = watch(dir, { persistent: false }, (_event, filename) => {
            if (filename === null || String(filename) === `${turn.id}.pid`) {
              if (hasPid()) done();
            }
          });
          watcher.on('error', () => {
            if (watcher !== null) {
              try { watcher.close(); } catch { /* ignore */ }
              watcher = null;
            }
          });
        } catch {
          watcher = null;
        }
      }
      if (hasPid()) done();
    });
  }

  #scheduleLimits(): void {
    if (this.#closed || this.#legacyTick) return;
    const limits = this.#store.limits();
    if (limits.length === 0) {
      this.#deadlines.cancel('limits');
      return;
    }
    const earliest = Math.min(...limits.map((limit) => (limit.resets !== null ? limit.resets : limit.since + RETRY_MS)));
    this.#deadlines.set('limits', earliest, (now) => this.#expireLimits(now));
  }

  #expireLimits(now: number, teams = this.#config.localTeams(), forceReconsider = false): void {
    if (this.#closed) return;
    const reset = new Set<string>();
    let expiredAny = false;
    for (const limit of this.#store.limits()) {
      if (limit.resets === null ? limit.since + RETRY_MS > now : limit.resets > now) continue;
      this.#store.clearLimit(limit.account);
      expiredAny = true;
      if (limit.resets !== null) reset.add(limit.account);
    }
    if (expiredAny || forceReconsider) {
      this.#reconsiderQuotaSeats(teams, reset);
    }
    this.#scheduleLimits();
  }

  #reconsiderQuotaSeats(teams: Team[], reset: ReadonlySet<string>): void {
    for (const team of teams) {
      for (const seat of Object.values(team.seats)) {
        if (this.#store.seat(team.name, seat.name)?.state === 'out of quota') {
          const account = this.#account(team, seat);
          if (account !== null && this.#store.limit(account) === null) {
            // A retry in the dark keeps the episode open, so a limit met again is not a new alarm.
            if (reset.has(account) || this.#store.waiting(team.name, seat.name).length === 0) {
              this.#store.closeEpisode(team.name, seat.name);
            }
            this.#ready(team.name, seat.name);
          } else {
            this.#trouble(team.name, seat.name); // another lab may have room by now
          }
        }
      }
    }
  }

  #nextRetentionAt(teams: Team[]): number | null {
    let earliest = this.#store.nextRecordExpiry();
    for (const team of teams) {
      const oldestEnded = this.#store.oldestEndedTurn(team.name);
      if (oldestEnded === null) continue;
      const expiresAt = oldestEnded + this.#config.policy(team, null, 'keep.turns').value + 1;
      if (earliest === null || expiresAt < earliest) earliest = expiresAt;
    }
    return earliest;
  }

  #scheduleRetention(teams = this.#config.localTeams(), retryDelayMs?: number): void {
    if (this.#closed || this.#legacyTick) return;
    let nextAt = this.#nextRetentionAt(teams);
    if (nextAt === null) {
      this.#deadlines.cancel('retention');
      return;
    }
    if (retryDelayMs !== undefined) {
      const floor = this.#clock.now() + retryDelayMs;
      if (nextAt < floor) nextAt = floor;
    }
    this.#deadlines.set('retention', nextAt, (now) => this.#onRetentionDue(now));
  }

  #onRetentionHint(expiresAt: number): void {
    if (this.#closed || this.#legacyTick) return;
    const current = this.#deadlines.at('retention');
    if (current === null || expiresAt < current) {
      this.#deadlines.set('retention', expiresAt, (now) => this.#onRetentionDue(now));
    }
  }

  #onRetentionDue(now: number, teams = this.#config.localTeams()): void {
    if (this.#closed) return;
    const { skipped } = this.#prune(teams, now);
    this.#scheduleRetention(teams, skipped ? PRUNE_MS : undefined);
  }

  /** Turn logs older than `keep.turns` go, with their files; old events and episodes too. */
  #prune(teams: Team[], now: number): { skipped: boolean } {
    let skipped = false;
    for (const team of teams) {
      this.#store.pruneTurns(team.name, now - this.#config.policy(team, null, 'keep.turns').value, (turn) => {
        try {
          for (const kind of ['in', 'jsonl', 'err', 'pid'] as const) rmSync(this.#turns.file(turn, kind), { force: true });
          return true;
        } catch {
          skipped = true;
          return false;
        }
      });
    }
    this.#store.pruneRecords(now);
    return { skipped };
  }

  // Commands

  up(team: Team, only?: string): void {
    for (const seat of only === undefined ? Object.keys(team.seats) : [this.#seat(team, only).name]) {
      const row = this.#store.addSeat(team.name, seat);
      if (row.state !== 'stopped') continue;
      if (this.#active.has(address(team.name, seat))) this.#store.setState(team.name, seat, 'working');
      else this.#ready(team.name, seat);
    }
  }

  /** The running turn may finish, unless `now`. Messages and the conversation are kept. */
  async down(team: Team, only: string | undefined, now: boolean): Promise<void> {
    const seats = only === undefined ? Object.keys(team.seats) : [this.#seat(team, only).name];
    await Promise.all(seats.map((seat) => this.#alone(team.name, seat, async () => {
      this.#store.addSeat(team.name, seat);
      this.#readyQueue.delete(address(team.name, seat));
      const busy = this.#active.has(address(team.name, seat)) && !now;
      this.#store.setState(team.name, seat, 'stopped', busy ? 'its last turn is ending' : null);
      this.#store.closeEpisode(team.name, seat);
      if (now) this.#store.closeEpisode(team.name, seat, true);
      // A terminal cannot say whether its turn is over: it closes now, and its conversation goes on later.
      if (now || this.#isTerminal(team.name, seat)) {
        if (this.#isTerminal(team.name, seat) && this.#store.seat(team.name, seat)?.pending === 'restart') {
          this.#store.setPending(team.name, seat, null);
        }
        await this.#halt(team.name, seat);
      }
    })));
  }

  async add(team: Team, seat: { name: string; role: string; lab: string; effort?: string; worktree?: string }): Promise<Team> {
    const why = unproved(this.#store, team.entity, seat.lab, this.#config.recipe(team.entity, seat.lab));
    if (why !== null) throw new UserError(`${address(team.name, seat.name)}: ${why}`);
    return this.#alone(team.name, seat.name, async () => {
      const role = this.#config.role(team.entity, seat.role);
      const own = seat.worktree ?? (role.write.includes('worktree') && await isRepository(team.root) ? seat.name : undefined);
      const changed = this.#config.addSeat(team, { ...seat, ...(own ? { worktree: own } : {}) });
      if (own !== undefined) {
        try {
          await addWorktree(team.root, this.#worktree(team, own), `${team.name}/${own}`);
        } catch (error) {
          this.#config.removeSeat(changed, seat.name);
          throw error;
        }
      }
      this.#store.addSeat(team.name, seat.name);
      this.up(changed, seat.name);
      return changed;
    });
  }

  /** Returns the worktree that was kept, if it holds changes. */
  async remove(team: Team, name: string, successor?: string): Promise<{ kept: string | null }> {
    // Serialize removals per roster, then wait for the seat. The empty name cannot name a seat.
    return this.#alone(team.name, '', () => this.#alone(team.name, name, async () => {
      const current = this.#config.team(team.name);
      const seat = this.#seat(current, name);
      if (this.#config.entity(current.entity).coordinator === address(team.name, name)) {
        throw new UserError('name another entity coordinator before removing this seat');
      }
      if (successor !== undefined) {
        if (name !== current.lead) throw new UserError(`${name} is not the lead of ${team.name}`);
        if (successor.endsWith('@' + team.name)) successor = successor.slice(0, -team.name.length - 1);
        if (name === successor || !Object.hasOwn(current.seats, successor)) throw new UserError('the successor must be another seat of this team');
      } else if (name === current.lead) {
        throw new UserError(`${name} is the lead of ${team.name}`, 'name another seat with --successor');
      }
      const previous = this.#store.addSeat(team.name, name);
      const dialog = seat.runner === 'terminal' && previous.state === 'blocked' && this.#terminalTurn(team.name, name) !== null;
      // Reset times live on the account. Preserve the one behind the seat's reason before draining.
      const account = previous.state === 'out of quota' ? this.#account(current, seat) : null;
      const resets = account === null ? null : this.#store.limit(account)?.resets;
      this.#store.setState(team.name, name, 'stopped');
      let changed: Team;
      try {
        await this.#halt(team.name, name);
        changed = this.#config.removeSeat(current, name, successor);
      } catch (error) {
        // The successor may have disappeared while the turn drained. Resume unfinished work.
        if (['working', 'starting', 'idle'].includes(previous.state)) this.#ready(team.name, name);
        else if (dialog && !this.#terminals?.alive(team.name, name)) this.#terminalClosed(team.name, name);
        else this.#store.setState(team.name, name, previous.state, previous.reason, resets);
        throw error;
      }
      this.#readyQueue.delete(address(team.name, name));
      this.#clearTerminalDeadlines(team.name, name);
      this.#store.removeSeat(team.name, name);
      const shared = Object.values(changed.seats).some((other) => other.worktree === seat.worktree);
      if (seat.worktree === undefined || shared) return { kept: null };
      const path = this.#worktree(team, seat.worktree);
      return { kept: await removeWorktree(team.root, path) ? null : path };
    }));
  }

  /**
   * With its current settings, which every turn reads anew. A running turn ends first, unless
   * `now`. A seat out of quota tries its account again at once: someone may know it has room.
   */
  async restart(team: Team, name: string, options: { fresh: boolean; now: boolean }): Promise<{ when: 'now' | 'after its turn' }> {
    const seat = this.#seat(team, name);
    this.#config.resolve(team, seat);
    return this.#alone(team.name, name, async () => {
      const row = this.#store.addSeat(team.name, name);
      if (this.#active.has(address(team.name, name)) && !options.now) {
        this.#store.setPending(team.name, name, options.fresh ? 'fresh' : 'restart');
        if (row.state === 'stopped') this.#store.setState(team.name, name, 'working');
        return { when: 'after its turn' };
      }
      this.#store.setState(team.name, name, 'stopped');
      await this.#halt(team.name, name);
      this.#store.closeEpisode(team.name, name);
      this.#store.closeEpisode(team.name, name, true);
      const account = row.state === 'out of quota' ? this.#account(team, seat) : null;
      if (account !== null) {
        this.#store.clearLimit(account);
        this.#scheduleLimits();
      }
      this.#renew(team.name, name, options.fresh);
      if (account !== null) this.#reconsiderQuotaSeats(this.#config.localTeams(), new Set([account]));
      return { when: 'now' };
    });
  }

  /** Moves a seat to another lab: the one named, else the first of the team's list with room. */
  async swap(team: Team, name: string, to?: string): Promise<{ from: string; to: string }> {
    const seat = this.#seat(team, name);
    const lab = to ?? this.#nextLab(team, seat, 'idle');
    if (lab === undefined) throw new UserError(`${team.name} lists no other lab with room for ${name}`, 'name one with --lab');
    if (lab === seat.lab) throw new UserError(`${address(team.name, name)} is already on ${lab}`);
    const { recipe } = this.#config.resolve(team, { ...seat, lab });
    const limit = this.#store.limit(recipe.account);
    if (limit !== null) throw new UserError(`${lab} is out of quota, ${until(limit)}`, 'name another lab');
    const why = unproved(this.#store, team.entity, lab, recipe);
    if (why !== null) throw new UserError(`${address(team.name, name)}: ${why}`);
    return this.#alone(team.name, name, async () => {
      this.#store.addSeat(team.name, name);
      this.#store.setState(team.name, name, 'stopped');
      await this.#halt(team.name, name);
      this.#store.closeEpisode(team.name, name);
      this.#store.closeEpisode(team.name, name, true);
      await this.#move(team, seat, lab);
      return { from: seat.lab, to: lab };
    });
  }

  /** Configured model and effort choices for one seat, scoped to its CLI and account/endpoint. */
  modelChoices(team: Team, name: string): ModelChoices {
    const currentTeam = this.#config.team(team.name);
    const seat = this.#seat(currentTeam, name);
    const { recipe: current, effort: currentEffort } = this.#config.resolve(currentTeam, seat);
    const efforts = EFFORTS[current.cli] ?? [];
    const row = this.#store.addSeat(currentTeam.name, name);
    const activeTurn = this.#active.has(address(currentTeam.name, name)) || this.#launching.has(address(currentTeam.name, name))
      || (seat.runner === 'terminal' && (row.state === 'working' || row.state === 'starting' || row.state === 'blocked'));
    const candidates = this.#compatibleRecipes(currentTeam, seat, current);

    // Deduplicate by model id, preferring the seat's current recipe when multiple share a model.
    const byModel = new Map<string, Recipe>();
    for (const candidate of candidates) {
      const existing = byModel.get(candidate.model);
      if (existing === undefined || candidate.lab === current.lab) byModel.set(candidate.model, candidate);
    }

    const choices: ModelChoice[] = [...byModel.values()].map((candidate) => {
      const isCurrent = candidate.lab === current.lab;
      const proofError = isCurrent ? null : unproved(this.#store, currentTeam.entity, candidate.lab, candidate);
      const proved = proofError === null;
      const transition = this.#modelTransition(seat, current.cli, row.conversation !== null, !isCurrent, row.state);
      return {
        recipe: candidate.lab,
        model: candidate.model,
        modelLab: modelLabOf(candidate.model),
        cli: candidate.cli,
        account: candidate.account,
        efforts,
        current: isCurrent,
        proved,
        supported: transition.supported && proved,
        apply: transition.apply,
        history: transition.history,
        restarts: transition.restarts,
        reason: transition.reason ?? proofError,
      };
    });

    return {
      seat: name,
      team: currentTeam.name,
      cli: current.cli,
      current: {
        recipe: current.lab,
        model: current.model,
        modelLab: modelLabOf(current.model),
        effort: currentEffort ?? null,
      },
      efforts,
      effortLocked: currentTeam.locked.includes('effort'),
      activeTurn,
      choices,
    };
  }

  /**
   * Changes a seat's configured model (and optional effort) atomically in its team YAML without
   * interrupting an active turn. Applies at the next launch, preserving history where supported.
   */
  async setModel(team: Team, name: string, wanted: string, effort?: string): Promise<ModelChangeResult> {
    return this.#alone(team.name, name, async () => {
      const currentTeam = this.#config.team(team.name);
      const seat = this.#seat(currentTeam, name);
      const { recipe: current, effort: currentEffort } = this.#config.resolve(currentTeam, seat);
      const efforts = EFFORTS[current.cli] ?? [];
      if (effort !== undefined) {
        if (currentTeam.locked.includes('effort')) throw new UserError(`effort is locked by ${currentTeam.entity}`);
        if (!efforts.includes(effort)) throw new UserError(`"${effort}" is not an effort of ${current.cli} (${efforts.join(', ')})`);
      }

      const target = this.#resolveModelTarget(currentTeam, seat, current, wanted);
      if (target.lab !== current.lab) {
        const why = unproved(this.#store, currentTeam.entity, target.lab, target);
        if (why !== null) throw new UserError(`${address(currentTeam.name, name)}: ${why}`);
      }

      const row = this.#store.addSeat(currentTeam.name, name);
      const nextEffort = effort ?? currentEffort ?? null;
      const changesConfig = target.lab !== current.lab || nextEffort !== (currentEffort ?? null);
      const transition = this.#modelTransition(seat, current.cli, row.conversation !== null, changesConfig, row.state);
      if (!transition.supported || transition.apply === 'unsupported') {
        throw new UserError(
          transition.reason ?? 'this CLI cannot change model or effort while resuming',
          seat.runner === 'terminal' ? undefined : `run: team restart ${address(currentTeam.name, name)} --fresh`,
        );
      }

      let restarts = transition.restarts;
      let pending = false;

      if (!changesConfig) {
        restarts = false;
        pending = row.pending !== null;
      } else {
        this.#config.setSeatModel(currentTeam, name, target.lab, effort);
        if (seat.runner === 'terminal') {
          const outcome = await this.#applyTerminalModelChange(currentTeam.name, name, row);
          restarts = outcome.restarts;
          pending = outcome.pending;
        } else {
          pending = this.#active.has(address(currentTeam.name, name)) || this.#launching.has(address(currentTeam.name, name));
        }
      }

      const result: ModelChangeResult = {
        seat: name,
        team: currentTeam.name,
        cli: current.cli,
        from: { recipe: current.lab, model: current.model, modelLab: modelLabOf(current.model), effort: currentEffort ?? null },
        to: { recipe: target.lab, model: target.model, modelLab: modelLabOf(target.model), effort: nextEffort },
        apply: transition.apply,
        history: 'resume',
        restarts,
        pending,
      };
      if (changesConfig) {
        this.#store.event('seat.model', currentTeam.name, name, {
          from: result.from, to: result.to, apply: result.apply, restarts: result.restarts, pending: result.pending,
        });
      }
      return result;
    });
  }

  /** Puts a message in a seat's queue straight away, and says what becomes of it now. */
  send(team: Team, name: string, sender: string, text: string): { id: string; word: string } {
    const { id } = this.receive(team, name, { sender, text });
    return { id, word: this.word(team.name, name, id) };
  }

  /**
   * Queues a message for a seat of this machine, and starts what can start. A message seen before,
   * by its id, is not queued twice. The event says `queued` or `held`; `started` comes with its turn.
   */
  receive(team: Team, name: string, message: {
    id?: string; sender: string; text: string; at?: number; kind?: MessageRow['kind']; task?: boolean; replyTo?: string | null;
  }): { id: string; fresh: boolean } {
    this.#seat(team, name);
    const row = this.#store.addSeat(team.name, name);
    const queued = this.#store.enqueue({ ...message, team: team.name, seat: name });
    if (!queued.fresh) return queued;
    this.#store.event('message', team.name, name, { message: queued.id, word: this.word(team.name, name, queued.id) });
    // A seat out of quota with nothing to do stays on its lab; with work, it may move now.
    if (row.state === 'out of quota') this.#trouble(team.name, name);
    this.#pump(team.name, name);
    return queued;
  }

  /** A recipe's key, read as a turn would read it. */
  key(ref: KeyRef, entity: string): Promise<Key> {
    return this.#readKey(ref, entity);
  }

  /** What the sender is told about one message: `started`, `queued`, or `held: <reason>`. */
  word(team: string, seat: string, id: string): string {
    const message = this.#store.message(id);
    if (message?.turn != null || message?.done === 1) return 'started';
    const row = this.#store.seat(team, seat);
    if (row === null) return 'held: the seat is gone';
    if (row.state === 'idle' || row.state === 'working' || row.state === 'starting') return 'queued';
    return `held: ${row.state}${row.reason ? `, ${row.reason}` : ''}`;
  }

  /** Waits until a turn being launched for this seat has begun, or failed to. */
  async settle(team: string, seat: string): Promise<void> {
    await this.#launching.get(address(team, seat));
  }

  /** The turn running now on a seat, if any. */
  running(team: string, seat: string): TurnRow | null {
    return this.#active.get(address(team, seat))?.turn ?? null;
  }

  /**
   * Stops the running turn so that the next one begins with what waits, for `send --now`. Only on
   * a CLI whose conversation is proved to survive an interrupt. False when nothing was stopped.
   */
  async cut(team: Team, name: string): Promise<boolean> {
    const active = this.#active.get(address(team.name, name));
    if (active === undefined || !ADAPTERS[active.turn.cli]?.interrupts) return false;
    await this.#alone(team.name, name, () => this.#halt(team.name, name));
    return true;
  }

  status(team: Team): SeatStatus[] {
    return Object.values(team.seats).map((seat) => {
      const row = this.#store.addSeat(team.name, seat.name);
      let cli: string | null = null;
      let model = '?';
      let modelLab: string | null = null;
      let effort: string | null = null;
      let context: ContextReading | null = null;
      let oldBrief = false;
      let { reason } = row;
      try {
        const found = this.#config.resolve(team, seat);
        cli = found.recipe.cli;
        model = found.recipe.model;
        modelLab = modelLabOf(model);
        effort = found.effort ?? null;
        const willResume = seat.runner === 'terminal'
          ? row.conversation !== null
          : this.#canResume(team, seat, found.recipe.cli, found.role, row.conversation);
        oldBrief = willResume && row.brief !== hash(found.role.brief);
        if (willResume) {
          const saved = this.#store.seatContext(team.name, seat.name);
          if (saved !== null && saved.conversation === row.conversation) {
            context = { used: saved.used, limit: saved.limit, at: saved.at };
          }
        }
      } catch (error) {
        reason ??= (error as Error).message;
      }
      return {
        seat: seat.name,
        ...(seat.displayName === undefined ? {} : { name: seat.displayName }),
        team: team.name, project: team.project ?? null,
        [PROJECT_ORCHESTRATOR.json]: team.projectOrchestrator ?? null,
        machine: team.host, state: row.state, since: row.since, reason,
        role: seat.role, lab: seat.lab, recipe: seat.lab, cli, model, modelLab, effort, context,
        waiting: this.#store.waiting(team.name, seat.name).filter((message) => message.turn === null).length,
        turn: this.#active.get(address(team.name, seat.name))?.turn.id ?? null,
        folder: this.#folder(team, seat), bypass: seat.bypass, oldBrief,
      };
    });
  }

  // One turn

  #pumpAll(teams = this.#config.localTeams()): void {
    this.#rebuildReadyQueue(teams);
  }

  #rebuildReadyQueue(teams = this.#config.localTeams()): void {
    if (this.#closed) return;
    for (const team of teams) {
      for (const seat of Object.values(team.seats)) {
        if (seat.runner === 'terminal') continue;
        const key = address(team.name, seat.name);
        if (this.#store.seat(team.name, seat.name)?.state === 'idle' && this.#store.waiting(team.name, seat.name).length > 0) {
          this.#readyQueue.add(key);
        } else {
          this.#readyQueue.delete(key);
        }
      }
    }
    this.#drainReadyQueue();
  }

  #pump(team: string, seat: string): void {
    const key = address(team, seat);
    if (this.#isTerminal(team, seat)) return; // its messages wait in TalkyAI, for its own hooks
    if (this.#closed) return;
    if (this.#store.seat(team, seat)?.state !== 'idle' || this.#store.waiting(team, seat).length === 0) {
      this.#readyQueue.delete(key);
      return;
    }
    if (this.#active.has(key) || this.#launching.has(key)) return;
    this.#readyQueue.add(key);
    this.#drainReadyQueue();
  }

  #drainReadyQueue(): void {
    if (this.#closed || this.#readyQueue.size === 0) return;
    for (const key of [...this.#readyQueue]) {
      const [seat = '', teamName = ''] = key.split('@');
      const team = this.#teamOrNull(teamName);
      if (team === null || team.seats[seat] === undefined || team.seats[seat]!.runner === 'terminal') {
        this.#readyQueue.delete(key);
        continue;
      }
      if (this.#store.seat(teamName, seat)?.state !== 'idle' || this.#store.waiting(teamName, seat).length === 0) {
        this.#readyQueue.delete(key);
        continue;
      }
      if (this.#active.has(key) || this.#launching.has(key)) {
        this.#readyQueue.delete(key);
        continue;
      }
      const maxTurns = this.#config.policy(team, null, 'turns.max').value;
      if (this.#active.size + this.#launching.size >= maxTurns) continue;
      this.#readyQueue.delete(key);
      this.#launching.set(key, this.#launch(teamName, seat).finally(() => {
        this.#launching.delete(key);
        this.#drainReadyQueue();
      }));
    }
  }

  async #launch(teamName: string, name: string): Promise<void> {
    let turn: TurnRow | undefined;
    try {
      const team = this.#config.team(teamName);
      const seat = this.#seat(team, name);
      const { recipe, role, effort } = this.#config.resolve(team, seat);
      const adapter = ADAPTERS[recipe.cli]!;
      const confine = this.#config.policy(team, name, 'confine').value;
      if (confine === 'container') throw new UserError('confine: container is not built yet', 'set confine to sandbox or worktree');
      const key = recipe.key === undefined ? undefined : await this.#readKey(recipe.key, team.entity);
      if (key !== undefined && !key.ok) throw new UserError(key.reason);
      const gitDir = seat.worktree === undefined ? null : await commonDir(this.#folder(team, seat));
      const entity = this.#config.entity(team.entity);
      const githubRef = role.github ?? entity.github;
      const github = githubRef === undefined ? undefined : await this.#readKey(githubRef, team.entity);
      if (github !== undefined && !github.ok) throw new UserError(github.reason);
      const author = role.author ?? entity.author;
      const ghDir = seat.bypass ? undefined : join(this.#paths.home, 'gh', team.name, name);
      if (ghDir !== undefined) mkdirSync(ghDir, { recursive: true, mode: 0o700 });
      const reach = this.#reach(team, seat, role);
      const cwd = this.#launchCwd(team, seat, recipe.cli, role);
      const binding = this.#binding(recipe.cli, cwd);
      const row = this.#store.seat(teamName, name);
      if (row?.state !== 'idle' || this.#closed) return; // stopped or removed while the key was read

      const messages = this.#store.waiting(teamName, name);
      const mark = crypto.randomUUID();
      const last = this.#store.turns(teamName, name, 1)[0];
      const resuming = this.#sameBinding(teamName, name, row.conversation, binding);
      // A conversation keeps the brief it began with: a new one comes as a message, once (design, section 3).
      // Only a proven same-binding resume keeps the old conversation; any changed or unrecorded binding starts fresh.
      const brief = hash(role.brief);
      const changed = resuming && row.brief !== null && row.brief !== brief && row.told !== brief;
      const note = (changed ? `${BRIEF_NOTE}${briefFor(role, recipe.cli)}\n\n---\n\n` : '')
        + (row.handover === null ? '' : `${row.handover}\n\n---\n\n`)
        + (row.handover === null && last !== undefined && last.outcome !== 'done' ? CUT_NOTE : '');
      const launch: Omit<Launch, 'promptFile'> = {
        // Other CLIs get the skills, and the rules they cannot hold, in the brief.
        recipe, role: { ...role, brief: briefFor(role, recipe.cli) }, bypass: seat.bypass, confine, cwd: binding.cwd, ...reach,
        socket: this.#paths.socket,
        conversation: { id: resuming ? row.conversation! : crypto.randomUUID(), resume: resuming },
        ...(effort ? { effort } : {}), ...(key ? { key: key.value } : {}), ...(gitDir ? { gitDir } : {}),
        ...(github ? { github: github.value } : {}), ...(author ? { author } : {}), ...(ghDir ? { ghDir } : {}),
      };
      turn = this.#store.beginTurn({
        team: teamName, seat: name, lab: seat.lab, cli: recipe.cli, account: recipe.account, brief, mark,
        messages: messages.map(({ id }) => id),
        binding: { ...binding, resumed: resuming },
      });
      const begun = turn;
      this.#store.setState(teamName, name, 'starting');
      if (changed) this.#store.setTold(teamName, name, brief);
      const run = this.#turns.begin({ id: turn.id, team: teamName, seat: name, mark, input: inputOf(messages, note) },
        adapter, launch, (event) => this.#on(begun, event));
      this.#store.turnProcess(turn.id, run.pid, run.start);
      // A CLI that prints only at its end shows no start: its process running is the sign.
      if (adapter.whole) this.#store.setState(teamName, name, 'working');
      this.#track(turn, run);
    } catch (error) {
      const reason = (error as Error).message;
      if (turn !== undefined) this.#store.endTurn(turn.id, { outcome: 'error', text: reason, tokens: 0, answered: false });
      this.#troubled(teamName, name, 'blocked', reason);
    }
  }

  #track(turn: TurnRow, run: Run, adopted = false): void {
    const key = address(turn.team, turn.seat);
    let lastActivity = turn.began;
    let lastBytes = 0;
    if (adopted) {
      try {
        const st = statSync(this.#turns.file(turn, 'jsonl'));
        if (st.size > 0) {
          lastBytes = st.size;
          if (st.mtimeMs <= this.#clock.now() + 5_000) lastActivity = Math.max(lastActivity, st.mtimeMs);
        }
      } catch { /* no output yet */ }
    }
    const active: Active = { turn, run, asked: false, wrongModel: null, settled: Promise.resolve(), lastActivity, lastBytes };
    this.#active.set(key, active);
    this.#scheduleSilenceFor(active);
    active.settled = run.ended
      .catch((error: Error): Ended => ({ type: 'ended', outcome: 'error', text: error.message, tokens: 0 }))
      .then((ended) => {
        this.#active.delete(key);
        this.#deadlines.cancel(`silence:${key}`);
        this.#end(active, ended);
      });
    void active.settled.then(() => this.#drainReadyQueue()).catch((error: Error) => console.error(error));
  }

  #onTurnActivity(entry: TurnActivity): void {
    if (this.#closed) return;
    const key = address(entry.team, entry.seat);
    const active = this.#active.get(key);
    if (active === undefined || active.turn.id !== entry.turn) return;
    active.lastActivity = this.#clock.now();
    active.lastBytes = entry.offset;
    this.#store.closeEpisode(entry.team, entry.seat, true);
    this.#scheduleSilenceFor(active);
  }

  /**
   * Consumes payload-free lifecycle state hooks emitted by the non-interactive turn runner
   * (`working`, `needs_attention`, `done`, `exited`) on actual process/JSONL/kernel-exit events.
   * Preserves strict monotonic sequence ordering, never transitions a turn to `idle` early on
   * `done` before kernel exit, and triggers zero duplicate state writes while already `working`.
   */
  #onRunnerStateHook(hook: RunnerStateHook): void {
    if (this.#closed) return;
    if (this.#isTerminal(hook.team, hook.seat)) return;
    const turn = this.#active.get(address(hook.team, hook.seat))?.turn ?? this.#store.turn(hook.turn);
    if (turn === null || turn.id !== hook.turn || turn.ended !== null) return;
    const prevSeq = this.#runnerHookSeq.get(hook.turn) ?? 0;
    if (hook.seq <= prevSeq) return;
    this.#runnerHookSeq.set(hook.turn, hook.seq);

    this.#store.event('turn.state', hook.team, hook.seat, {
      turn: hook.turn,
      source: hook.source,
      event: hook.event,
      state: hook.state,
      seq: hook.seq,
      ...(hook.detail === undefined ? {} : { detail: hook.detail }),
    });

    const row = this.#store.seat(hook.team, hook.seat);
    if (row === null || row.state === 'stopped' || row.state === 'failed' || row.state === 'out of quota') return;

    if (hook.state === 'working') {
      if (row.state === 'starting' || row.state === 'blocked') {
        this.#store.setState(hook.team, hook.seat, 'working');
      }
      return;
    }
    if (hook.state === 'needs_attention') {
      const reason = `needs attention: ${hook.detail ?? 'dialog open'}`;
      this.#store.setState(hook.team, hook.seat, 'blocked', reason);
      return;
    }
    if (hook.state === 'done') {
      // Never mark `idle` before kernel exit: keep `working` while the CLI process winds down.
      if (row.state === 'blocked' || row.state === 'starting') {
        this.#store.setState(hook.team, hook.seat, 'working');
      }
      return;
    }
    // `exited`: final state transition (`idle` / `blocked` / `failed` / `out of quota`) runs in `#end()`.
  }

  #on(turn: TurnRow, event: RunEvent): void {
    const { team, seat } = turn;
    if (event.type === 'denied' || event.type === 'usage') {
      const known = this.#teamOrNull(team);
      if (known === null) return;
      if (event.type === 'denied') return this.#health.denied(known, turn, event.tool, event.input);
      return this.#reading(known, turn, event);
    }
    if (event.type !== 'started' || this.#store.seat(team, seat) === null) return;
    this.#started(turn, event);
  }

  /** A reading of the account's usage, in a turn's output or read after it. */
  #reading(known: Team, turn: TurnRow, event: Extract<RunEvent, { type: 'usage' }>): void {
    {
      const { team, seat } = turn;
      const current = event.resetsAt === null || event.resetsAt > this.#clock.now(); // an old line, read again after a restart
      if (!this.#health.usage(known, turn, event) || !current) return;
      this.#wall(turn.account, event.resetsAt, `its ${event.window.replaceAll('_', ' ')} limit is reached${event.overage ? ', and the turn ran on paid overage' : ''}`);
      // Paid overage is the owner's to allow: the turn stops, and its messages wait for the reset.
      const active = this.#active.get(address(team, seat));
      if (event.overage && active !== undefined && !active.asked) {
        active.asked = true;
        active.run.interrupt();
      }
    }
  }

  /**
   * After a turn of a CLI that gives no reading in its turns, its account's usage is read, once a
   * minute at most. It costs no tokens.
   */
  async #readUsage(turn: TurnRow, adapter: CliAdapter): Promise<void> {
    if (this.#closed) return;
    const now = this.#clock.now();
    const last = this.#usageRead.get(turn.account) ?? 0;
    const program = which(adapter.command);
    if (adapter.usage === undefined || program === null || now - last < USAGE_MS) return;
    this.#usageRead.set(turn.account, now);
    const env = Object.fromEntries(PASSED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
    const read = Bun.spawn([program, ...adapter.usage.argv], { env, stdout: 'pipe', stderr: 'ignore', stdin: 'ignore', timeout: 30_000 });
    const [text, code] = await Promise.all([new Response(read.stdout).text(), read.exited]);
    if (this.#closed) return;
    const team = this.#teamOrNull(turn.team);
    if (code !== 0 || team === null) return;
    let readings: Extract<RunEvent, { type: 'usage' }>[] = [];
    try {
      readings = adapter.usage.parse(text);
    } catch {
      return; // a form it does not know: the wall is met, not seen coming
    }
    for (const reading of readings) this.#reading(team, turn, reading);
  }

  #started(turn: TurnRow, event: Extract<RunEvent, { type: 'started' }>): void {
    const { team, seat } = turn;
    const first = this.#store.turn(turn.id)?.started === null;
    this.#store.turnStarted(turn.id, event.model);
    if (first) for (const message of this.#store.messagesOf(turn.id)) this.#store.event('message', team, seat, { message: message.id, word: 'started', turn: turn.id });
    if (this.#store.seat(team, seat)!.state === 'starting') this.#store.setState(team, seat, 'working');
    const model = this.#modelOf(turn);
    const active = this.#active.get(address(team, seat));
    if (active !== undefined && model !== null && event.model !== null && !sameModel(model, event.model)) {
      active.wrongModel = `asked for ${model}, got ${event.model}`;
      active.run.interrupt();
      return;
    }
    const current = this.#store.seat(team, seat)!;
    const binding = this.#store.turnBinding(turn.id);
    const conversation = event.conversation || null;
    const continued = binding?.resumed === true && conversation !== null && current.conversation === conversation;
    const brief = continued ? (current.brief ?? turn.brief) : turn.brief;
    this.#store.setConversation(team, seat, conversation, conversation === null ? null : brief,
      conversation !== null && binding !== null ? { cli: binding.cli, cwd: binding.cwd, realpath: binding.realpath } : null);
    if (!continued) this.#store.setTold(team, seat, null);
  }

  #modelOf(turn: TurnRow): string | null {
    try {
      return this.#config.recipe(this.#config.team(turn.team).entity, turn.lab).model;
    } catch {
      return null; // the settings changed under the turn
    }
  }

  #end(active: Active, ended: Ended): void {
    const { turn } = active;
    const { team, seat } = turn;
    this.#runnerHookSeq.delete(turn.id);
    const outcome = active.wrongModel !== null ? 'model' : ended.outcome;
    const text = active.wrongModel ?? ended.text;
    const rawContext = ended.context ?? null;
    const context: ContextReading | null = rawContext !== null
      && Number.isFinite(rawContext.used) && rawContext.used >= 0
      && Number.isFinite(rawContext.limit) && rawContext.limit > 0
      ? { used: Math.round(rawContext.used), limit: Math.round(rawContext.limit), at: this.#clock.now() }
      : null;
    const before = this.#store.seat(team, seat);
    if (before !== null) {
      this.#store.setSeatContext(team, seat, before.conversation, context);
    }
    this.#store.endTurn(turn.id, { outcome, text, tokens: ended.tokens, answered: outcome === 'done', context });
    const endedTeam = this.#teamOrNull(team);
    if (endedTeam !== null) {
      const endedAt = this.#store.turn(turn.id)?.ended ?? this.#clock.now();
      this.#onRetentionHint(endedAt + this.#config.policy(endedTeam, null, 'keep.turns').value + 1);
    }
    const adapter = ADAPTERS[turn.cli];
    if (adapter?.usage !== undefined) void this.#readUsage(turn, adapter).catch((error: Error) => console.error(error));
    const row = this.#store.seat(team, seat);
    if (row === null) return;
    this.#store.closeEpisode(team, seat, true);

    const broke = outcome === 'error' || (outcome === 'cut' && !active.asked);
    const errors = broke ? row.errors + 1 : 0;
    this.#store.setErrors(team, seat, errors);
    if (outcome === 'done') {
      this.#store.setHandover(team, seat, null);
      this.#store.closeEpisode(team, seat); // it works again
    }
    if (broke && ADAPTERS[turn.cli]?.lostConversation(text)) this.#store.setConversation(team, seat, null, null);
    if (outcome === 'quota') this.#wall(turn.account, null, text);

    if (row.state === 'stopped') {
      this.#store.setState(team, seat, 'stopped');
    } else if (row.pending !== null) {
      this.#renew(team, seat, row.pending === 'fresh');
    } else if (outcome === 'login' || outcome === 'model') {
      this.#troubled(team, seat, 'blocked', text);
    } else if (ended.retryable === false || errors >= MAX_ERRORS) {
      this.#troubled(team, seat, 'failed', text);
    } else {
      this.#ready(team, seat); // out of quota, if its account has met its limit
    }
  }

  // Health: limits, episodes, swaps

  /** Ready for work, unless its account is at its limit. */
  #ready(team: string, seat: string): void {
    if (this.#isTerminal(team, seat)) return this.#openTerminal(team, seat);
    const limit = this.#limitOf(team, seat);
    if (limit === null) {
      this.#store.setState(team, seat, 'idle');
      this.#pump(team, seat);
    } else {
      this.#store.setState(team, seat, 'out of quota', until(limit), limit.resets);
      this.#trouble(team, seat);
    }
  }

  #troubled(team: string, seat: string, state: 'blocked' | 'failed', reason: string): void {
    this.#store.setState(team, seat, state, reason);
    this.#trouble(team, seat);
  }

  /**
   * An account at its limit. Every idle seat on it stops at once, and none spends a turn to learn
   * it; a running turn ends first. The reset is the latest one known, else unknown.
   */
  #wall(account: string, resets: number | null, reason: string): void {
    const now = this.#clock.now();
    const walls = this.#store.usage(account).filter((row) => (row.used ?? 0) >= 1).map((row) => row.resets);
    const known = [resets, this.#store.limit(account)?.resets ?? null, ...walls].filter((at): at is number => at !== null && at > now);
    this.#store.setLimit(account, known.length === 0 ? null : Math.max(...known), reason);
    this.#scheduleLimits();
    for (const team of this.#config.localTeams()) {
      for (const seat of Object.values(team.seats)) {
        if (this.#store.seat(team.name, seat.name)?.state === 'idle' && this.#account(team, seat) === account) this.#ready(team.name, seat.name);
      }
    }
  }

  /** Tells, and moves the seat if it can, one at a time with the commands on that seat. */
  #trouble(team: string, seat: string): void {
    if (this.#closed) return;
    void this.#alone(team, seat, () => this.#help(team, seat)).catch((error: Error) => console.error(error));
  }

  /**
   * One episode, one alarm. A seat with work moves once per episode to the first lab with room;
   * a seat out of quota with nothing to do stays, and moves when a message comes. If the new lab
   * fails as well, the seat stays there, and the lead hears it once.
   */
  async #help(teamName: string, name: string): Promise<void> {
    // The seat queue can outlive shutdown and its database connection.
    if (this.#closed) return;
    const row = this.#store.seat(teamName, name);
    if (row === null || !TROUBLE.has(row.state)) return;
    const team = this.#config.team(teamName);
    const seat = this.#seat(team, name);
    const known = this.#store.episode(teamName, name);
    const episode = known ?? this.#store.openEpisode(teamName, name, row.state, row.reason ?? '');
    const waiting = this.#store.waiting(teamName, name).length;
    const lab = episode.swap === null ? this.#nextLab(team, seat, row.state) : undefined;
    // With quota.swap: ask, TeamCLI moves nothing by itself: the coordinator decides.
    const ask = this.#config.policy(team, name, 'quota.swap').value === 'ask';

    let next: string;
    if (lab !== undefined && ask && known === null) {
      next = `${this.#wait(team, seat, row.state, undefined)} The policy quota.swap is ask, so it stays: ${lab} has room. To move it: team swap ${address(teamName, name)} --lab ${lab}`;
    } else if (lab !== undefined && waiting > 0 && !ask) {
      try {
        await this.#move(team, seat, lab);
        this.#store.episodeMoved(episode.id, lab);
        next = `it moved to ${lab}, and goes on with what it holds. ${this.#fix(team, seat, row.state)}`;
      } catch (error) {
        next = `the move to ${lab} failed (${(error as Error).message}). Run: team swap ${address(teamName, name)} --lab <lab>`;
      }
    } else if (known === null) {
      next = this.#wait(team, seat, row.state, waiting === 0 ? lab : undefined);
    } else if (known.swap !== null && known.stuck === 0) {
      this.#store.episodeStuck(known.id);
      next = `it moved to ${known.swap} in this episode already, and stays there. ${this.#wait(team, seat, row.state, undefined)}`;
    } else {
      return; // the lead knows already
    }
    this.#health.alarm(team, name, row.state, row.reason ?? '', next.trim());
  }

  /** What happens next for a seat that stays. */
  #wait(team: Team, seat: SeatConfig, state: SeatState, later: string | undefined): string {
    if (state !== 'out of quota') return this.#fix(team, seat, state);
    const limit = this.#limitOf(team.name, seat.name);
    const when = limit?.resets ? `it resumes at ${clock(limit.resets)}` : 'it tries again every hour';
    if (later !== undefined) return `${when}, or moves to ${later} when a message comes.`;
    const labs = this.#config.policy(team, seat.name, 'labs').value;
    return `${when}. ${labs.some((lab) => lab !== seat.lab) ? 'No other lab has room.' : 'The team lists no other lab.'}`;
  }

  /** The command someone must run, for a seat that cannot go on by itself. */
  #fix(team: Team, seat: SeatConfig, state: SeatState): string {
    const restart = `team restart ${address(team.name, seat.name)}`;
    if (state === 'failed') return `To see why: team log ${address(team.name, seat.name)}. Once it is fixed: ${restart}.`;
    if (state !== 'blocked') return '';
    if (this.#store.turns(team.name, seat.name, 1)[0]?.outcome !== 'login') return `Once it is fixed: ${restart}.`;
    try {
      const recipe = this.#config.recipe(team.entity, seat.lab);
      if (recipe.key !== undefined) return `For ${seat.lab}, a person replaces the key ${recipe.key.item}, then runs: ${restart}.`;
      return `For ${seat.lab}, a person runs \`${ADAPTERS[recipe.cli]!.signIn}\` on this machine, then: ${restart}.`;
    } catch {
      return `Once it is fixed: ${restart}.`;
    }
  }

  /** The first lab of the team's list, other than its own, whose account has room and whose CLI is here. */
  #nextLab(team: Team, seat: SeatConfig, state: SeatState): string | undefined {
    const own = this.#account(team, seat);
    return this.#config.policy(team, seat.name, 'labs').value.find((lab) => {
      if (lab === seat.lab) return false;
      try {
        const { recipe } = this.#config.resolve(team, { ...seat, lab });
        if (this.#store.limit(recipe.account) !== null) return false;
        if (state === 'blocked' && recipe.account === own) return false; // a sign-in fails on every lab of its account
        return unproved(this.#store, team.entity, lab, recipe) === null; // its CLI is here, at the version proved
      } catch {
        return false;
      }
    });
  }

  /** The move itself, on a seat with no running turn. The old model is asked nothing: the handover is our own record. */
  async #move(team: Team, seat: SeatConfig, lab: string): Promise<void> {
    const handover = await this.#handover(team, seat);
    this.#config.setSeat(team, seat.name, 'lab', lab);
    this.#store.setHandover(team.name, seat.name, handover);
    this.#store.event('seat.swapped', team.name, seat.name, { from: seat.lab, to: lab });
    this.#renew(team.name, seat.name, true);
  }

  #silenceLimit(team: Team, turn: TurnRow): { whole: boolean; limit: number } {
    // A CLI that prints only at its end (Mistral) is silent by nature: it is given three times as long.
    const whole = ADAPTERS[turn.cli]?.whole === true;
    const limit = this.#config.policy(team, turn.seat, 'turn.silent').value * (whole ? 3 : 1);
    return { whole, limit };
  }

  #scheduleSilenceFor(active: Active): void {
    if (this.#closed || this.#legacyTick) return;
    const key = address(active.turn.team, active.turn.seat);
    const team = this.#teamOrNull(active.turn.team);
    if (team === null) {
      this.#deadlines.cancel(`silence:${key}`);
      return;
    }
    if (this.#store.episode(team.name, active.turn.seat, true) !== null) {
      this.#deadlines.cancel(`silence:${key}`);
      return;
    }
    const { limit } = this.#silenceLimit(team, active.turn);
    this.#deadlines.set(`silence:${key}`, active.lastActivity + limit, (now) => {
      const current = this.#active.get(key);
      if (current === undefined || current.turn.id !== active.turn.id) return;
      const latestTeam = this.#teamOrNull(current.turn.team);
      if (latestTeam === null) return;
      this.#silence(latestTeam, current, now);
    });
  }

  /** A turn that prints nothing for twenty minutes opens an episode of its own. It ends with the silence. */
  #silence(team: Team, active: Active, now: number): void {
    const { turn } = active;
    try {
      const st = statSync(this.#turns.file(turn, 'jsonl'));
      if (st.size > active.lastBytes) {
        active.lastBytes = st.size;
        const mtime = st.mtimeMs <= now + 5_000 ? st.mtimeMs : now;
        active.lastActivity = Math.max(active.lastActivity, mtime);
      }
    } catch { /* it printed nothing yet */ }
    const last = active.lastActivity;
    const { whole, limit } = this.#silenceLimit(team, turn);
    if (now - last < limit) {
      this.#store.closeEpisode(team.name, turn.seat, true);
      this.#scheduleSilenceFor(active);
      return;
    }
    if (this.#store.episode(team.name, turn.seat, true) !== null) return;
    const reason = `turn ${turn.id} has printed nothing for ${Math.floor((now - last) / 60_000)} minutes${whole ? `; ${turn.cli} prints only when it ends` : ''}`;
    const seat = address(team.name, turn.seat);
    this.#store.openEpisode(team.name, turn.seat, 'silent', reason);
    this.#deadlines.cancel(`silence:${seat}`);
    this.#health.alarm(team, turn.seat, 'silent', reason,
      `it runs on: TeamCLI never stops a turn by itself. To look: team log ${seat} --turn ${turn.id}. To run it again: team restart ${seat} --now.`);
  }

  // Terminal seats

  #isTerminal(team: string, seat: string): boolean {
    return this.#config.localTeams().find((one) => one.name === team)?.seats[seat]?.runner === 'terminal';
  }

  #terminalTurn(team: string, seat: string): TurnRow | null {
    return this.#store.openTurns().find((turn) => turn.team === team && turn.seat === seat) ?? null;
  }

  #hasProvenTerminalHook(openTurn: TurnRow | null): TerminalHookRow | null {
    if (openTurn === null || !isTerminalHookCli(openTurn.cli)) return null;
    const hook = this.#store.terminalHook(openTurn.id);
    return hook?.proven === true ? hook : null;
  }

  #hasProvenTerminalEvents(key: string, openTurn: TurnRow | null): boolean {
    if (this.#legacyTick || this.#legacyTerminalProbe || openTurn === null) return false;
    return this.#hasProvenTerminalHook(openTurn) !== null && this.#terminalExitProven.get(key) === openTurn.id;
  }

  #closeTerminalExitWatch(team: string, seat: string): void {
    const key = address(team, seat);
    const existing = this.#terminalExitWatches.get(key);
    if (existing !== undefined) {
      existing.handle.close();
      this.#terminalExitWatches.delete(key);
    }
    this.#terminalExitProven.delete(key);
  }

  #attachTerminalExitWatch(teamName: string, seatName: string, turn: TurnRow): void {
    const key = address(teamName, seatName);
    this.#closeTerminalExitWatch(teamName, seatName);
    if (this.#closed || this.#terminals?.watchExit === undefined) return;
    const handle = this.#terminals.watchExit(teamName, seatName, {
      panePid: turn.pid,
      onReady: ({ exitOk, exited }) => {
        if (this.#closed || this.#terminalExitWatches.get(key)?.turnId !== turn.id) return;
        if (exited) return;
        if (exitOk) {
          this.#terminalExitProven.set(key, turn.id);
        } else {
          this.#terminalExitProven.delete(key);
        }
        const team = this.#teamOrNull(teamName);
        const row = this.#store.seat(teamName, seatName);
        if (team !== null && row !== null) {
          this.#scheduleTerminalDeadlines(team, seatName, row, null, this.#clock.now());
        }
      },
      onExit: () => {
        if (this.#closed || this.#terminalExitWatches.get(key)?.turnId !== turn.id) return;
        void this.#alone(teamName, seatName, async () => {
          if (this.#closed) return;
          const open = this.#terminalTurn(teamName, seatName);
          if (open === null || open.id !== turn.id) return;
          const row = this.#store.seat(teamName, seatName);
          if (row === null || row.state === 'stopped' || row.state === 'failed' || row.state === 'out of quota') return;
          if (!this.#terminals?.alive(teamName, seatName)) this.#terminalClosed(teamName, seatName);
        }).catch((error: Error) => console.error(error));
      },
      onError: () => {
        if (this.#closed || this.#terminalExitWatches.get(key)?.turnId !== turn.id) return;
        this.#terminalExitProven.delete(key);
        const team = this.#teamOrNull(teamName);
        const row = this.#store.seat(teamName, seatName);
        if (team !== null && row !== null) {
          this.#scheduleTerminalDeadlines(team, seatName, row, null, this.#clock.now());
        }
      },
    });
    this.#terminalExitWatches.set(key, { turnId: turn.id, handle });
  }

  #clearTerminalDeadlines(team: string, seat: string): void {
    const key = address(team, seat);
    this.#deadlines.cancel(`term-join:${key}`);
    this.#deadlines.cancel(`term-join-check:${key}`);
    this.#deadlines.cancel(`term-unread:${key}`);
    this.#deadlines.cancel(`term-probe:${key}`);
    this.#terminalLive.delete(key);
    this.#terminalJoined.delete(key);
    this.#terminalJoinCheckBackoff.delete(key);
    this.#closeTerminalExitWatch(team, seat);
  }

  #scheduleTerminalDeadlines(
    team: Team, seatName: string, row: SeatRow,
    seen: { state: string | null; unread: number } | null, now: number,
  ): void {
    if (this.#closed || this.#legacyTick || this.#terminals === null) return;
    const key = address(team.name, seatName);
    if (row.state === 'stopped' || row.state === 'failed' || row.state === 'out of quota') {
      this.#clearTerminalDeadlines(team.name, seatName);
      return;
    }
    this.#terminalLive.add(key);

    const open = this.#terminalTurn(team.name, seatName);
    const joined = open !== null && this.#terminalJoined.get(key) === open.id;
    const hookProven = this.#hasProvenTerminalHook(open) !== null;
    const provenEvents = this.#hasProvenTerminalEvents(key, open);

    // One exact 60s join deadline while waiting for the newly launched terminal to join TalkyAI.
    if (!joined && (row.state === 'starting' || (seen !== null && (seen.state === null || seen.state === 'offline')))) {
      const joinAt = (open?.began ?? now) + JOIN_MS;
      this.#deadlines.set(`term-join:${key}`, joinAt, (t) => {
        void this.#checkTerminal(team.name, seatName, t).catch((error: Error) => console.error(error));
      });
      if (hookProven && open !== null) {
        const step = this.#terminalJoinCheckBackoff.get(key) ?? 250;
        const nextCheck = Math.min(now + step, joinAt);
        this.#terminalJoinCheckBackoff.set(key, Math.min(2_000, step * 2));
        if (nextCheck < joinAt) {
          this.#deadlines.set(`term-join-check:${key}`, nextCheck, (t) => {
            void this.#checkTerminal(team.name, seatName, t).catch((error: Error) => console.error(error));
          });
        } else {
          this.#deadlines.cancel(`term-join-check:${key}`);
        }
      } else {
        this.#deadlines.cancel(`term-join-check:${key}`);
      }
    } else {
      this.#deadlines.cancel(`term-join:${key}`);
      this.#deadlines.cancel(`term-join-check:${key}`);
      this.#terminalJoinCheckBackoff.delete(key);
    }

    // One exact unread deadline per outstanding unread episode.
    const unreadSince = this.#unread.get(key);
    if (unreadSince !== undefined && this.#store.episode(team.name, seatName, true) === null) {
      const silentMs = this.#config.policy(team, seatName, 'turn.silent').value;
      this.#deadlines.set(`term-unread:${key}`, unreadSince + silentMs, (t) => {
        void this.#checkTerminal(team.name, seatName, t).catch((error: Error) => console.error(error));
      });
    } else {
      this.#deadlines.cancel(`term-unread:${key}`);
    }

    // Targeted degraded probe ONLY when event coverage is NOT proven (unverified/legacy launch,
    // unavailable/failed tmux exit watcher, unsupported CLI, or explicit legacy probe fallback).
    if (provenEvents && joined) {
      this.#deadlines.cancel(`term-probe:${key}`);
    } else {
      const probeMs = row.pending !== null ? this.#terminalPendingProbeMs : this.#terminalProbeMs;
      this.#deadlines.set(`term-probe:${key}`, now + probeMs, (t) => {
        void this.#checkTerminal(team.name, seatName, t).catch((error: Error) => console.error(error));
      });
    }
  }

  /**
   * Processes one authenticated, launch-scoped terminal hook report (`working`, `idle`,
   * `needs_attention`, `done`, `exited`). Enforces strict monotonic `seq` ordering and dedup,
   * never lets stale reports overwrite newer states, and executes pending restarts only on true idle.
   */
  async reportTerminalHook(turn: TurnRow, report: StateHookReport): Promise<TerminalHookOutcome> {
    return this.#alone(turn.team, turn.seat, async () => {
      if (this.#closed) return { accepted: false, reason: 'daemon_closing' };
      const team = this.#teamOrNull(turn.team);
      if (team === null || team.seats[turn.seat]?.runner !== 'terminal') {
        return { accepted: false, reason: 'not_terminal' };
      }
      const open = this.#terminalTurn(turn.team, turn.seat);
      if (open === null || open.id !== turn.id) {
        return { accepted: false, reason: 'stale_launch' };
      }
      if (!isTerminalHookCli(open.cli) || open.cli !== report.source) {
        return { accepted: false, reason: 'unsupported_source' };
      }
      const row = this.#store.seat(turn.team, turn.seat);
      if (row === null || row.state === 'stopped' || row.state === 'failed' || row.state === 'out of quota') {
        return { accepted: false, reason: 'seat_inactive' };
      }

      const existing = this.#store.terminalHook(open.id);
      if (existing !== null && report.seq < existing.seq) {
        return { accepted: false, reason: 'stale_sequence', state: row.state };
      }
      if (existing !== null && report.seq === existing.seq) {
        const same = existing.state === report.state
          && existing.event === report.event
          && existing.detail === (report.detail ?? null);
        return same
          ? { accepted: true, deduplicated: true, state: row.state }
          : { accepted: false, reason: 'stale_sequence', state: row.state };
      }

      const now = this.#clock.now();
      const key = address(turn.team, turn.seat);
      this.#store.setTerminalHook({
        turn: open.id,
        proven: true,
        state: report.state,
        event: report.event,
        detail: report.detail ?? null,
        seq: report.seq,
        at: now,
      });

      if (!this.#terminalExitWatches.has(key)) {
        this.#attachTerminalExitWatch(turn.team, turn.seat, open);
      }

      const checkJoinOnce = async (): Promise<{ joined: boolean; seen: Seen | null }> => {
        if (this.#terminalJoined.get(key) === open.id) return { joined: true, seen: null };
        if (this.#terminals === null) return { joined: false, seen: null };
        const observed = await this.#terminals.see(turn.team, turn.seat);
        if (!observed.alive) return { joined: false, seen: observed };
        if (observed.state !== null && observed.state !== 'offline') {
          this.#terminalJoined.set(key, open.id);
          return { joined: true, seen: observed };
        }
        return { joined: false, seen: observed };
      };

      if (report.state === 'exited') {
        // `/clear` triggers SessionEnd in-place without closing the tmux session.
        if (report.detail === 'clear') {
          const latest = this.#store.seat(turn.team, turn.seat);
          if (latest !== null) this.#scheduleTerminalDeadlines(team, turn.seat, latest, null, now);
          return { accepted: true, deduplicated: false, state: latest?.state ?? row.state };
        }
        if (this.#terminals !== null && !this.#terminals.alive(turn.team, turn.seat)) {
          this.#terminalClosed(turn.team, turn.seat);
          return { accepted: true, deduplicated: false, state: 'failed' };
        }
        const latest = this.#store.seat(turn.team, turn.seat);
        if (latest !== null) this.#scheduleTerminalDeadlines(team, turn.seat, latest, null, now);
        return { accepted: true, deduplicated: false, state: latest?.state ?? row.state };
      }

      if (report.state === 'working') {
        if (row.state === 'blocked') this.#store.closeEpisode(turn.team, turn.seat);
        if (row.state !== 'working') this.#store.setState(turn.team, turn.seat, 'working');
        const { seen } = await checkJoinOnce();
        if (seen !== null && !seen.alive) {
          this.#terminalClosed(turn.team, turn.seat);
          return { accepted: true, deduplicated: false, state: 'failed' };
        }
        if (seen !== null) this.#unreadFor(team, turn.seat, seen.unread, now);
        const after = this.#store.seat(turn.team, turn.seat);
        if (after !== null) this.#scheduleTerminalDeadlines(team, turn.seat, after, seen, now);
        return { accepted: true, deduplicated: false, state: after?.state ?? 'working' };
      }

      if (report.state === 'needs_attention') {
        const reason = `a dialog is open${report.detail ? `: ${report.detail}` : ''}. To answer it: team open ${key}`;
        if (row.state !== 'blocked') {
          this.#troubled(turn.team, turn.seat, 'blocked', reason);
        } else if (row.reason !== reason) {
          this.#store.setState(turn.team, turn.seat, 'blocked', reason);
        }
        const { seen } = await checkJoinOnce();
        if (seen !== null && !seen.alive) {
          this.#terminalClosed(turn.team, turn.seat);
          return { accepted: true, deduplicated: false, state: 'failed' };
        }
        if (seen !== null) this.#unreadFor(team, turn.seat, seen.unread, now);
        const after = this.#store.seat(turn.team, turn.seat);
        if (after !== null) this.#scheduleTerminalDeadlines(team, turn.seat, after, seen, now);
        return { accepted: true, deduplicated: false, state: after?.state ?? 'blocked' };
      }

      // `idle` (SessionStart / idle_prompt) or `done` (Stop)
      const { joined, seen } = await checkJoinOnce();
      if (seen !== null && !seen.alive) {
        this.#terminalClosed(turn.team, turn.seat);
        return { accepted: true, deduplicated: false, state: 'failed' };
      }
      if (!joined) {
        // Keep `starting` and the 60s join deadline until TalkyAI join is confirmed (protects login/no-join failures).
        const after = this.#store.seat(turn.team, turn.seat);
        if (after !== null) this.#scheduleTerminalDeadlines(team, turn.seat, after, seen, now);
        return { accepted: true, deduplicated: false, state: after?.state ?? row.state };
      }
      if (seen !== null) this.#unreadFor(team, turn.seat, seen.unread, now);
      if (row.state === 'blocked') this.#store.closeEpisode(turn.team, turn.seat);
      if (row.state !== 'idle') this.#store.setState(turn.team, turn.seat, 'idle');

      const after = this.#store.seat(turn.team, turn.seat);
      if (after !== null && after.pending !== null) {
        if (this.#terminals !== null && !this.#terminals.alive(turn.team, turn.seat)) {
          this.#terminalClosed(turn.team, turn.seat);
          return { accepted: true, deduplicated: false, state: 'failed' };
        }
        // For `idle` (e.g., SessionStart), do not restart if TalkyAI already sees `working` or `blocked`.
        // For `done` (`Stop`), the authenticated Stop hook itself is the fresh idle signal; still respect `blocked`.
        const blockedByHub = seen !== null && (seen.state === 'blocked' || (report.state === 'idle' && seen.state === 'working'));
        if (!blockedByHub) {
          this.#restartTerminal(turn.team, turn.seat, after.pending === 'fresh');
          return { accepted: true, deduplicated: false, state: 'starting', restarted: true };
        }
      }
      if (after !== null) this.#scheduleTerminalDeadlines(team, turn.seat, after, seen, now);
      return { accepted: true, deduplicated: false, state: after?.state ?? 'idle' };
    });
  }

  #endTerminal(team: string, seat: string, why: string): void {
    const turn = this.#terminalTurn(team, seat);
    if (turn !== null) this.#store.endTurn(turn.id, { outcome: 'cut', text: why, tokens: 0, answered: false });
    this.#unread.delete(address(team, seat));
    this.#clearTerminalDeadlines(team, seat);
  }

  #terminalClosed(team: string, seat: string): void {
    this.#endTerminal(team, seat, 'its terminal closed');
    if (this.#store.seat(team, seat)?.pending === 'restart') this.#store.setPending(team, seat, null);
    // A closed terminal no longer has a dialog to answer or unread messages to inspect there.
    this.#store.closeEpisode(team, seat);
    this.#store.closeEpisode(team, seat, true);
    this.#troubled(team, seat, 'failed', `its terminal closed. To start it again: team restart ${address(team, seat)}`);
  }

  /** Restarts a live terminal seat with updated config, preserving its conversation unless `fresh`. */
  #restartTerminal(teamName: string, name: string, fresh: boolean): void {
    this.#store.setPending(teamName, name, null);
    this.#store.setErrors(teamName, name, 0);
    this.#store.closeEpisode(teamName, name);
    this.#store.closeEpisode(teamName, name, true);
    if (fresh) this.#store.setConversation(teamName, name, null, null);
    this.#terminals?.stop(teamName, name);
    this.#endTerminal(teamName, name, 'restarted with updated settings');
    this.#openTerminal(teamName, name);
  }

  /** Applies a model/effort change to a terminal seat safely without waking stopped seats or cutting active work. */
  async #applyTerminalModelChange(teamName: string, name: string, row: SeatRow): Promise<{ restarts: boolean; pending: boolean }> {
    if (row.state === 'stopped' || row.state === 'failed' || row.state === 'out of quota') {
      if (row.pending === 'restart') this.#store.setPending(teamName, name, null);
      return { restarts: false, pending: false };
    }
    const terminals = this.#terminals;
    if (terminals === null) return { restarts: false, pending: false };
    const open = this.#terminalTurn(teamName, name);
    const hook = this.#hasProvenTerminalHook(open);
    const seen = await terminals.see(teamName, name);
    if (!seen.alive) {
      this.#terminalClosed(teamName, name);
      return { restarts: false, pending: false };
    }
    const who = address(teamName, name);
    if (open !== null && seen.state !== null && seen.state !== 'offline') {
      this.#terminalJoined.set(who, open.id);
    }
    const reschedulePending = (): void => {
      const team = this.#teamOrNull(teamName);
      const updated = this.#store.seat(teamName, name);
      if (team !== null && updated !== null) this.#scheduleTerminalDeadlines(team, name, updated, seen, this.#clock.now());
    };
    // Never restart early from stale hub `idle` when an authenticated launch hook reports working or needs_attention.
    if (hook !== null && hook.state === 'needs_attention') {
      const reason = `a dialog is open${hook.detail ? `: ${hook.detail}` : ''}. To answer it: team open ${who}`;
      if (row.state !== 'blocked') this.#troubled(teamName, name, 'blocked', reason);
      this.#store.setPending(teamName, name, row.pending === 'fresh' ? 'fresh' : 'restart');
      reschedulePending();
      return { restarts: true, pending: true };
    }
    if (hook !== null && hook.state === 'working') {
      if (row.state !== 'working') this.#store.setState(teamName, name, 'working');
      if (row.state === 'blocked') this.#store.closeEpisode(teamName, name);
      this.#store.setPending(teamName, name, row.pending === 'fresh' ? 'fresh' : 'restart');
      reschedulePending();
      return { restarts: true, pending: true };
    }
    if (seen.state === 'blocked') {
      const reason = `a dialog is open${seen.away ? `: ${seen.away}` : ''}. To answer it: team open ${who}`;
      if (row.state !== 'blocked') this.#troubled(teamName, name, 'blocked', reason);
      this.#store.setPending(teamName, name, row.pending === 'fresh' ? 'fresh' : 'restart');
      reschedulePending();
      return { restarts: true, pending: true };
    }
    if (seen.state === 'working') {
      if (row.state !== 'working') this.#store.setState(teamName, name, 'working');
      if (row.state === 'blocked') this.#store.closeEpisode(teamName, name);
      this.#store.setPending(teamName, name, row.pending === 'fresh' ? 'fresh' : 'restart');
      reschedulePending();
      return { restarts: true, pending: true };
    }
    const hubUnjoined = seen.state === null || seen.state === 'offline';
    const hookConfirmedIdle = hook !== null && (hook.state === 'idle' || hook.state === 'done');
    if (hubUnjoined || row.state === 'starting' || (seen.state !== 'idle' && !hookConfirmedIdle)) {
      this.#store.setPending(teamName, name, row.pending === 'fresh' ? 'fresh' : 'restart');
      reschedulePending();
      return { restarts: true, pending: true };
    }
    this.#restartTerminal(teamName, name, row.pending === 'fresh');
    return { restarts: true, pending: false };
  }

  /**
   * Launches the terminal, unless it runs already. The record of its session is written before
   * the launch, so its mark is known when its first command comes.
   */
  #openTerminal(teamName: string, name: string): void {
    const terminals = this.#terminals;
    if (terminals === null) return this.#troubled(teamName, name, 'blocked', 'a terminal seat needs tmux, TalkyAI and its hub on this machine');
    try {
      const team = this.#config.team(teamName);
      const existingTurn = this.#terminalTurn(teamName, name);
      if (terminals.alive(teamName, name) && existingTurn !== null) {
        this.#attachTerminalExitWatch(teamName, name, existingTurn);
        this.#store.setState(teamName, name, 'starting'); // reconciled on open / next check
        const existing = this.#store.seat(teamName, name);
        if (existing !== null) this.#scheduleTerminalDeadlines(team, name, existing, null, this.#clock.now());
        return;
      }
      terminals.stop(teamName, name);
      this.#endTerminal(teamName, name, 'launched again');
      const seat = this.#seat(team, name);
      const { recipe, role, effort } = this.#config.resolve(team, seat);
      if (recipe.cli !== 'claude') throw new UserError(`a terminal seat runs Claude Code only, and ${seat.lab} runs ${recipe.cli}`);
      const row = this.#store.addSeat(teamName, name);
      if (row.pending === 'restart') this.#store.setPending(teamName, name, null);
      const conversation = row.conversation ?? crypto.randomUUID();
      const mark = crypto.randomUUID();
      const turn = this.#store.beginTurn({ team: teamName, seat: name, lab: seat.lab, cli: recipe.cli, account: recipe.account, brief: hash(role.brief), mark, messages: [] });
      this.#store.setState(teamName, name, 'starting');
      const entity = this.#config.entity(team.entity);
      const author = role.author ?? entity.author;
      const github = role.github ?? entity.github;
      const info = terminals.launch(teamName, name, {
        ...(author ? { author } : {}), ...(github ? { github: { entity: team.entity, ref: github } } : {}),
        ssh: role.ssh, cwd: this.#folder(team, seat), ...(recipe.model ? { model: recipe.model } : {}), ...(effort ? { effort } : {}),
        bypass: seat.bypass, deny: role.deny, brief: role.brief,
        address: address(teamName, name), mark, conversation: { id: conversation, resume: row.conversation !== null },
      });
      if (info && info.panePid !== null) {
        this.#store.turnProcess(turn.id, info.panePid, info.start ?? '');
      }
      this.#attachTerminalExitWatch(teamName, name, this.#store.turn(turn.id) ?? turn);
      this.#store.setConversation(teamName, name, conversation, hash(role.brief));
      const updated = this.#store.seat(teamName, name);
      if (updated !== null) this.#scheduleTerminalDeadlines(team, name, updated, null, this.#clock.now());
    } catch (error) {
      this.#endTerminal(teamName, name, (error as Error).message);
      this.#troubled(teamName, name, 'failed', (error as Error).message);
    }
  }

  /**
   * Reconciles every live terminal seat against tmux and TalkyAI, updating join/unread/probe
   * deadlines per seat.
   */
  async #watch(now: number): Promise<void> {
    if (this.#terminals === null) return;
    for (const team of this.#config.localTeams()) {
      for (const seat of Object.values(team.seats).filter((one) => one.runner === 'terminal')) {
        await this.#checkTerminal(team.name, seat.name, now);
      }
    }
  }

  /**
   * Checks one terminal seat against tmux and TalkyAI: join timeout (60s), dialog blocking,
   * safe-idle pending restart application, and unread silence alarms.
   */
  async #checkTerminal(teamName: string, seatName: string, now: number): Promise<void> {
    const terminals = this.#terminals;
    if (terminals === null) return;
    await this.#alone(teamName, seatName, async () => {
      if (this.#closed) return;
      const team = this.#teamOrNull(teamName);
      if (team === null || team.seats[seatName]?.runner !== 'terminal') {
        this.#clearTerminalDeadlines(teamName, seatName);
        return;
      }
      const row = this.#store.seat(teamName, seatName);
      if (row === null || row.state === 'stopped' || row.state === 'failed' || row.state === 'out of quota') {
        this.#clearTerminalDeadlines(teamName, seatName);
        return;
      }
      const seen = await terminals.see(teamName, seatName);
      const open = this.#terminalTurn(teamName, seatName);
      const who = address(teamName, seatName);
      if (!seen.alive) return this.#terminalClosed(teamName, seatName);
      if (seen.state === null || seen.state === 'offline') {
        if (now - (open?.began ?? now) >= JOIN_MS) {
          this.#clearTerminalDeadlines(teamName, seatName);
          this.#troubled(teamName, seatName, 'failed', `it has not joined TalkyAI a minute after launch: open it to see why (team open ${who})`);
          return;
        }
        this.#scheduleTerminalDeadlines(team, seatName, row, seen, now);
        return;
      }
      if (open !== null) this.#terminalJoined.set(who, open.id);
      const hook = this.#hasProvenTerminalHook(open);
      // When an authenticated launch hook reports working or needs_attention, never allow stale
      // hub presence (for example stale `idle` or 120s-expired `unknown`) to clear it or trigger an early restart.
      if (hook !== null && (hook.state === 'working' || hook.state === 'needs_attention')) {
        if (hook.state === 'working' && row.state !== 'working') {
          if (row.state === 'blocked') this.#store.closeEpisode(teamName, seatName);
          this.#store.setState(teamName, seatName, 'working');
        } else if (hook.state === 'needs_attention' && row.state !== 'blocked') {
          const reason = `a dialog is open${hook.detail ? `: ${hook.detail}` : ''}. To answer it: team open ${who}`;
          this.#troubled(teamName, seatName, 'blocked', reason);
        }
        this.#unreadFor(team, seatName, seen.unread, now);
        const after = this.#store.seat(teamName, seatName);
        if (after !== null) this.#scheduleTerminalDeadlines(team, seatName, after, seen, now);
        return;
      }
      if (seen.state === 'blocked') {
        const reason = `a dialog is open${seen.away ? `: ${seen.away}` : ''}. To answer it: team open ${who}`;
        if (row.state !== 'blocked') this.#troubled(teamName, seatName, 'blocked', reason);
      } else if (seen.state === 'working') {
        if (row.state !== 'working') this.#store.setState(teamName, seatName, 'working');
        if (row.state === 'blocked') this.#store.closeEpisode(teamName, seatName);
      } else if (seen.state === 'idle' || (hook !== null && (hook.state === 'idle' || hook.state === 'done') && seen.state === 'unknown')) {
        if (row.state !== 'idle') this.#store.setState(teamName, seatName, 'idle');
        if (row.state === 'blocked') this.#store.closeEpisode(teamName, seatName);
        if (row.pending !== null) {
          this.#restartTerminal(teamName, seatName, row.pending === 'fresh');
          return;
        }
      }
      this.#unreadFor(team, seatName, seen.unread, now);
      const after = this.#store.seat(teamName, seatName);
      if (after !== null) this.#scheduleTerminalDeadlines(team, seatName, after, seen, now);
    });
  }

  #unreadFor(team: Team, name: string, unread: number, now: number): void {
    const key = address(team.name, name);
    if (unread === 0) {
      this.#unread.delete(key);
      this.#deadlines.cancel(`term-unread:${key}`);
      return this.#store.closeEpisode(team.name, name, true);
    }
    const since = this.#unread.get(key) ?? now;
    this.#unread.set(key, since);
    if (now - since < this.#config.policy(team, name, 'turn.silent').value || this.#store.episode(team.name, name, true) !== null) return;
    const reason = `${unread} message${unread === 1 ? '' : 's'} unread for ${Math.floor((now - since) / 60_000)} minutes`;
    this.#store.openEpisode(team.name, name, 'silent', reason);
    this.#deadlines.cancel(`term-unread:${key}`);
    this.#health.alarm(team, name, 'silent', reason, `TeamCLI does not type in a terminal. To look: team open ${key}. To start it again: team restart ${key}.`);
  }

  #account(team: Team, seat: SeatConfig): string | null {
    try {
      return this.#config.recipe(team.entity, seat.lab).account;
    } catch {
      return null;
    }
  }

  #limitOf(teamName: string, name: string): LimitRow | null {
    const team = this.#teamOrNull(teamName);
    const seat = team?.seats[name];
    const account = team && seat ? this.#account(team, seat) : null;
    return account === null ? null : this.#store.limit(account);
  }

  #teamOrNull(name: string): Team | null {
    try {
      return this.#config.team(name);
    } catch {
      return null;
    }
  }

  // Helpers

  /** Ready again, with a clean slate of errors, and a new conversation when `fresh`. */
  #renew(team: string, seat: string, fresh: boolean): void {
    this.#store.setPending(team, seat, null);
    this.#store.setErrors(team, seat, 0);
    if (fresh) this.#store.setConversation(team, seat, null, null);
    this.#ready(team, seat);
  }

  /** Stops the running turn and waits until it is closed. Its messages wait again. */
  async #halt(team: string, seat: string): Promise<void> {
    const key = address(team, seat);
    if (this.#isTerminal(team, seat) || this.#terminals?.alive(team, seat)) {
      this.#terminals?.stop(team, seat);
      this.#endTerminal(team, seat, 'stopped by TeamCLI');
    }
    await this.#launching.get(key);
    const active = this.#active.get(key);
    if (active === undefined) return;
    active.asked = true;
    active.run.interrupt();
    await active.settled;
  }

  /** One command at a time on a seat. */
  #alone<T>(team: string, seat: string, work: () => Promise<T>): Promise<T> {
    const key = address(team, seat);
    const next = (this.#locks.get(key) ?? Promise.resolve()).then(work, work);
    const quiet = next.catch(() => {});
    this.#locks.set(key, quiet);
    void quiet.then(() => { if (this.#locks.get(key) === quiet) this.#locks.delete(key); });
    return next;
  }

  #compatibleRecipes(team: Team, seat: SeatConfig, current: Recipe): Recipe[] {
    const result: Recipe[] = [];
    for (const lab of this.#config.labs(team.entity)) {
      try {
        const recipe = this.#config.recipe(team.entity, lab);
        if (recipe.cli !== current.cli) continue;
        if (recipe.account !== current.account || (recipe.endpoint ?? null) !== (current.endpoint ?? null)) continue;
        this.#config.resolve(team, { ...seat, lab, effort: undefined });
        result.push(recipe);
      } catch { /* skip broken or incompatible recipes */ }
    }
    return result;
  }

  #resolveModelTarget(team: Team, seat: SeatConfig, current: Recipe, wanted: string): Recipe {
    const compatible = this.#compatibleRecipes(team, seat, current);
    const byKey = compatible.find((recipe) => recipe.lab === wanted);
    if (byKey !== undefined) return byKey;
    const byModel = compatible.filter((recipe) => recipe.model === wanted);
    if (byModel.length > 0) {
      const keepCurrent = byModel.find((recipe) => recipe.lab === current.lab);
      if (keepCurrent !== undefined) return keepCurrent;
      if (byModel.length === 1) return byModel[0]!;
      throw new UserError(`model "${wanted}" matches multiple recipes (${byModel.map((r) => r.lab).join(', ')})`, 'name the recipe key instead');
    }
    for (const lab of this.#config.labs(team.entity)) {
      let recipe: Recipe;
      try {
        recipe = this.#config.recipe(team.entity, lab);
      } catch {
        continue;
      }
      if (recipe.lab !== wanted && recipe.model !== wanted) continue;
      if (recipe.cli !== current.cli) {
        throw new UserError(`"${wanted}" runs on ${recipe.cli}, not ${current.cli}`, 'use team swap to change CLI');
      }
      if (recipe.account !== current.account || (recipe.endpoint ?? null) !== (current.endpoint ?? null)) {
        throw new UserError(`"${wanted}" uses another account or endpoint (${recipe.account}); team model does not grant a new account or lab`,
          'use team swap to move to another configured lab');
      }
    }
    throw new UserError(`"${wanted}" is not a configured model for ${address(team.name, seat.name)} on ${current.cli}`,
      `run: team model ${address(team.name, seat.name)} --list`);
  }

  #modelTransition(seat: SeatConfig, cli: string, hasConversation: boolean, changesConfig: boolean, state: SeatState): {
    supported: boolean;
    apply: 'next-turn' | 'restart-resume' | 'unsupported';
    history: 'resume' | 'none';
    restarts: boolean;
    reason: string | null;
  } {
    if (seat.runner === 'terminal') {
      if (!changesConfig) {
        return { supported: true, apply: 'restart-resume', history: 'resume', restarts: false, reason: null };
      }
      if (cli !== 'claude') {
        return {
          supported: false,
          apply: 'unsupported',
          history: 'none',
          restarts: false,
          reason: `a terminal seat runs Claude Code only, and ${seat.lab} runs ${cli}`,
        };
      }
      if (this.#terminals === null) {
        return {
          supported: false,
          apply: 'unsupported',
          history: 'none',
          restarts: false,
          reason: 'terminal model switching requires tmux, TalkyAI and its hub on this machine',
        };
      }
      const restarts = state !== 'stopped' && state !== 'failed' && state !== 'out of quota';
      return { supported: true, apply: 'restart-resume', history: 'resume', restarts, reason: null };
    }
    if (cli === 'vibe' && hasConversation && changesConfig) {
      return {
        supported: false,
        apply: 'unsupported',
        history: 'none',
        restarts: false,
        reason: 'vibe cannot change model or effort while resuming an existing conversation',
      };
    }
    return { supported: true, apply: 'next-turn', history: 'resume', restarts: false, reason: null };
  }

  #seat(team: Team, name: string): SeatConfig {
    const seat = team.seats[name];
    if (seat === undefined) throw new UserError(`${team.name} has no seat "${name}"`, `it has: ${Object.keys(team.seats).join(', ')}`);
    return seat;
  }

  #worktree(team: Team, name: string): string {
    return join(this.#paths.worktrees, team.name, name);
  }

  /** Where a seat works: its worktree, or the project. */
  #review(team: Team, seat: SeatConfig): string {
    return join(this.#paths.home, 'reviews', team.name, seat.name);
  }

  #folder(team: Team, seat: SeatConfig): string {
    return seat.worktree === undefined ? team.root : this.#worktree(team, seat.worktree);
  }

  #launchCwd(team: Team, seat: SeatConfig, cli: string, role: Role): string {
    // A Codex reviewer works in its review folder; the project stays readable (design, section 8).
    return cli === 'codex' && role.write.length === 1 && role.write[0] === 'review' ? this.#review(team, seat) : this.#folder(team, seat);
  }

  #binding(cli: string, cwd: string): ConversationBinding {
    const path = resolve(cwd);
    return { cli, cwd: path, realpath: realpathSync(path) };
  }

  #sameBinding(team: string, seat: string, conversation: string | null, expected: ConversationBinding): boolean {
    if (conversation === null || conversation === '') return false;
    const recorded = this.#store.conversationBinding(team, seat);
    return recorded !== null
      && recorded.conversation === conversation
      && recorded.cli === expected.cli
      && recorded.cwd === expected.cwd
      && recorded.realpath === expected.realpath;
  }

  #canResume(team: Team, seat: SeatConfig, cli: string, role: Role, conversation: string | null): boolean {
    if (conversation === null || conversation === '') return false;
    try {
      return this.#sameBinding(team.name, seat.name, conversation, this.#binding(cli, this.#launchCwd(team, seat, cli, role)));
    } catch {
      return false;
    }
  }

  /** The folders behind the words of a role. A word the project does not define opens nothing. */
  #reach(team: Team, seat: SeatConfig, role: Role): { read: string[]; write: string[] } {
    const review = this.#review(team, seat);
    const known: Record<string, string> = { ...team.folders, root: team.root, worktree: this.#folder(team, seat), review };
    if (role.write.includes('review')) mkdirSync(review, { recursive: true });
    const folders = (words: string[]): string[] => words.flatMap((word) => known[word] ?? []);
    // A seat reads its role's skills from the role's folder, and its own private attachments folder (read-only).
    const skills = skillsOf(role).length > 0 ? [join(role.dir, 'skills')] : [];
    const attachmentsDir = seatAttachmentsDir(this.#paths, team.name, seat.name);
    const ownAttachments = existsSync(attachmentsDir) ? [attachmentsDir] : [];
    return { read: [...folders(role.read), ...skills, ...ownAttachments], write: folders(role.write) };
  }

  async #handover(team: Team, seat: SeatConfig): Promise<string> {
    const last = this.#store.turns(team.name, seat.name, 1)[0];
    const folder = this.#folder(team, seat);
    const said = this.#store.turns(team.name, seat.name, 20).findLast((turn) => turn.outcome === 'done')?.text;
    return [
      `You take over the seat ${address(team.name, seat.name)} from another model (${seat.lab}). This is what TeamCLI knows of its work.`,
      `Folder: ${folder}`,
      await uncommitted(folder),
      said === undefined ? 'It finished no turn yet.' : `The last answer it gave:\n${said}`,
      last === undefined ? '' : `The full record of its last turn: ${this.#turns.file(last, 'jsonl')}`,
      'The messages it had not finished follow, if there are any.',
    ].filter((part) => part !== '').join('\n\n');
  }
}

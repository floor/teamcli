// Post-reboot team restore pass:
// Runs once per machine boot (detected via `bootId()` vs `boot-restore.json` + persisted
// `reboot-restore-state.json`), one team at a time under the load guard:
// 1. Lead first: resume its recorded conversation, else start fresh under dev mode or general grant.
// 2. Then seats that were live before the reboot in `<teamRoot>/.agents/team.state.json`
//    (never inferred from surviving panes; seats marked stopped or paused stay down).
// 3. Never kill or replace a live agent TeamCLI did not launch: refuse and name it.
// 4. Report each seat that cannot be restored once per boot (persisted on disk) to that team's
//    lead (never into the seat's own inbox) and to the entity main orchestrator.
// 5. Emit one summary line per team: `reboot-restore <team>: restored N, left down M (...)`.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { readEntityOrchestrator } from '../../bus/seats.ts';
import { entityHasGeneralGrant } from '../../commands/forget.ts';
import { realSources as restartRealSources, runRestart } from '../../commands/restart.ts';
import { devModeState, machineLocalFast } from '../../dev_mode.ts';
import { readTeamConfig } from '../../file/team-config.ts';
import type { Seat, TeamFile } from '../../file/types.ts';
import { agentList, paneProcesses, type HerdrAgent, type PaneProcesses } from '../../herdr.ts';
import { mkdirSync, renameSync, writeFileSync } from '../../host/guarded-fs.ts';
import type { Io } from '../../io.ts';
import { paneHoldsOnlyShell, seatProcessVerdict } from '../../launch/identity.ts';
import { restoreLifecycleProblem } from '../../launch/restore-lifecycle.ts';
import { supportsSessionResume } from '../../profiles/profile.ts';
import { continuityIdOfSeat } from '../../registry/resume.ts';
import { readTeams, teamIdOf } from '../../registry/teams.ts';
import { writeRuntimeNotice } from '../../send/endpoint-notice.ts';
import { readState, type SeatState } from '../../state.ts';
import { deliverStreamAlarm } from '../../watch/state-stream.ts';
import { machineConfigDir } from '../paths.ts';
import { bootId, bootTimeMs, readBootQueue, readSessionsRunning, type BootRoute } from './boot-sessions.ts';

/** Load guard bound (per core): sourced from `BOOT_SESSION_LOAD_PER_CORE` in `src/daemon/host.ts`. */
export const REBOOT_RESTORE_LOAD_MAX_PER_CORE = 3;
/** Delay between restoring consecutive teams: sourced from `BOOT_SESSION_GAP_MS` in `src/daemon/host.ts`. */
export const REBOOT_RESTORE_GAP_MS = 20_000;
/** Retry interval while waiting for load to drop: sourced from `bootDeps().retryMs` in `src/daemon/host.ts`. */
export const REBOOT_RESTORE_RETRY_MS = 15_000;
/** Total wait bound for a load-held restore pass: sourced from `RESTORE_RETRY_BUDGET_MS` in `src/daemon/host.ts`. */
export const REBOOT_RESTORE_BUDGET_MS = 15 * 60_000;

/** Fallback pre-reboot liveness window when `BootRoute.liveSeats` is absent (older daemon):
 *  a non-lead seat counts as live before the reboot only if its last pre-reboot heartbeat
 *  (`presence_applied.applied_at` or `last_active`) fell within 2 hours of `bootTimeMs`.
 *  Placeholder bound; once `sessions-running.json` records `liveSeats`, that exact list wins. */
export const PRE_REBOOT_LIVE_WINDOW_MS = 2 * 3_600_000;

export const REBOOT_RESTORE_STATE_FILE = 'reboot-restore-state.json';

export function rebootRestoreStatePath(home: string): string {
  return join(machineConfigDir(home), REBOOT_RESTORE_STATE_FILE);
}

export type RebootRestoreState = {
  v: 1;
  boot: string;
  completedTeams: string[];
  reported: Record<string, { reason: string; at: string }>;
};

export function readRebootRestoreState(home: string): RebootRestoreState | null {
  try {
    const raw = JSON.parse(readFileSync(rebootRestoreStatePath(home), 'utf8')) as Partial<RebootRestoreState>;
    if (raw.v !== 1 || typeof raw.boot !== 'string' || raw.boot === '') return null;
    const completedTeams = Array.isArray(raw.completedTeams)
      ? raw.completedTeams.filter((x): x is string => typeof x === 'string')
      : [];
    const reported: Record<string, { reason: string; at: string }> = {};
    if (raw.reported && typeof raw.reported === 'object') {
      for (const [k, v] of Object.entries(raw.reported)) {
        if (v && typeof v === 'object' && typeof v.reason === 'string' && typeof v.at === 'string') {
          reported[k] = { reason: v.reason, at: v.at };
        }
      }
    }
    return { v: 1, boot: raw.boot, completedTeams, reported };
  } catch {
    return null;
  }
}

export function writeRebootRestoreState(home: string, state: RebootRestoreState): boolean {
  const path = rebootRestoreStatePath(home);
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.reboot-restore-state.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

export type SeatRestoreAction =
  | { seat: string; role: 'lead' | 'seat'; kind: 'already-live' }
  | { seat: string; role: 'lead' | 'seat'; kind: 'resume'; conversation: string }
  | { seat: string; role: 'lead' | 'seat'; kind: 'fresh'; via: 'dev-mode' | 'general-grant' }
  | { seat: string; role: 'lead' | 'seat'; kind: 'skipped'; reason: string }
  | { seat: string; role: 'lead' | 'seat'; kind: 'refused'; reason: string };

export type TeamRestorePlan = {
  root: string;
  team: string;
  session: string;
  skippedTeam?: string;
  seats: SeatRestoreAction[];
};

export type TeamRestoreResult = {
  root: string;
  team: string;
  session: string;
  restored: string[];
  alreadyLive: string[];
  leftDown: { seat: string; reason: string }[];
  skipped: { seat: string; reason: string }[];
  summaryLine: string;
};

export type RebootRestoreDeps = {
  home: string;
  bootId: () => Promise<string | null>;
  /** Epoch ms when the current OS boot started (`kern.boottime` / `/proc/stat btime`). */
  bootTimeMs?: () => Promise<number>;
  agents: (session: string) => HerdrAgent[] | null;
  processes: (session: string, pane: string) => PaneProcesses | null;
  loadPerCore: () => number;
  wait: (ms: number) => Promise<boolean>;
  now: () => Date;
  log: (line: string) => void;
  restoreSeat: (input: {
    root: string;
    team: TeamFile;
    session: string;
    seat: string;
    mode: 'resume' | 'fresh';
    conversation?: string;
  }) => Promise<{ ok: true } | { ok: false; reason: string }>;
  loadMaxPerCore?: number;
  gapMs?: number;
  retryMs?: number;
  budgetMs?: number;
  io?: Io;
};

function isBareShellRow(agent: HerdrAgent, procs: PaneProcesses | null): boolean {
  const kind = agent.agent && agent.agent !== '-' ? agent.agent : null;
  if (kind === null) return agent.status === 'unknown' || paneHoldsOnlyShell(procs);
  return paneHoldsOnlyShell(procs);
}

/** Observes the exact set of seats whose TeamCLI-launched CLI is currently running on `route`,
 *  for recording in `sessions-running.json` (`BootRoute.liveSeats`) before a reboot.
 *  Returns `undefined` when the terminal host cannot be read so callers do not wipe prior state. */
export function observeLiveSeatsForRoute(
  route: BootRoute,
  deps: {
    agents?: (session: string) => HerdrAgent[] | null;
    processes?: (session: string, pane: string) => PaneProcesses | null;
  } = {},
): string[] | undefined {
  const readAgents = deps.agents ?? ((session) => agentList(session));
  const readProcs = deps.processes ?? ((session, pane) => paneProcesses(pane, session));
  const liveAgents = readAgents(route.session);
  if (liveAgents === null) return undefined;
  let stateSeats: Record<string, SeatState | undefined>;
  try {
    stateSeats = readState(join(route.root, '.agents')).sessions[route.session]?.seats ?? {};
  } catch {
    return undefined;
  }
  const live: string[] = [];
  for (const [seatName, record] of Object.entries(stateSeats)) {
    if (record?.launched === undefined) continue;
    const match = liveAgents.find((a) =>
      (record.pane !== undefined && a.pane === record.pane)
      || (a.name !== null && a.name === seatName));
    if (match === undefined) continue;
    const procs = readProcs(route.session, match.pane);
    if (isBareShellRow(match, procs)) continue;
    if (seatProcessVerdict(record.launched, procs) === 'same') {
      live.push(seatName);
    }
  }
  return live.sort();
}

/** Whether persisted state proves this non-lead seat's CLI was live when the previous boot ended.
 *  Primary source: `route.liveSeats` (captured in `sessions-running.json` -> `boot-restore.json`
 *  before shutdown). Fallback (when `liveSeats` is absent): `team.state.json` must record
 *  `stage === 'ready'`, a `launched.cli_start`, and a pre-reboot heartbeat
 *  (`presence_applied.applied_at` or `last_active`) within `PRE_REBOOT_LIVE_WINDOW_MS` of `bootMs`. */
function wasLiveBeforeReboot(
  seatName: string,
  route: BootRoute,
  record: SeatState | undefined,
  bootMs: number,
): boolean {
  if (route.liveSeats !== undefined) {
    return route.liveSeats.includes(seatName);
  }
  if (record === undefined) return false;
  if (record.stage !== 'ready') return false;
  const starts = record.launched?.cli_start;
  if (!Array.isArray(starts) || starts.length === 0) return false;
  const appliedAt = record.presence_applied?.applied_at !== undefined
    ? Date.parse(record.presence_applied.applied_at)
    : Number.NaN;
  const lastActive = record.last_active !== undefined
    ? Date.parse(record.last_active)
    : Number.NaN;
  const preBootHeartbeat = Number.isFinite(appliedAt) && appliedAt < bootMs
    ? appliedAt
    : Number.isFinite(lastActive) && lastActive < bootMs
      ? lastActive
      : Number.NaN;
  const cutoff = bootMs - PRE_REBOOT_LIVE_WINDOW_MS;
  if (Number.isFinite(preBootHeartbeat)) {
    return preBootHeartbeat >= cutoff;
  }
  const latestStart = Math.max(...starts);
  return latestStart >= cutoff && latestStart < bootMs;
}

function freshAdmissionOf(home: string, root: string, team: TeamFile, now: Date, io?: Io): 'dev-mode' | 'general-grant' | null {
  const fast = machineLocalFast(home);
  if (fast?.on === true) return 'dev-mode';
  if (io !== undefined) {
    try {
      const mode = devModeState(io, { home, root, team, now });
      if (mode.on) return 'dev-mode';
    } catch {
      // fall through to general grant
    }
  }
  if (team.entity !== null && entityHasGeneralGrant(home, team.entity, 'up', now)) return 'general-grant';
  return null;
}

function resumableConversationOf(home: string, root: string, session: string, seat: Seat, record: SeatState | undefined): string | null {
  if (!supportsSessionResume(seat.cli)) return null;
  try {
    const id = continuityIdOfSeat({
      home,
      root,
      herdrSession: session,
      seat: { name: seat.name, cli: seat.cli },
      state: record,
    });
    if (typeof id === 'string' && id.trim() !== '') return id.trim();
  } catch {
    // ignore registry read errors
  }
  if (typeof record?.agent_session === 'string' && record.agent_session.trim() !== '') {
    return record.agent_session.trim();
  }
  return null;
}

/** Build the read-only restore plan for one team from persisted state (`team.state.json`),
 *  lead first, then seats that were live before the reboot. Never mutates anything. */
export function planTeamRebootRestore(
  route: BootRoute,
  deps: Pick<RebootRestoreDeps, 'home' | 'agents' | 'processes' | 'now' | 'io'>,
  bootMs: number = deps.now().getTime(),
): TeamRestorePlan {
  const base: TeamRestorePlan = { root: route.root, team: route.team, session: route.session, seats: [] };
  let loaded: ReturnType<typeof readTeamConfig>;
  try {
    loaded = readTeamConfig(route.root, { home: deps.home });
  } catch (error) {
    return { ...base, skippedTeam: `team config unreadable: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!loaded.ok) {
    return { ...base, skippedTeam: loaded.errors.map((e) => e.message).join('; ') || 'team config invalid' };
  }
  const { team } = loaded;
  const session = team.session;
  const dir = dirname(loaded.path);
  const lifecycleProblem = restoreLifecycleProblem(deps.home, loaded.root, team.project);
  if (lifecycleProblem !== null) {
    return { ...base, team: session, session, skippedTeam: lifecycleProblem };
  }
  const state = readState(dir);
  if (state.pause !== undefined) {
    return { ...base, team: session, session, skippedTeam: 'team is paused' };
  }
  const stateSeats = state.sessions[session]?.seats ?? {};
  const liveAgents = deps.agents(session) ?? [];
  const now = deps.now();
  const freshVia = freshAdmissionOf(deps.home, loaded.root, team, now, deps.io);

  // Order: lead first, then all other seats in team.seats
  const leadName = team.orchestrator;
  const ordered: { seat: Seat; role: 'lead' | 'seat' }[] = [];
  const leadSeat = team.seats.find((s) => s.name === leadName);
  if (leadSeat !== undefined) ordered.push({ seat: leadSeat, role: 'lead' });
  for (const s of team.seats) {
    if (s.name === leadName) continue;
    ordered.push({ seat: s, role: 'seat' });
  }

  const actions: SeatRestoreAction[] = [];
  for (const { seat, role } of ordered) {
    if (seat.human === true) continue;
    if (state.sessions[session]?.stopped_seats?.[seat.name] !== undefined) {
      actions.push({ seat: seat.name, role, kind: 'skipped', reason: 'explicitly stopped with team down' });
      continue;
    }
    if (seat.stopped === true) {
      actions.push({ seat: seat.name, role, kind: 'skipped', reason: 'marked stopped in team config' });
      continue;
    }
    if (seat.parked === true) {
      actions.push({ seat: seat.name, role, kind: 'skipped', reason: 'marked parked in team config' });
      continue;
    }
    const record = stateSeats[seat.name];
    // For non-lead seats, only restore seats proven live when the previous boot ended.
    if (role === 'seat' && !wasLiveBeforeReboot(seat.name, route, record, bootMs)) {
      continue;
    }

    // Check whether a live agent already occupies this seat's recorded pane or name.
    const matchingAgent = liveAgents.find((a) =>
      (record?.pane !== undefined && a.pane === record.pane)
      || (a.name !== null && a.name === seat.name));
    if (matchingAgent !== undefined) {
      const procs = deps.processes(session, matchingAgent.pane);
      if (!isBareShellRow(matchingAgent, procs)) {
        const verdict = seatProcessVerdict(record?.launched, procs);
        if (verdict === 'same') {
          actions.push({ seat: seat.name, role, kind: 'already-live' });
          continue;
        }
        const kind = matchingAgent.agent && matchingAgent.agent !== '-' ? matchingAgent.agent : 'unknown';
        actions.push({
          seat: seat.name,
          role,
          kind: 'refused',
          reason: `pane ${matchingAgent.pane} (${kind}) holds a live agent TeamCLI did not launch; left untouched`,
        });
        continue;
      }
    }

    // Seat is down (pane missing or bare shell): resume conversation if available, else fresh under dev mode / general grant.
    const conversation = resumableConversationOf(deps.home, loaded.root, session, seat, record);
    if (conversation !== null) {
      actions.push({ seat: seat.name, role, kind: 'resume', conversation });
    } else if (freshVia !== null) {
      actions.push({ seat: seat.name, role, kind: 'fresh', via: freshVia });
    } else {
      actions.push({
        seat: seat.name,
        role,
        kind: 'refused',
        reason: 'no resumable conversation and neither dev mode nor entity general grant is active',
      });
    }
  }

  return { root: loaded.root, team: session, session, seats: actions };
}

export function formatTeamRestoreSummary(result: Omit<TeamRestoreResult, 'summaryLine'>): string {
  const reasons = result.leftDown.map((entry) => `${entry.seat}: ${entry.reason}`).join('; ');
  const tail = reasons === '' ? '' : ` (${reasons})`;
  return `reboot-restore ${result.team}: restored ${result.restored.length}, left down ${result.leftDown.length}${tail}`;
}

export function formatTeamDryRunLine(plan: TeamRestorePlan): string {
  if (plan.skippedTeam !== undefined) {
    return `reboot-restore ${plan.team}: skipped (${plan.skippedTeam})`;
  }
  const toRestore = plan.seats.filter((s) => s.kind === 'resume' || s.kind === 'fresh');
  const alreadyLive = plan.seats.filter((s) => s.kind === 'already-live');
  const refused = plan.seats.filter((s) => s.kind === 'refused');
  const parts: string[] = [];
  if (toRestore.length > 0) {
    parts.push(`restore ${toRestore.length} [${toRestore.map((s) => `${s.seat}:${s.kind}`).join(', ')}]`);
  } else {
    parts.push('restore 0');
  }
  if (alreadyLive.length > 0) parts.push(`already live ${alreadyLive.length}`);
  if (refused.length > 0) {
    parts.push(`left down ${refused.length} (${refused.map((s) => `${s.seat}: ${s.reason}`).join('; ')})`);
  } else {
    parts.push('left down 0');
  }
  return `reboot-restore ${plan.team}: ${parts.join(', ')}`;
}

function reportUnrestorableSeat(input: {
  home: string;
  boot: string;
  root: string;
  team: TeamFile;
  session: string;
  seat: string;
  reason: string;
  at: string;
  state: RebootRestoreState;
}): boolean {
  const key = `${input.session}\0${input.seat}`;
  if (key in input.state.reported) return false;
  const text = `${input.session}: reboot-restore could not restore ${input.seat} (${input.reason}).`;
  const hex = createHash('sha256')
    .update(`reboot-restore-fail\0${input.boot}\0${input.root}\0${input.session}\0${input.seat}`)
    .digest('hex');
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;

  // 1. Tell the team's lead (never into the seat's own inbox).
  const leadName = input.team.orchestrator;
  if (leadName !== '' && leadName !== input.seat) {
    writeRuntimeNotice({
      home: input.home,
      root: input.root,
      session: input.session,
      lead: leadName,
      id,
      body: text,
      at: input.at,
    });
  }

  // 2. Tell the entity main orchestrator (never into the seat's own inbox).
  const entityMain = readEntityOrchestrator(input.home, teamIdOf(input.root));
  if (entityMain !== null) {
    const sameAsSelf = entityMain.root === input.root && entityMain.session === input.session && entityMain.seat === input.seat;
    const sameAsLead = entityMain.root === input.root && entityMain.session === input.session && entityMain.seat === leadName;
    if (!sameAsSelf && !sameAsLead) {
      writeRuntimeNotice({
        home: input.home,
        root: entityMain.root,
        session: entityMain.session,
        lead: entityMain.seat,
        id,
        body: text,
        at: input.at,
      });
    }
  } else {
    deliverStreamAlarm({
      home: input.home,
      root: input.root,
      project: input.team.project,
      teamName: input.session,
      session: input.session,
      seat: input.seat,
      episode: id,
      why: `reboot-restore could not restore ${input.seat} (${input.reason}).`,
      at: input.at,
      idPrefix: 'evt-reboot-restore',
    });
  }

  input.state.reported[key] = { reason: input.reason, at: input.at };
  writeRebootRestoreState(input.home, input.state);
  return true;
}

/** Whether `reboot-restore` owns this boot's restore pass (a machine reboot queue or persisted
 *  reboot-restore state exists for `currentBoot`). When true, the legacy `restore-sweep` stands
 *  down so strictly one restore pass runs per boot with no race or double-launch. */
export function rebootRestoreOwnsBoot(home: string, currentBoot: string | null): boolean {
  if (currentBoot === null || currentBoot === '') return false;
  const queue = readBootQueue(home);
  if (queue !== null && queue.boot === currentBoot) return true;
  const state = readRebootRestoreState(home);
  return state !== null && state.boot === currentBoot;
}

/** Resolve candidate routes for a reboot restore pass: from `boot-restore.json` for this boot,
 *  or (for `--dry-run` / manual `--team`) from `sessions-running.json` / registry. */
export function resolveRebootRoutes(
  home: string,
  currentBoot: string,
  options: { dryRun?: boolean; teamFilter?: string } = {},
): BootRoute[] {
  const queue = readBootQueue(home);
  let routes: BootRoute[] = [];
  if (queue !== null && queue.boot === currentBoot) {
    routes = [...queue.settled.map((s) => s.route), ...queue.pending];
  } else if (options.dryRun === true || options.teamFilter !== undefined) {
    const observed = readSessionsRunning(home);
    if (observed !== null && observed.running.length > 0) {
      routes = observed.running;
    } else {
      routes = Object.values(readTeams(home))
        .filter((t) => t.lifecycle !== 'stopped' && t.lifecycle !== 'archived' && existsSync(t.root))
        .map((t) => ({ root: t.root, team: t.project, session: t.session ?? t.project }));
    }
  }
  if (options.teamFilter !== undefined) {
    const want = options.teamFilter.trim();
    routes = routes.filter((r) => r.session === want || r.team === want);
  }
  const seen = new Set<string>();
  return routes.filter((r) => {
    const k = `${r.root}\0${r.session}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Runs the post-reboot restore pass once per boot (or plans it read-only when `dryRun: true`).
 * Returns `{ ran: false }` on an ordinary daemon restart within the same boot.
 */
export async function runRebootRestorePass(
  deps: RebootRestoreDeps,
  options: { dryRun?: boolean; teamFilter?: string; forceBoot?: boolean } = {},
): Promise<{ ran: boolean; boot: string | null; plans: TeamRestorePlan[]; results: TeamRestoreResult[] }> {
  const currentBoot = await deps.bootId();
  if (currentBoot === null) {
    return { ran: false, boot: null, plans: [], results: [] };
  }
  const dryRun = options.dryRun === true;
  const routes = resolveRebootRoutes(deps.home, currentBoot, { dryRun, teamFilter: options.teamFilter });
  if (routes.length === 0) {
    return { ran: false, boot: currentBoot, plans: [], results: [] };
  }

  const bootMs = deps.bootTimeMs ? await deps.bootTimeMs() : deps.now().getTime();

  // Dry-run is strictly read-only: plan every route and return without writing state or notices.
  if (dryRun) {
    const plans = routes.map((route) => planTeamRebootRestore(route, deps, bootMs));
    return { ran: true, boot: currentBoot, plans, results: [] };
  }

  const existing = readRebootRestoreState(deps.home);
  const state: RebootRestoreState = existing !== null && existing.boot === currentBoot
    ? existing
    : { v: 1, boot: currentBoot, completedTeams: [], reported: {} };

  const pendingRoutes = options.forceBoot === true
    ? routes
    : routes.filter((r) => !state.completedTeams.includes(r.root));
  if (pendingRoutes.length === 0) {
    return { ran: false, boot: currentBoot, plans: [], results: [] };
  }

  const loadMax = deps.loadMaxPerCore ?? REBOOT_RESTORE_LOAD_MAX_PER_CORE;
  const gapMs = deps.gapMs ?? REBOOT_RESTORE_GAP_MS;
  const retryMs = deps.retryMs ?? REBOOT_RESTORE_RETRY_MS;
  const budgetMs = deps.budgetMs ?? REBOOT_RESTORE_BUDGET_MS;
  const startedAt = deps.now().getTime();

  const plans: TeamRestorePlan[] = [];
  const results: TeamRestoreResult[] = [];
  let loadHeld = false;

  for (let i = 0; i < pendingRoutes.length; i += 1) {
    const route = pendingRoutes[i]!;
    // Wait under load guard before restoring each team.
    for (;;) {
      const load = deps.loadPerCore();
      if (load <= loadMax) {
        if (loadHeld) {
          deps.log('reboot-restore: load fell under the bound; continuing');
          loadHeld = false;
        }
        break;
      }
      if (deps.now().getTime() - startedAt >= budgetMs) {
        deps.log(`reboot-restore: wait bound reached while load is ${load.toFixed(1)} per core (limit ${loadMax}); remaining teams deferred`);
        return { ran: true, boot: currentBoot, plans, results };
      }
      if (!loadHeld) {
        deps.log(`reboot-restore: load ${load.toFixed(1)} per core exceeds limit ${loadMax}; waiting for it to fall`);
        loadHeld = true;
      }
      if (!(await deps.wait(retryMs))) {
        return { ran: true, boot: currentBoot, plans, results };
      }
    }

    const plan = planTeamRebootRestore(route, deps, bootMs);
    plans.push(plan);
    if (plan.skippedTeam !== undefined) {
      const line = formatTeamDryRunLine(plan);
      deps.log(line);
      results.push({
        root: plan.root,
        team: plan.team,
        session: plan.session,
        restored: [],
        alreadyLive: [],
        leftDown: [],
        skipped: [],
        summaryLine: line,
      });
      if (!state.completedTeams.includes(route.root)) state.completedTeams.push(route.root);
      writeRebootRestoreState(deps.home, state);
      continue;
    }

    const loaded = readTeamConfig(plan.root, { home: deps.home });
    if (!loaded.ok) continue;
    const { team } = loaded;
    const restored: string[] = [];
    const alreadyLive: string[] = [];
    const leftDown: { seat: string; reason: string }[] = [];
    const skipped: { seat: string; reason: string }[] = [];

    for (const action of plan.seats) {
      if (action.kind === 'already-live') {
        alreadyLive.push(action.seat);
        continue;
      }
      if (action.kind === 'skipped') {
        skipped.push({ seat: action.seat, reason: action.reason });
        continue;
      }
      if (action.kind === 'refused') {
        leftDown.push({ seat: action.seat, reason: action.reason });
        reportUnrestorableSeat({
          home: deps.home,
          boot: currentBoot,
          root: plan.root,
          team,
          session: plan.session,
          seat: action.seat,
          reason: action.reason,
          at: deps.now().toISOString(),
          state,
        });
        continue;
      }
      const outcome = await deps.restoreSeat({
        root: plan.root,
        team,
        session: plan.session,
        seat: action.seat,
        mode: action.kind,
        ...(action.kind === 'resume' ? { conversation: action.conversation } : {}),
      });
      if (outcome.ok) {
        restored.push(action.seat);
      } else {
        leftDown.push({ seat: action.seat, reason: outcome.reason });
        reportUnrestorableSeat({
          home: deps.home,
          boot: currentBoot,
          root: plan.root,
          team,
          session: plan.session,
          seat: action.seat,
          reason: outcome.reason,
          at: deps.now().toISOString(),
          state,
        });
      }
    }

    const baseResult = { root: plan.root, team: plan.team, session: plan.session, restored, alreadyLive, leftDown, skipped };
    const summaryLine = formatTeamRestoreSummary(baseResult);
    deps.log(summaryLine);
    results.push({ ...baseResult, summaryLine });
    if (!state.completedTeams.includes(route.root)) state.completedTeams.push(route.root);
    writeRebootRestoreState(deps.home, state);

    if (i + 1 < pendingRoutes.length && gapMs > 0) {
      if (!(await deps.wait(gapMs))) break;
    }
  }

  return { ran: true, boot: currentBoot, plans, results };
}

/** Production seat-restore action: invokes `runRestart` non-interactively as the daemon owner
 *  (resume by default, `--fresh` when starting fresh under dev mode or general grant). */
export async function restartSeatForReboot(
  home: string,
  input: {
    root: string;
    team: TeamFile;
    session: string;
    seat: string;
    mode: 'resume' | 'fresh';
    conversation?: string;
  },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    cwd: input.root,
    env: { ...process.env },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    stderrIsTTY: false,
    caller: { kind: 'owner' },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };
  const argv = [input.seat, ...(input.mode === 'fresh' ? ['--fresh'] : [])];
  try {
    const code = await runRestart(argv, io, { ...restartRealSources, home });
    if (code === 0) return { ok: true };
    const lines = `${err.join('')}\n${out.join('')}`.split('\n').map((l) => l.trim()).filter(Boolean);
    const tail = lines.at(-1) ?? `restart exited ${code}`;
    return { ok: false, reason: tail.length > 240 ? `${tail.slice(0, 237)}...` : tail };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Default production deps for `team daemon restore --dry-run` and daemon startup. */
export function defaultRebootRestoreDeps(
  home: string,
  options: {
    io?: Io;
    log?: (line: string) => void;
    wait?: (ms: number) => Promise<boolean>;
    restoreSeat?: RebootRestoreDeps['restoreSeat'];
  } = {},
): RebootRestoreDeps {
  return {
    home,
    bootId,
    bootTimeMs,
    agents: (session) => agentList(session),
    processes: (session, pane) => paneProcesses(pane, session),
    loadPerCore: () => (loadavg()[0] ?? 0) / Math.max(1, cpus().length),
    wait: options.wait ?? ((ms) => new Promise((resolve) => setTimeout(() => resolve(true), ms))),
    now: () => new Date(),
    log: options.log ?? (() => {}),
    restoreSeat: options.restoreSeat ?? ((input) => restartSeatForReboot(home, input)),
    io: options.io,
  };
}

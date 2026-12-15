// The source machine's half of the remote main orchestrator: on the machine the entity's
// main orchestrator runs on (the Mac), a send or a reply to a team that lives on another machine of
// the entity goes over this user's own ssh, as one `team remote-main …` call on that machine,
// which admits it again by its own record and ancestry and runs the ordinary send there.
//
// The machines of an entity are the entity's `alarm-sources` policy (`name=user@host`, the same
// list the alarm pull reads). Which of them hosts a team is what that machine said at its last
// pull (`remote-teams/<name>.json`, written by the pull); with one machine listed and no list
// pulled yet, that one machine is asked.
//
// Only the placed entity main orchestrator is routed: the seat its own team marks `leads`, in the
// team whose name is the entity, standing on its recorded pane. Any other caller keeps the local
// refusal it had. One ssh call per send: a call that fails says so, and nothing is retried.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { callerOf } from '../caller.ts';
import { entityOrchestratorOf } from '../bus/seats.ts';
import { defaultMachineName } from '../client/owner-pin.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { mkdirSync, renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { hostedCommit } from '../host/request-scope.ts';
import type { Io } from '../io.ts';
import { plainLine } from '../launch/plain.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import { placedCallerTeam } from '../registry/binding.ts';
import { projectIdOf } from '../registry/projects.ts';
import { findTeams, findTeamsByPreviousName, readTeams, teamIdOf } from '../registry/teams.ts';
import { parseSpec } from '../send/resolve.ts';
import { CONDITION_REASONS, CONDITION_STATES, type ConditionReason, type ConditionState, type SeatCondition } from '../status/seat-condition.ts';

/** One `team remote-main` call on another machine: its exit and its two streams, or why the ssh
 *  itself failed (`sent: false`) or could not say how it ended (`sent: 'unknown'`). */
export type RemoteMainRun = (target: string, args: readonly string[], stdin: string) =>
  | { ok: true; code: number; stdout: string; stderr: string }
  | { ok: false; why: string; sent: false | 'unknown' };

/** Prefer the maintained Node package when both install methods exist. Bun's bin still
 * supplies the interpreter and the fallback TeamCLI on Bun-only machines. */
export function remoteMainCommandLine(args: readonly string[]): string {
  return `PATH="$HOME/.local/node/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH" team remote-main ${args.map(shellWord).join(' ')}`;
}

/** The exact ssh argv for one call: batch mode (never a prompt), a bounded connect, one command. */
export function remoteMainSshArgv(target: string, args: readonly string[]): string[] {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, remoteMainCommandLine(args)];
}

/** One word for the remote shell: single-quoted, a quote inside closed and reopened. */
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

const SSH_NOISE = /post-quantum|vulnerable|upgraded|openssh\.com\/pq/i;

/** Default SSH timeout for short remote-main verbs (send, reply, export, ack, etc.). */
export const REMOTE_DEFAULT_TIMEOUT_MS = 60_000;
/** Remote `team-up` timeout: profiles allow 90 s for idle prompt + 90 s for rules delivery, plus multi-seat margin. */
export const REMOTE_UP_TIMEOUT_MS = 300_000;
/** Remote `team-down --wait` timeout: `WAIT_SECONDS` (120 s) + profile exit timeout (30 s) + margin. */
export const REMOTE_DOWN_WAIT_TIMEOUT_MS = 180_000;

export function remoteMainTimeoutMs(args: readonly string[]): number {
  const verb = args[0];
  if (verb === 'team-up') return REMOTE_UP_TIMEOUT_MS;
  if (verb === 'team-down' && args.includes('--wait')) return REMOTE_DOWN_WAIT_TIMEOUT_MS;
  return REMOTE_DEFAULT_TIMEOUT_MS;
}

export const realRemoteMainRun: RemoteMainRun = (target, args, stdin) => {
  hostedCommit('node:child_process.spawnSync');
  const timeoutMs = remoteMainTimeoutMs(args);
  const run = spawnSync('ssh', remoteMainSshArgv(target, args), { input: stdin, encoding: 'utf8', timeout: timeoutMs, stdio: ['pipe', 'pipe', 'pipe'] });
  const stderr = (run.stderr ?? '').split('\n').filter((line) => !SSH_NOISE.test(line)).join('\n');
  if (run.error !== undefined) {
    const timedOut = (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    return timedOut
      ? { ok: false, sent: 'unknown', why: `the ssh call did not end within ${Math.round(timeoutMs / 1000)} s; whether the other machine took the message is not known, and it is not sent again` }
      : { ok: false, sent: false, why: plainLine(run.error.message).slice(0, 200) };
  }
  // 255 is ssh's own failure (no connection, no key, host refused): the command never ran.
  if (run.status === 255 || run.status === null) {
    const why = stderr.split('\n').map((line) => line.trim()).filter((line) => line !== '').at(-1) ?? 'ssh failed';
    return { ok: false, sent: false, why: plainLine(why).slice(0, 200) };
  }
  return { ok: true, code: run.status, stdout: run.stdout ?? '', stderr };
};

/** Cap on `seat_wake.unread_messages` carried through remote export: the console's first screen. */
const REMOTE_SEAT_WAKE_UNREAD_LIMIT = 20;

/** One waiting unread message summary in a remote team's `seat_wake`: sender and timestamp only. */
export type RemoteTeamSeatWakeUnread = {
  id: string;
  from: string | null;
  ts: string;
};

/** Wake fields exported per seat for remote read-only status views. */
export type RemoteTeamSeatWake = {
  unread: number | null;
  oldest_unread_seconds: number | null;
  unread_messages?: RemoteTeamSeatWakeUnread[];
  unread_truncated?: true;
  last_wake_seconds?: number;
  wake_failed_seconds?: number;
  wakeable: boolean;
};

/** One seat row exported per team: same field names as `team status --json`, without message bodies. */
export type RemoteTeamStatusRow = {
  name: string;
  seat_condition: SeatCondition;
  seat_wake?: RemoteTeamSeatWake;
};

/** One team's status reading from another machine's export: rows when read succeeded, or reason when it failed. */
export type RemoteTeamStatus =
  | { read_at: string; rows: RemoteTeamStatusRow[] }
  | { read_at: string; error: string };

/** One entity's persisted entry in `remote-teams/<node>.json`. */
export type RemoteTeamsEntityEntry = {
  teams: string[];
  at: string;
  team_statuses?: Record<string, RemoteTeamStatus>;
};

const CONDITION_STATE_SET: ReadonlySet<string> = new Set(CONDITION_STATES);
const CONDITION_REASON_SET: ReadonlySet<string> = new Set(CONDITION_REASONS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSeatCondition(raw: unknown): SeatCondition | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.state !== 'string' || !CONDITION_STATE_SET.has(raw.state)) return null;
  if (raw.reason !== null && (typeof raw.reason !== 'string' || !CONDITION_REASON_SET.has(raw.reason))) return null;
  if (raw.reason_text !== null && typeof raw.reason_text !== 'string') return null;
  if (raw.since !== null && typeof raw.since !== 'string') return null;
  return {
    state: raw.state as ConditionState,
    reason: raw.reason as ConditionReason | null,
    reason_text: raw.reason_text,
    since: raw.since,
  };
}

function parseRemoteTeamSeatWakeUnread(raw: unknown): RemoteTeamSeatWakeUnread | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id === '') return null;
  if (raw.from !== null && typeof raw.from !== 'string') return null;
  if (typeof raw.ts !== 'string' || raw.ts === '') return null;
  return { id: raw.id, from: raw.from, ts: raw.ts };
}

function parseRemoteTeamSeatWake(raw: unknown): RemoteTeamSeatWake | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.wakeable !== 'boolean') return null;
  if (raw.unread !== null && (typeof raw.unread !== 'number' || !Number.isFinite(raw.unread))) return null;
  if (raw.oldest_unread_seconds !== null && (typeof raw.oldest_unread_seconds !== 'number' || !Number.isFinite(raw.oldest_unread_seconds))) return null;
  if (raw.last_wake_seconds !== undefined && (typeof raw.last_wake_seconds !== 'number' || !Number.isFinite(raw.last_wake_seconds))) return null;
  if (raw.wake_failed_seconds !== undefined && (typeof raw.wake_failed_seconds !== 'number' || !Number.isFinite(raw.wake_failed_seconds))) return null;
  if (raw.unread_truncated !== undefined && raw.unread_truncated !== true) return null;
  let unreadMessages: RemoteTeamSeatWakeUnread[] | undefined;
  let unreadTruncated = raw.unread_truncated === true;
  if (raw.unread_messages !== undefined) {
    if (!Array.isArray(raw.unread_messages)) return null;
    if (raw.unread_messages.length > REMOTE_SEAT_WAKE_UNREAD_LIMIT) unreadTruncated = true;
    unreadMessages = [];
    for (const item of raw.unread_messages.slice(0, REMOTE_SEAT_WAKE_UNREAD_LIMIT)) {
      const parsed = parseRemoteTeamSeatWakeUnread(item);
      if (parsed === null) return null;
      unreadMessages.push(parsed);
    }
  }
  return {
    unread: raw.unread,
    oldest_unread_seconds: raw.oldest_unread_seconds,
    ...(unreadMessages === undefined ? {} : { unread_messages: unreadMessages }),
    ...(unreadTruncated ? { unread_truncated: true as const } : {}),
    ...(raw.last_wake_seconds === undefined ? {} : { last_wake_seconds: raw.last_wake_seconds }),
    ...(raw.wake_failed_seconds === undefined ? {} : { wake_failed_seconds: raw.wake_failed_seconds }),
    wakeable: raw.wakeable,
  };
}

/** Projects one `team status --json` seat row to the bounded remote-export shape. */
export function parseRemoteTeamStatusRow(raw: unknown): RemoteTeamStatusRow | null {
  if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name === '') return null;
  const condition = parseSeatCondition(raw.seat_condition);
  if (condition === null) return null;
  let wake: RemoteTeamSeatWake | undefined;
  if (raw.seat_wake !== undefined) {
    const parsedWake = parseRemoteTeamSeatWake(raw.seat_wake);
    if (parsedWake === null) return null;
    wake = parsedWake;
  }
  return {
    name: raw.name,
    seat_condition: condition,
    ...(wake === undefined ? {} : { seat_wake: wake }),
  };
}

/** Validates per-team status entries from a remote export, stripping unexpected fields. */
export function parseRemoteTeamStatuses(raw: unknown): Record<string, RemoteTeamStatus> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, RemoteTeamStatus> = {};
  for (const [team, value] of Object.entries(raw)) {
    if (!isRecord(value) || typeof value.read_at !== 'string' || value.read_at === '') continue;
    if (typeof value.error === 'string' && value.error !== '' && value.rows === undefined) {
      out[team] = { read_at: value.read_at, error: value.error };
      continue;
    }
    if (Array.isArray(value.rows) && value.error === undefined) {
      const rows: RemoteTeamStatusRow[] = [];
      let valid = true;
      for (const item of value.rows) {
        const row = parseRemoteTeamStatusRow(item);
        if (row === null) {
          valid = false;
          break;
        }
        rows.push(row);
      }
      if (valid) out[team] = { read_at: value.read_at, rows };
    }
  }
  return out;
}

/** Where the last pull of machine `node` left the names of its teams of each entity. */
function remoteTeamsPath(home: string, node: string): string {
  return join(machineConfigDir(home), 'remote-teams', `${node}.json`);
}

/** Records the teams machine `node` holds for `entity` (and any per-team status snapshot), as its last export said. Best effort. */
export function writeRemoteTeams(
  home: string,
  node: string,
  entity: string,
  teams: readonly string[],
  at: string,
  teamStatuses?: Record<string, RemoteTeamStatus>,
): void {
  const path = remoteTeamsPath(home, node);
  let held: Record<string, RemoteTeamsEntityEntry> = {};
  try {
    held = JSON.parse(readFileSync(path, 'utf8')) as typeof held;
  } catch {
    held = {};
  }
  held[entity] = {
    teams: [...teams].sort(),
    at,
    ...(teamStatuses === undefined ? {} : { team_statuses: teamStatuses }),
  };
  try {
    mkdirSync(join(machineConfigDir(home), 'remote-teams'), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(held, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  } catch {
    // The next pull writes it again; a send with one machine listed still finds it.
  }
}

export function readRemoteTeams(home: string, node: string, entity: string): string[] | null {
  try {
    const held = JSON.parse(readFileSync(remoteTeamsPath(home, node), 'utf8')) as Record<string, { teams?: unknown }>;
    const teams = held[entity]?.teams;
    return Array.isArray(teams) && teams.every((one) => typeof one === 'string') ? teams : null;
  } catch {
    return null;
  }
}

export function readRemoteTeamStatuses(home: string, node: string, entity: string): Record<string, RemoteTeamStatus> | null {
  try {
    const held = JSON.parse(readFileSync(remoteTeamsPath(home, node), 'utf8')) as Record<string, { team_statuses?: unknown }>;
    return parseRemoteTeamStatuses(held[entity]?.team_statuses) ?? null;
  } catch {
    return null;
  }
}

export const LEAD_ROUTE_NOT_CONFIGURED = 'cross-machine lead route not configured';

/** The last advertised team names on the entity's configured peers. This is diagnostic
 * evidence only. Admission still requires a host signature and the receiver's registry. */
export function knownRemoteTeams(home: string, entity: string, now: Date): Set<string> {
  const sources = resolveAlarmSources(home, entity, now);
  return new Set(sources.ok ? sources.nodes.flatMap(({ node }) => readRemoteTeams(home, node, entity) ?? []) : []);
}

/** The entity main orchestrator this call stands as, placed, or null.
 *  When `origin` is set, the call is made by a project's grand orchestrator on the same machine,
 *  carried over the entity's existing ssh route with `--for <seat>@<team>`. */
export type PlacedMain = { entity: string; seat: string; team: string; machine: string; origin?: { seat: string; team: string } };

export function placedEntityMain(home: string, io: Pick<Io, 'cwd' | 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>): PlacedMain | null {
  const placed = placedCallerTeam(home, io);
  if (placed === null || placed.entity === null || placed.project !== placed.entity) return null;
  let teams: ReturnType<typeof readTeams>;
  try {
    teams = readTeams(home);
  } catch {
    return null;
  }
  const id = placed.id ?? teamIdOf(placed.root);
  const main = entityOrchestratorOf(teams, id);
  if (main === null || main.team !== id) return null;
  const caller = callerOf(io, placed.session);
  if (caller.kind !== 'seat' || caller.name !== main.seat) return null;
  return { entity: placed.entity, seat: main.seat, team: placed.project, machine: defaultMachineName() };
}

/** A project's grand orchestrator on this machine: the placed lead of a team whose own name
 *  equals its project (`projectId === null || projectId === projectIdOf(project)`), in an entity
 *  whose main orchestrator is registered here. Returns a `PlacedMain` carrying the entity main's
 *  `--as` identity and the grand orchestrator as `origin`. */
export function placedProjectGrandOrchestrator(home: string, io: Pick<Io, 'cwd' | 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>): PlacedMain | null {
  const placed = placedCallerTeam(home, io);
  if (placed === null || placed.entity === null || placed.project === placed.entity) return null;
  let ownProjectId: string;
  try {
    ownProjectId = projectIdOf(placed.project);
  } catch {
    return null;
  }
  if (placed.projectId !== null && placed.projectId !== ownProjectId) return null;
  const leads = placed.roster.filter((entry) => entry.leads === true);
  const caller = callerOf(io, placed.session);
  if (caller.kind !== 'seat' || leads.length !== 1 || caller.name !== leads[0]!.seat) return null;
  let teams: ReturnType<typeof readTeams>;
  try {
    teams = readTeams(home);
  } catch {
    return null;
  }
  const id = placed.id ?? teamIdOf(placed.root);
  const main = entityOrchestratorOf(teams, id);
  if (main === null) return null;
  const mainTeam = teams[main.team]?.project;
  if (mainTeam === undefined) return null;
  return {
    entity: placed.entity,
    seat: main.seat,
    team: mainTeam,
    machine: defaultMachineName(),
    origin: { seat: caller.name, team: placed.project },
  };
}

export type RemoteRoute = { node: string; target: string; main: PlacedMain };

/** A registry name reserves the local route only while its team is running here. Registry
 * read failures propagate: an unreadable local registry never licenses a remote fallback. */
export function hasRunningLocalTeam(home: string, scope: string, now: Date): boolean {
  return findTeams(home, scope).some((team) => team.lifecycle === 'running')
    || findTeamsByPreviousName(home, scope, now).some(({ team }) => team.lifecycle === 'running');
}

/**
 * The machine a `<seat>@<team>` spec of the placed entity main orchestrator goes to: a team this
 * machine does not register, on one of the entity's machines. Null when the send is not this
 * route's (the team is here, the spec is not an address, the caller is not the placed main
 * orchestrator, or the entity lists no machine); a refusal when it is, but no one machine can be
 * named.
 */
/** A peer hint is diagnostic only: local resolution never depends on policy/cache reads. */
export function localPeerAddressNote(home: string, entity: string | null, target: string, team: string, now: Date): string | null {
  if (entity === null) return null;
  try {
    const sources = resolveAlarmSources(home, entity, now);
    if (!sources.ok) return null;
    const peers = [...new Set(sources.nodes.filter(one => one.node !== defaultMachineName()
      && readRemoteTeams(home, one.node, entity)?.includes(team) === true).map(one => one.node))].sort();
    if (peers.length === 0) return null;
    return `note: ${plainLine(team)} also runs on ${peers.join(', ')}; use ${peers.map(node => `${plainLine(target)}@${plainLine(team)}@${node}`).join(' or ')} to reach ${peers.length === 1 ? 'it' : 'them'}`;
  } catch { return null; }
}

/** One refusal for a bare address with verified candidates on different remote machines. */
export function machineAddressAmbiguity(target: string, team: string, nodes: readonly string[]): { refused: string } {
  const addresses = [...new Set(nodes)].sort().map(node => `${target}@${team}@${node}`);
  return { refused: `${target}@${team}: ambiguous across machines; use ${addresses.join(' or ')}; nothing was sent` };
}

export function remoteRouteOf(home: string, io: Pick<Io, 'cwd' | 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>, spec: string, now: Date): RemoteRoute | { refused: string } | null {
  const parsed = parseSpec(spec);
  if ('error' in parsed || parsed.kind !== 'at') return null;
  if (parsed.node === defaultMachineName()) return null;
  // Bare addresses retain the pre-selector local-first rule, for every caller.
  if (parsed.node === undefined) {
    try { if (hasRunningLocalTeam(home, parsed.scope, now)) return null; }
    catch { return { refused: `${spec}: the local registry cannot be read; nothing was sent` }; }
  }
  const main = placedEntityMain(home, io) ?? placedProjectGrandOrchestrator(home, io);
  if (main === null) return null;
  const sources = resolveAlarmSources(home, main.entity, now);
  if (!sources.ok) return parsed.node === undefined ? null : { refused: `${spec}: ${sources.why}; nothing was sent` };
  if (parsed.node !== undefined) {
    // The selector chooses only among the admitted entity's existing peer routes. It never
    // supplies a transport target, caller identity or a new admission rule.
    const peer = sources.nodes.find(one => one.node === parsed.node);
    return peer === undefined
      ? { refused: `${spec}: machine ${parsed.node} is not an alarm source of entity ${main.entity}; nothing was sent` }
      : { node: peer.node, target: peer.target, main };
  }
  const holding = sources.nodes.filter(one => readRemoteTeams(home, one.node, main.entity)?.includes(parsed.scope) === true);
  if (holding.length === 1) return { node: holding[0]!.node, target: holding[0]!.target, main };
  if (holding.length > 1) return machineAddressAmbiguity(parsed.target, parsed.scope, holding.map(one => one.node));
  if (sources.nodes.length === 0) return null;
  if (sources.nodes.length === 1) return { node: sources.nodes[0]!.node, target: sources.nodes[0]!.target, main };
  return { refused: `${spec}: no machine of entity ${main.entity} has said it holds team ${parsed.scope} yet (the alarm pull learns each machine's teams); nothing was sent` };
}

/** The arguments of a remote send, as the other machine's `team remote-main send` reads them. */
export function remoteSendArgs(main: PlacedMain, spec: string, options: { subject?: string; dryRun?: boolean; json: boolean }): string[] {
  const parsed = parseSpec(spec);
  const destination = !('error' in parsed) && parsed.kind === 'at' ? `${parsed.target}@${parsed.scope}` : spec;
  return [
    'send', destination, '--entity', main.entity, '--as', `${main.seat}@${main.team}`, '--from-machine', main.machine,
    ...(main.origin === undefined ? [] : ['--for', `${main.origin.seat}@${main.origin.team}`]),
    '--stdin',
    ...(options.subject === undefined || options.subject === '' ? [] : ['--subject', options.subject]),
    ...(options.dryRun === true ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
}

/** Prints one remote call's ending, and returns this command's exit. */
export function reportRemote(io: Pick<Io, 'stdout' | 'stderr'>, command: string, node: string, ran: ReturnType<RemoteMainRun>): number {
  if (!ran.ok) {
    io.stderr(`team ${command}: the call to machine ${node} failed: ${ran.why}; ${ran.sent === false ? 'nothing was sent' : 'it is not sent again'}\n`);
    // exit: remote-main.ssh-failed
    return 1;
  }
  if (ran.stdout !== '') io.stdout(ran.stdout.endsWith('\n') ? ran.stdout : `${ran.stdout}\n`);
  if (ran.stderr.trim() !== '') io.stderr(ran.stderr.endsWith('\n') ? ran.stderr : `${ran.stderr}\n`);
  io.stderr(`team ${command}: through machine ${node} over ssh (exit ${String(ran.code)})\n`);
  return ran.code;
}

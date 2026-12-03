import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readWithPs } from '../caller.ts';
import { admitOwnerAction, createOwnerActionRequest, OWNER_ACTION_ID_PATTERN, readOwnerActionRecord } from '../client/owner-action.ts';
import { headOf } from '../client/owner-action-step.ts';
import { ownerSeatHelperPath, readOwnerSeat, systemOwnerSeatKeyStore } from '../client/owner-seat.ts';
import { actionRequestsFolder } from '../client/team-create.ts';
import type { SelfRequest } from '../commands/restart.ts';
import type { runUp, UpSources } from '../commands/up.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { TeamFile } from '../file/types.ts';
import { mkdirSync } from '../host/guarded-fs.ts';
import type { Io } from '../io.ts';
import { channelLaunchFallback, claudeChannelSeat } from '../mcp/launch-config.ts';
import { profileFor } from '../profiles/profile.ts';
import { recordedSeatSession } from '../registry/resume.ts';
import { teamIdOf } from '../registry/teams.ts';
import { isMainOrchestrator } from '../send/main-pane-fallback.ts';
import { readState } from '../state.ts';
import { readScreen } from '../watch/screen.ts';
import { processStartOf } from './codex-endpoint.ts';
import { loadTeamLaunchers } from './resolve-flag.ts';
import { restoreLifecycleProblem } from './restore-lifecycle.ts';
import { acquireRunLock } from './run-lock.ts';
import { managedRestoreReading } from './managed-restore.ts';
import { recordManagedRestoreReach } from './restore-relaunch.ts';

const ACTION = 'team-owner-relaunch';
type Scope = { root: string; dir: string; team: TeamFile; sources: UpSources; launchFile?: string };
type Ticket = { id: string; binding: string; expires: string; closed?: true };
const folderOf = (dir: string) => join(dir, 'owner-channel-restore');
const pathOf = (dir: string, session: string) => join(folderOf(dir), `${session}.json`);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const answerExists = (home: string, id: string) => existsSync(join(actionRequestsFolder(home), `${id}.seat-answer.json`));

function restartRefusal(text: string): { id?: string; message?: string } {
  try { return (JSON.parse(text) as { error?: { id?: string; message?: string } }).error ?? {}; }
  catch { return {}; }
}

function ticketOf(dir: string, session: string): Ticket | null {
  try {
    const text = readStateFile(pathOf(dir, session));
    if (text === null) return null;
    const value = JSON.parse(text) as Ticket;
    return OWNER_ACTION_ID_PATTERN.test(value.id) && typeof value.binding === 'string'
      && typeof value.expires === 'string' && Number.isFinite(Date.parse(value.expires)) ? value : null;
  } catch { return null; }
}

function writeTicket(dir: string, session: string, ticket: Ticket): void {
  mkdirSync(folderOf(dir), { recursive: true, mode: 0o700 });
  writeStateFile(pathOf(dir, session), `${JSON.stringify(ticket)}\n`);
}

/** Snapshot the user's exact pane and CLI without reading any process arguments. */
function targetOf({ root, dir, team, sources }: Scope) {
  const { home, launch } = sources;
  if (!isMainOrchestrator(team, team.orchestrator) || team.entity !== readOwnerSeat(home)?.entity || launch === undefined) return null;
  const seat = team.seats.find((row) => row.name === team.orchestrator);
  if (seat === undefined || !claudeChannelSeat(seat) || seat.parked || channelLaunchFallback(team, seat, root, home) !== undefined) return null;
  const state = readState(dir).sessions[team.session];
  const row = state?.seats[seat.name];
  if (row?.stage !== 'ready' || row.pane === undefined || row.launched === undefined) return null;
  const session = recordedSeatSession({ home, root, herdrSession: team.session, seat, state: row });
  if (session.kind !== 'bound' || session.recorded.pane !== row.pane || session.recorded.seatHandle !== row.id) return null;
  const conversation = session.recorded.sessionId;
  const launched = JSON.stringify(row.launched);
  const launcher = seat.launcher === undefined ? null : loadTeamLaunchers(root);
  const recipe = digest({ seat, launcher: launcher === null ? null : [...launcher.launchers], diagnostics: launcher?.diagnostics });
  const base = [
    `seat=${seat.name}`, `label=${seat.nickname ?? seat.label}`, `session=${team.session}`, `pane=${row.pane}`, `conversation=${conversation}`,
    `team-id=${teamIdOf(root)}`, `recipe=${recipe}`,
  ];
  const handoff = managedRestoreReading({ dir, root, session: team.session, team, sources }, seat);
  if (handoff.kind === 'ready' && handoff.target.id === conversation) {
    const { generation, shell, born, workspace } = handoff.target;
    return {
      seat: seat.name, pane: row.pane, conversation, launched, idle: true, handoff: generation,
      words: [...base, `launch=${digest([row.id, launched, workspace, generation, shell, born])}`],
    };
  }
  if (handoff.kind === 'hold' || row.channel_launch !== false) return null;
  const agents = sources.agents(team.session)?.filter((one) => one.name === seat.name || one.pane === row.pane);
  const agent = agents?.length === 1 ? agents[0] : undefined;
  if (agent?.name !== seat.name || agent.pane !== row.pane || agent.workspace !== row.workspace || agent.session !== conversation) return null;
  const processes = launch.processInfo?.(team.session, row.pane, true);
  if (processes === undefined || processes === null) return null;
  const profile = profileFor(seat.cli);
  const readProcess = launch.readProcess ?? readWithPs;
  const start = launch.processStartOf ?? processStartOf;
  const claudes = processes.foreground.filter((pid) => profile?.processNames.includes(readProcess(pid)?.name ?? ''));
  const cli = claudes.length === 1 ? claudes[0] : undefined;
  const shellBorn = start(processes.shell);
  const cliBorn = cli === undefined ? null : start(cli);
  if (shellBorn === null || cliBorn === null || cliBorn < shellBorn) return null;
  const words = [...base, `launch=${digest([row.id, launched, state?.briefs?.[seat.name], agent.workspace, processes.shell, shellBorn, cli, cliBorn])}`];
  return { seat: seat.name, pane: row.pane, conversation, launched, words, idle: agent.status === 'idle' || agent.status === 'done' };
}

/** The restore sweep offers one card, under the same lock as session mutators. */
export function offerOwnerChannelRestore(scope: Scope): 'ready' | 'wait' | 'unavailable' {
  const { root, dir, team, sources } = scope;
  const owner = readOwnerSeat(sources.home);
  if (owner === null || owner.entity !== team.entity) return 'unavailable';
  const lock = acquireRunLock(dir, team.session);
  if ('held' in lock) return 'wait';
  try {
    const target = targetOf(scope);
    if (target === null) return 'wait';
    const head = headOf(root);
    const binding = digest([head, target.words]);
    const pending = ticketOf(dir, team.session);
    const at = sources.now?.() ?? new Date();
    if (pending?.binding === binding) {
      if (pending.closed) return 'unavailable';
      if (answerExists(sources.home, pending.id) || Date.parse(pending.expires) > at.getTime()) return 'ready';
    }
    const made = createOwnerActionRequest(sources.home, {
      actions: [ACTION], root, team: team.project, head, args: { [ACTION]: target.words }, requestedBy: 'TeamCLI restore',
    }, at);
    if (!made.ok || made.record.expires_at === null) return 'wait';
    writeTicket(dir, team.session, { id: made.record.request_id, binding, expires: made.record.expires_at });
    return 'ready';
  } finally { lock.release(); }
}

/** The heartbeat spawns no child for an unanswered card until it needs renewal. */
export function ownerChannelRestoreDue(home: string, dir: string, session: string, now: number): boolean {
  const ticket = ticketOf(dir, session);
  return ticket !== null && !ticket.closed && (now >= Date.parse(ticket.expires) || answerExists(home, ticket.id));
}

/** The same child that runs idle restart requests carries out a signed owner-pane relaunch. */
export async function runOwnerChannelRestore(
  scope: Scope, restart: (argv: string[], io: Io, request: SelfRequest) => Promise<number>, up?: typeof runUp,
): Promise<string[]> {
  const { root, dir, team, sources, launchFile } = scope;
  const { home } = sources;
  const ticket = ticketOf(dir, team.session);
  if (ticket === null || ticket.closed) return [];
  const close = (): void => {
    const lock = acquireRunLock(dir, team.session);
    if ('held' in lock) return;
    try {
      if (ticketOf(dir, team.session)?.id === ticket.id) writeTicket(dir, team.session, { ...ticket, closed: true });
    } finally { lock.release(); }
  };
  const now = () => sources.now?.() ?? new Date();
  const target = targetOf(scope);
  const head = headOf(root);
  if (target === null || digest([head, target.words]) !== ticket.binding) {
    close();
    return ['owner relaunch withdrawn because the pane, conversation or launch changed'];
  }
  if (Date.parse(ticket.expires) <= now().getTime()) {
    if (answerExists(home, ticket.id)) close();
    else offerOwnerChannelRestore(scope);
    return [];
  }
  if (!answerExists(home, ticket.id)) return [];
  if (restoreLifecycleProblem(home, root, team.project) !== null) return [];
  const record = readOwnerActionRecord(home, ticket.id);
  if (typeof record === 'string' || record.expires_at !== ticket.expires) { close(); return []; }
  const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(home));
  const ask = { action: ACTION, root, team: team.project, head, words: target.words } as const;
  const approved = admitOwnerAction(home, ticket.id, { ...ask, claim: false }, store, now());
  if (!approved.ok) { close(); return [approved.why]; }
  const screen = sources.launch?.paneText(team.session, target.pane);
  if (!target.idle || (target.handoff === undefined && (!screen || readScreen('claude-code', screen).kind !== 'idle'))) return [];
  const out: string[] = [];
  const io: Io = {
    cwd: root, env: { ...process.env }, caller: { kind: 'owner' }, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false,
    stdout: (text) => out.push(text), stderr: (text) => out.push(text),
  };
  delete io.env.HERDR_PANE_ID;
  let spent = false;
  const claim = (): boolean => {
    const current = readTeamConfig(root, { home, ...(launchFile === undefined ? {} : { file: launchFile }) });
    const held = ticketOf(dir, team.session);
    if (!current.ok || current.team.session !== team.session || held?.id !== ticket.id || held.closed
      || restoreLifecycleProblem(home, root, current.team.project) !== null) return false;
    const live = targetOf({ ...scope, team: current.team });
    const at = now();
    if (live === null || digest([headOf(root), live.words]) !== ticket.binding || Date.parse(ticket.expires) <= at.getTime()) return false;
    spent = admitOwnerAction(home, ticket.id, { ...ask, claim: true }, store, at).ok;
    return spent && Date.parse(ticket.expires) > now().getTime();
  };
  const fileArgs = launchFile === undefined ? [] : ['--file', launchFile];
  const exit = target.handoff === undefined
    ? await restart([target.seat, '--resume', target.conversation, '--session', team.session, '--json', ...fileArgs], io, {
      seat: target.seat, pane: target.pane, conversation: target.conversation, launched: target.launched,
      restoreChannel: true, ownerRestore: claim,
    })
    : await up?.([target.seat, '--json', ...fileArgs], io, sources, {
      caller: { kind: 'owner' }, restore: true, restoreMissingOnly: true, nonInteractive: true,
      expectedSession: team.session, ownerHandoff: { seat: target.seat, generation: target.handoff, claim },
      onHandoffRestored: (seat) => recordManagedRestoreReach(dir, team.session, seat, now()),
    }) ?? 1;
  // An approved shell handoff whose prerequisite changed is tried again under the same signed
  // answer while it remains valid. The shell's own binding is rechecked on every attempt.
  if (target.handoff !== undefined && !spent) return [];
  const refusal = restartRefusal(out.join(''));
  if (!spent && (refusal.id === 'restart.deferred' || refusal.id === 'restart.run-lock')) return [];
  close();
  return [exit === 0 ? `${target.seat}: relaunched with the owner's one-time answer`
    : `${target.seat}: owner relaunch stopped (${refusal.message ?? `exit ${exit}`})`];
}

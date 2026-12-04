// After a restore pass: bring each restored Claude seat back through its launch line, then
// confirm it can receive.
//
// The terminal host resumes a seat's conversation without its launch line, so the restore
// re-tie records `channel_launch: false` and the seat's channel push reaches nothing. Here, after
// the pass released its run lock, each such seat whose launch carries the channel flag (its line
// names it, or the launch planning puts it on) is restarted with `team restart <seat> --resume <its conversation>` through the restart command
// itself, one at a time, only while the load guard lets a launch through and only when herdr
// reads it idle with an empty prompt (no unsent text, no dialog). A working seat is left for a
// later pass. A person's pane is never restarted, and neither is the entity's main orchestrator,
// which runs in the owner's own pane: the owner is told the one restart to approve.
//
// The reach check follows: a restored seat counts as reachable once its channel is proven (a
// proving ack from its live listener, src/queue/resend.ts). A relaunched seat with no ack yet
// gets the channel proof probe (src/queue/channel-probe.ts). One still unproven
// `CHANNEL_OVERDUE_MS` after its relaunch (or after the pass first found it, when it was not
// relaunched) is said once to the team's lead as "unreachable after restore: <reason>", and
// `team doctor` fails it until it is proven. After a real boot every unproven Claude seat gets
// one probe, whether or not a record says it was restored; a daemon restart in the same boot
// probes nobody.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Caller } from '../caller.ts';
import type { SelfRequest } from '../commands/restart.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { isLeadSeat } from '../file/sections/lead.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { mkdirSync } from '../host/guarded-fs.ts';
import type { Io } from '../io.ts';
import { readState, updateState, withLock, type SeatState } from '../state.ts';
import { seatProcessVerdict } from './identity.ts';
import { readScreen } from '../watch/screen.ts';
import { launchLimit } from '../watch/machine.ts';
import { quotaSeat, accountQuotaHold } from '../quota/account-hold.ts';
import { CHANNEL_OVERDUE_MS, type ChannelUnproven } from '../queue/resend.ts';
import { isMainOrchestrator } from '../send/main-pane-fallback.ts';
import { channelLaunchFallback, claudeChannelSeat } from '../mcp/launch-config.ts';
import type { UpSources } from '../commands/up.ts';
import { offerOwnerChannelRestore } from './owner-channel-restore.ts';

/** One seat's restore mark: the launch identity it describes, since when, and what was done. */
type Mark = { launched: string; at: string; relaunched: boolean; reported?: true; managed?: true; lossTold?: true; awaitingOwner?: true };
type Marks = Record<string, Mark>;

export type RestoreRelaunchDeps = {
  /** Runs the idle-only restart under the session lock; the exit code. */
  restart: (argv: string[], io: Io, request: SelfRequest) => Promise<number>;
  /** Why the seat's channel is not proven, or null when it is. */
  unproven: (seat: string) => ChannelUnproven | 'no message key' | null;
  /** Places one channel proof probe for the seat, unless one is already waiting. */
  probe: (seat: string, restoreGeneration?: string) => boolean | void;
  /** Writes one signed notice to the lead; a second write with the same id finds the first. */
  notify: (input: { lead: string; body: string; id: string }) => boolean;
  /** Sends a lead loss to the operators and owner relay before its own restart runs. */
  notifyLeadLoss?: (input: { seat: string; body: string; id: string; at: string }) => boolean;
  /** Whether this pass follows a real boot of the machine (`noteBootSeen`). A daemon restart in
   *  the same boot is not one, so it costs no seat a turn. */
  afterBoot?: () => Promise<boolean>;
};

export type RelaunchPass = {
  /** What was done and said, for the pass's summary line. */
  lines: string[];
  /** Why the route should be passed again (a seat working, the load, a proof still awaited). */
  pending: string | null;
  /** Managed channel proof belongs to the handoff poll, alongside any bounded retry. */
  managedPending?: string;
};

const marksPath = (dir: string, session: string): string => join(dir, 'restore-reach', `${session}.json`);

function readMarks(dir: string, session: string): Marks {
  try {
    const text = readStateFile(marksPath(dir, session));
    const parsed = text === null ? null : JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Marks : {};
  } catch {
    return {};
  }
}

function updateMarks(dir: string, session: string, edit: (marks: Marks) => void): void {
  const folder = join(dir, 'restore-reach');
  mkdirSync(folder, { recursive: true });
  withLock(folder, () => {
    const marks = readMarks(dir, session);
    edit(marks);
    writeStateFile(marksPath(dir, session), `${JSON.stringify(marks, null, 2)}\n`);
  });
}

const identity = (launched: unknown): string => JSON.stringify(launched ?? null);

/** Finishing a waiting launch can discard its optional CLI anchor. The shell, CLI
 * processes and their births must still match the launch the owner saw. */
function matchesMark(mark: Mark, launched: SeatState['launched']): boolean {
  if (mark.launched === identity(launched)) return true;
  if (mark.awaitingOwner !== true || launched === undefined || launched.cli_start === undefined) return false;
  try {
    const before = JSON.parse(mark.launched) as NonNullable<SeatState['launched']>;
    return before.shell === launched.shell && identity(before.cli) === identity(launched.cli)
      && identity(before.cli_start) === identity(launched.cli_start);
  } catch { return false; }
}

export function managedRestoreReachDue(dir: string, session: string): boolean {
  const pending = Object.entries(readMarks(dir, session)).filter(([, mark]) => mark?.managed === true && mark.reported !== true);
  if (pending.length === 0) return false;
  try {
    const seats = readState(dir).sessions[session]?.seats;
    return pending.some(([name, mark]) => {
      const row = seats?.[name];
      return (row?.stage === 'ready' || row?.waiting?.state === 'waiting-owner')
        && row.channel_launch === true && matchesMark(mark, row.launched);
    });
  } catch { return false; }
}

export function recordManagedRestoreReach(dir: string, session: string, name: string, now: Date, awaitingOwner = false): void {
  const seat = readState(dir).sessions[session]?.seats[name];
  if ((seat?.stage !== 'ready' && !(awaitingOwner && seat?.waiting?.state === 'waiting-owner'))
    || seat?.launched === undefined || seat.channel_launch !== true) return;
  updateMarks(dir, session, (marks) => {
    marks[name] = { launched: identity(seat.launched), at: now.toISOString(), relaunched: true, managed: true,
      ...(awaitingOwner ? { awaitingOwner: true } : {}) };
  });
}

/** Resume the existing waiting step for an owner answer on a self-relaunched channel. */
export function waitingChannelRestore(dir: string, session: string, name: string, row: SeatState): boolean {
  if (row.waiting?.state !== 'waiting-owner' || row.channel_launch !== true) return false;
  const mark = readMarks(dir, session)[name];
  return mark?.managed === true && matchesMark(mark, row.launched);
}

/** A UUID-shaped id, stable for this seat's mark: a retry finds the first notice. */
function markNoticeId(root: string, session: string, seat: string, at: string): string {
  const hex = createHash('sha256').update(`unreachable-after-restore\0${root}\0${session}\0${seat}\0${at}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function leadChannelLoss(root: string, session: string, project: string, seat: string, launched: string, at: string) {
  return {
    seat, at, id: markNoticeId(root, session, `${seat}:lead-loss`, launched),
    body: `${project}: ${seat} resumed without its launch line, so its channel push is off and mail stays in its inbox. Its own session-start check queues \`team restart ${seat} --self\`; the daemon resumes its recorded conversation at an empty idle prompt. Leave any dialog in the owner's pane for the owner.`,
  };
}

/** The entity's main orchestrator, which runs in the owner's own pane (send.ts permittedEventLegs). */
export function mainOrchestratorSeat(team: Pick<TeamFile, 'entity' | 'project' | 'orchestrator'>, seat: string): boolean {
  return isMainOrchestrator(team, seat);
}

/** How long after a new boot was first seen a restore pass still probes: its retries, not later. */
export const BOOT_PROBE_MS = 15 * 60_000;

/**
 * Whether this pass belongs to a boot first seen within `BOOT_PROBE_MS`. The first boot a root
 * ever records is not counted: nothing says the machine restarted. An unreadable id is no boot.
 */
export function noteBootSeen(dir: string, boot: string | null, nowMs: number): boolean {
  if (boot === null) return false;
  const path = join(dir, 'restore-reach', '.boot');
  let held: { boot?: unknown; at?: unknown } | null = null;
  try {
    const text = readStateFile(path);
    held = text === null ? null : JSON.parse(text) as { boot?: unknown; at?: unknown };
  } catch {
    held = null;
  }
  if (held !== null && held.boot === boot) return typeof held.at === 'number' && held.at > 0 && nowMs - held.at <= BOOT_PROBE_MS;
  const at = held === null ? 0 : nowMs;
  try {
    mkdirSync(join(dir, 'restore-reach'), { recursive: true });
    writeStateFile(path, `${JSON.stringify({ boot, at })}\n`);
  } catch {
    return false;
  }
  return at > 0;
}

/** The doctor's fail line for a restored seat still unproven past the bound, or null. */
export function unreachableAfterRestore(dir: string, session: string, seat: string, unproven: string | null, now: Date): string | null {
  if (unproven === null) return null;
  const mark = readMarks(dir, session)[seat];
  if (mark === undefined) return null;
  let held: SeatState['launched'];
  try { held = readState(dir).sessions[session]?.seats[seat]?.launched; } catch { return null; }
  if (!matchesMark(mark, held)) return null;
  if (now.getTime() - Date.parse(mark.at) <= CHANNEL_OVERDUE_MS) return null;
  return `${seat}: unreachable after restore: ${unproven}`;
}

/** Whether herdr reads the seat's pane idle with an empty prompt: no turn, no text, no dialog. */
export function idleNow(sources: UpSources, session: string, pane: string, cli: string): boolean {
  const agent = sources.agents(session)?.find((one) => one.pane === pane);
  if (agent === undefined || (agent.status !== 'idle' && agent.status !== 'done')) return false;
  const text = sources.launch?.paneText(session, pane) ?? null;
  return text !== null && text !== '' && readScreen(cli, text).kind === 'idle';
}

export async function relaunchRestoredSeats(input: {
  root: string; dir: string; session: string; team: TeamFile; sources: UpSources; caller: Caller;
  launchFile?: string; deps: RestoreRelaunchDeps; restoreGeneration?: string; managed?: { waiting: ReadonlySet<string>; restored: ReadonlySet<string> };
}): Promise<RelaunchPass> {
  const { root, dir, session, team, sources, deps } = input;
  const now = (): Date => sources.now?.() ?? new Date();
  const lines: string[] = [];
  const waits: string[] = [];
  const managedWaits: string[] = [];
  const marks = readMarks(dir, session);
  const changes = new Map<string, Mark | undefined>();
  const mark = (seat: string, next: Mark | undefined): void => { changes.set(seat, next); };
  let loadHeld: string | null = null;
  const seats = team.seats.filter((seat): seat is Seat => seat.cli === 'claude-code' && !seat.stopped && !seat.human && !seat.parked);
  // Only restore a seat that takes the channel under the launch planner's current rules.
  const carriesChannel = (seat: Seat): boolean => claudeChannelSeat(seat)
    && channelLaunchFallback(team, seat, root, sources.home) === undefined;
  for (const seat of seats) {
    if (input.managed?.waiting.has(seat.name)) continue;
    const quota = accountQuotaHold(sources.home, quotaSeat(root, session, seat), now().getTime()) !== undefined;
    // Re-read right before each decision: the restart before it changed the state.
    const held = readState(dir).sessions[session]?.seats[seat.name];
    if (held?.pane === undefined || held.launched === undefined || !held.agent_session) continue;
    let own = marks[seat.name];
    if (own !== undefined && !matchesMark(own, held.launched)) {
      // A mark for an earlier launch: the seat was launched since, so it says nothing now.
      mark(seat.name, undefined);
      own = undefined;
    }
    // A pane whose live process is not the recorded launch (a resume the restart rebind could not
    // prove) runs no launch line either: its record says so, as the re-tie would have, so the
    // send walk, the reach check and this relaunch take it the same way. This describes the live
    // process, whatever a later relaunch would carry, so it does not wait on relaunch eligibility.
    if (held.channel_launch !== false
      && seatProcessVerdict(held.launched, sources.launch?.processInfo?.(session, held.pane) ?? null) === 'replaced') {
      updateState(dir, (state) => {
        const one = state.sessions[session]?.seats[seat.name];
        if (one !== undefined && identity(one.launched) === identity(held.launched)) one.channel_launch = false;
      });
      held.channel_launch = readState(dir).sessions[session]?.seats[seat.name]?.channel_launch;
    }
    if (input.managed?.restored.has(seat.name) && held.channel_launch === true) {
      own = { launched: identity(held.launched), at: now().toISOString(), relaunched: true, managed: true };
      mark(seat.name, own);
    }
    const restored = held.channel_launch === false && carriesChannel(seat);
    if (restored && isLeadSeat(team, seat.name) && deps.notifyLeadLoss !== undefined) {
      if (own === undefined) {
        own = { launched: identity(held.launched), at: now().toISOString(), relaunched: false };
        mark(seat.name, own);
      }
      if (own.lossTold !== true) {
        const loss = leadChannelLoss(root, session, team.project, seat.name, own.launched, own.at);
        if (deps.notifyLeadLoss(loss)) {
          mark(seat.name, { ...own, lossTold: true });
          lines.push(loss.body);
        } else waits.push(`${seat.name}: its channel loss notice could not be written; tried again later`);
      }
      // A live lead queues its own restart. A managed bare-shell handoff has no lead process
      // and stays on the separately approved handoff path.
      continue;
    }
    if (quota) continue;
    if (restored && own?.relaunched !== true) {
      if (own === undefined) {
        own = { launched: identity(held.launched), at: now().toISOString(), relaunched: false };
        mark(seat.name, own);
      }
      if (mainOrchestratorSeat(team, seat.name)) {
        const offered = offerOwnerChannelRestore({
          root, dir, team, sources, ...(input.launchFile === undefined ? {} : { launchFile: input.launchFile }),
        });
        if (offered === 'wait') waits.push(`${seat.name} waits for proof to offer its relaunch on the owner page`);
        if (own.reported !== true) {
          const line = `${seat.name}: restored without its launch line, so its channel push is off. Only the owner can approve its relaunch on the owner page${offered === 'ready' ? '. Its card is ready' : ' once the restored pane and owner seat can be verified'}.`;
          lines.push(line);
          // A notice that was not written stays owed: the mark keeps its instant, so the next
          // pass writes it under the same id.
          if (team.orchestrator === '' || deps.notify({ lead: team.orchestrator, body: line, id: markNoticeId(root, session, seat.name, own.at) })) {
            mark(seat.name, { ...own, reported: true });
          } else {
            waits.push(`${seat.name}: its notice to the lead was not written; written on a later pass`);
          }
        }
        continue;
      }
      const machine = loadHeld === null ? sources.machine?.(root) : undefined;
      if (machine !== undefined) loadHeld = launchLimit(machine, team.machine, [], now().getTime());
      if (loadHeld !== null) {
        waits.push(`${seat.name} waits for the load guard (${loadHeld})`);
      } else if (!idleNow(sources, session, held.pane, seat.cli)) {
        waits.push(`${seat.name} is not idle at an empty prompt; relaunched on a later pass`);
      } else {
        const said: string[] = [];
        const env = { ...process.env };
        delete env.HERDR_PANE_ID;
        const io: Io = {
          cwd: root, env, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, caller: input.caller,
          stdout: (text) => said.push(text), stderr: (text) => said.push(text),
        };
        const argv = [seat.name, '--resume', held.agent_session, '--session', session, ...(input.launchFile === undefined ? [] : ['--file', input.launchFile])];
        const exit = await deps.restart(argv, io, {
          seat: seat.name, pane: held.pane, launched: identity(held.launched), conversation: held.agent_session, restoreChannel: true,
        });
        const after = readState(dir).sessions[session]?.seats[seat.name];
        if (exit === 0 && after?.launched !== undefined) {
          own = { launched: identity(after.launched), at: now().toISOString(), relaunched: true };
          mark(seat.name, own);
          // Through the line only when the new process carries the channel flag; a launch that fell
          // back without it is said as such, and the reach check reports it if it stays unproven.
          lines.push(after.channel_launch === true
            ? `${seat.name}: relaunched through its launch line with its conversation ${held.agent_session}`
            : `${seat.name}: restarted with its conversation ${held.agent_session}, but its new process carries no channel flag; the reach check reports it if it stays unreachable`);
        } else {
          const last = said.join('').split('\n').map((one) => one.trim()).filter((one) => one !== '').at(-1) ?? `exit ${String(exit)}`;
          waits.push(`${seat.name} not relaunched yet (${last})`);
        }
      }
    }
    if (input.restoreGeneration !== undefined && isLeadSeat(team, seat.name) && carriesChannel(seat) && !restored
      && deps.probe(seat.name, input.restoreGeneration) === false) waits.push(`${seat.name} waits for a listener to probe after terminal-host restore`);
    if (own === undefined || own.reported === true) continue;
    // The reach check: a proven channel ends the mark; otherwise the bound decides.
    if (held.waiting?.state === 'waiting-owner' && own.managed === true) {
      managedWaits.push(`${seat.name} waits for the owner's answer before channel proof`);
      continue;
    }
    const why = deps.unproven(seat.name);
    if (why === null) {
      mark(seat.name, undefined);
      continue;
    }
    if (own.relaunched && why === 'unproven since launch'
      && accountQuotaHold(sources.home, quotaSeat(root, session, seat), now().getTime()) === undefined) deps.probe(seat.name);
    if (now().getTime() - Date.parse(own.at) <= CHANNEL_OVERDUE_MS) {
      if (own.relaunched) (own.managed ? managedWaits : waits).push(`${seat.name} waits for its channel proof`);
      continue;
    }
    const line = `${seat.name}: unreachable after restore: ${why}`;
    lines.push(line);
    if (team.orchestrator === '' || deps.notify({ lead: team.orchestrator, body: line, id: markNoticeId(root, session, seat.name, own.at) })) {
      mark(seat.name, { ...own, reported: true });
    } else {
      (own.managed ? managedWaits : waits).push(`${seat.name}: its notice to the lead was not written; written on a later pass`);
    }
  }
  // After a real boot every Claude seat gets one probe through its own channel: a seat restored
  // without any record saying so is found here. The probe's own guard allows one per listener.
  if (await deps.afterBoot?.() === true) {
    for (const seat of seats) {
      if (accountQuotaHold(sources.home, quotaSeat(root, session, seat), now().getTime()) !== undefined) continue;
      const why = deps.unproven(seat.name);
      if (why === 'unproven since launch' || why === 'channel withdrawn') deps.probe(seat.name);
    }
  }
  if (changes.size > 0) {
    try {
      updateMarks(dir, session, (current) => {
        for (const [seat, next] of changes) {
          // A self-restart or handoff may have published a newer mark during the pane reads.
          if (JSON.stringify(current[seat]) !== JSON.stringify(marks[seat])) continue;
          if (next === undefined) delete current[seat];
          else current[seat] = next;
        }
      });
    } catch { lines.push('the restore reach marks could not be written'); }
  }
  return { lines, pending: waits.length === 0 ? null : waits.join('; '),
    ...(managedWaits.length === 0 ? {} : { managedPending: managedWaits.join('; ') }) };
}

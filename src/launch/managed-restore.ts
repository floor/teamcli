import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { UpSources } from '../commands/up.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { mkdirSync, unlinkSync } from '../host/guarded-fs.ts';
import { readTeams } from '../registry/teams.ts';
import { recordedSeatSession } from '../registry/resume.ts';
import { inspectRecordedCodexEndpoint } from '../daemon/presence/endpoint-record.ts';
import { channelLaunchEnabled } from '../mcp/channel.ts';
import { readState, type SeatState } from '../state.ts';
import { bareShellEmptyPrompt } from './bare-shell.ts';
import { paneHoldsOnlyShell } from './identity.ts';
import { sameGeneration } from './reboot-rebind.ts';
import { acquireSeatLock } from './seat-lock.ts';

type Scope = { root: string; dir: string; session: string; team: TeamFile; sources: UpSources };
type Anchor = { pane: string; workspace: string; id: string; previousBirth: number; generation: string };
export type ManagedRestore = Anchor & { shell: number; born: number; requireChannel: boolean; requireEndpoint: boolean };
export type ManagedReading = { kind: 'ordinary' | 'live' } | { kind: 'hold'; reason: string } | { kind: 'ready' | 'finishing'; target: ManagedRestore };

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const folder = (scope: Pick<Scope, 'dir' | 'session'>) => join(scope.dir, 'restore-handoff', scope.session);
const armed = (scope: Pick<Scope, 'dir' | 'session'>, name: string) => join(folder(scope), hash(name) + '.armed');
const receipt = (scope: Pick<Scope, 'dir' | 'session'>, generation: string) => join(folder(scope), generation + '.receipt');
function enrollmentOf(path: string, root: string): { generation: string; confirmed: boolean } | null {
  const text = readStateFile(path, 256, root);
  if (text === null) return null;
  const found = /^([0-9a-f]{64}):(pending|confirmed)$/.exec(text);
  if (found === null) throw new Error('the restore handoff enrollment is malformed');
  return { generation: found[1]!, confirmed: found[2] === 'confirmed' };
}
const stateOf = (scope: Pick<Scope, 'dir' | 'session'>, name: string) => readState(scope.dir).sessions[scope.session]?.seats[name];

function anchorOf(scope: Pick<Scope, 'root' | 'session'>, seat: Pick<Seat, 'name' | 'cli' | 'human' | 'stopped' | 'parked'>, held: SeatState | undefined): Anchor | null {
  if (seat.human || seat.stopped || seat.parked || held?.stage !== 'ready' || held.launched === undefined
    || !held.id || !held.pane || !held.workspace || !held.agent_session || !held.pane_shell_start || !held.launch_line) return null;
  const { pane, workspace, agent_session: id, pane_shell_start: previousBirth } = held;
  return { pane, workspace, id, previousBirth, generation: hash([
    scope.root, scope.session, seat.name, seat.cli, held.id, pane, workspace, id, held.launched,
    previousBirth, held.launch_line,
  ]) };
}

/** A host that will not accept the override keeps its existing restore behavior. Only a
 * verified live launch is eligible to change what Herdr saved for its pane. */
export async function armManagedRestore(scope: Omit<Scope, 'sources'> & { sources: Pick<UpSources, 'launch' | 'home' | 'codexThreads'>; only?: ReadonlySet<string> }): Promise<string[]> {
  const { sources, session, team } = scope;
  const launch = sources.launch;
  if (launch?.reportRestoreHandoff === undefined || launch.processStartOf === undefined) return [];
  const agents = launch.agents(session, true);
  if (agents === null) return [];
  const failed: string[] = [];
  for (const seat of team.seats) {
    if (scope.only !== undefined && !scope.only.has(seat.name)) continue;
    const held = stateOf(scope, seat.name);
    const anchor = anchorOf(scope, seat, held);
    if (anchor === null) continue;
    const agent = agents.find((one) => one.pane === anchor.pane && one.workspace === anchor.workspace && one.name === seat.name);
    if (agent?.agent == null || (agent.session !== undefined && agent.session !== anchor.id)) continue;
    let source = agent.sessionSource;
    if (source === undefined && seat.cli === 'codex' && agent.agent === 'codex' && held !== undefined) {
      const bound = recordedSeatSession({ home: sources.home, root: scope.root, herdrSession: session, seat, state: held });
      const endpoint = inspectRecordedCodexEndpoint(held.codex_endpoint, held.presence_binding);
      if (bound.kind !== 'bound' || bound.recorded.sessionId !== anchor.id || endpoint.kind !== 'ok') continue;
      const threads = await sources.codexThreads?.(endpoint.record.url);
      if (threads?.kind !== 'read' || threads.ids.length !== 1 || threads.ids[0] !== anchor.id) continue;
      source = 'herdr:codex';
    }
    if (source === undefined || !/^herdr:[a-z0-9_-]+$/.test(source)) continue;
    if (!sameGeneration(held?.launched, anchor.previousBirth, launch.processInfo?.(session, anchor.pane, true) ?? null, launch.processStartOf)) continue;
    const path = armed(scope, seat.name);
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const previous = enrollmentOf(path, scope.root);
      if (previous?.generation === anchor.generation && previous.confirmed) continue;
      // Record the intent before the host RPC. A lost answer can leave the override installed;
      // the restore must still require the receipt and must never fall back to a native resume.
      writeStateFile(path, `${anchor.generation}:pending`, { root: scope.root });
      if (!launch.reportRestoreHandoff(session, anchor.pane, agent.agent, source, anchor.id, receipt(scope, anchor.generation))) {
        failed.push(`${seat.name}: Herdr did not confirm the shell-only restore handoff`);
        continue;
      }
      writeStateFile(path, `${anchor.generation}:confirmed`, { root: scope.root });
      if (previous !== null && previous.generation !== anchor.generation) {
        try { unlinkSync(receipt(scope, previous.generation)); } catch { /* No receipt was left, or it will be ignored. */ }
      }
    } catch {
      failed.push(`${seat.name}: the shell-only restore handoff could not be recorded`);
    }
  }
  return failed;
}

export function managedRestoreReading(scope: Scope, seat: Seat): ManagedReading {
  const held = stateOf(scope, seat.name);
  if (seat.human || seat.stopped || seat.parked) return { kind: 'ordinary' };
  const anchor = anchorOf(scope, seat, held);
  const hold = (reason: string): ManagedReading => ({ kind: 'hold', reason });
  try {
    const path = armed(scope, seat.name);
    lstatSync(path);
    const generation = enrollmentOf(path, scope.root)?.generation;
    if (generation === undefined) return hold('its TeamCLI restore handoff record could not be read');
    if (anchor?.generation !== generation) {
      try {
        const handed = lstatSync(receipt(scope, generation));
        if (handed.isFile()) {
          // A managed launch may stop at launched/named while its ready or endpoint
          // proof is unavailable. Revisit that recorded CLI, never launch beside it.
          const launch = scope.sources.launch;
          const current = held === undefined ? null : anchorOf(scope, seat, { ...held, stage: 'ready' });
          const processes = launch?.processInfo?.(scope.session, held?.pane ?? '', true) ?? null;
          if ((held?.stage === 'launched' || held?.stage === 'named') && current !== null
            && launch?.processStartOf !== undefined && handed.nlink === 1 && handed.size === 0
            && handed.mtimeMs >= current.previousBirth
            && sameGeneration(held.launched, current.previousBirth, processes, launch.processStartOf)) {
            return { kind: 'finishing', target: { ...current, generation, shell: processes!.shell, born: current.previousBirth,
              requireChannel: held.channel_launch === true || channelLaunchEnabled(held.launch_line),
              requireEndpoint: held.codex_endpoint !== undefined } };
          }
          return hold('its last TeamCLI restore did not reach a verified ready prompt and its current CLI identity is not proven; restart the seat to record a fresh launch');
        }
      } catch { /* No prior handoff is waiting. */ }
      return { kind: 'ordinary' };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'ordinary' };
    return hold('its TeamCLI restore handoff record could not be read');
  }
  if (anchor === null) return { kind: 'ordinary' };
  const { sources, session } = scope;
  const launch = sources.launch;
  const processes = launch?.processInfo?.(session, anchor.pane, true) ?? null;
  const start = launch?.processStartOf;
  if (start !== undefined && sameGeneration(held?.launched, anchor.previousBirth, processes, start)) return { kind: 'live' };
  if (processes === null || start === undefined || !paneHoldsOnlyShell(processes)) return hold('its recorded pane is not at a bare shell for TeamCLI restore');
  const born = start(processes.shell);
  if (born === null || born <= anchor.previousBirth) return hold('a new shell in its recorded pane has not been proven');
  try {
    const file = lstatSync(receipt(scope, anchor.generation));
    if (!file.isFile() || file.nlink !== 1 || file.size !== 0 || file.mtimeMs < born) return hold('the terminal host handoff does not match the new shell');
  } catch {
    return hold('the terminal host has not handed back its recorded pane');
  }
  const panes = launch?.workspacePanes?.(session, anchor.workspace);
  if (panes == null || !panes.includes(anchor.pane)) return hold('its recorded pane is missing from its recorded workspace');
  const cwd = launch?.paneCwd?.(session, anchor.pane) ?? null;
  try {
    if (cwd === null || held?.start_cwd === undefined || realpathSync(cwd) !== realpathSync(held.start_cwd)) {
      return hold('its shell is no longer in its recorded start folder');
    }
  } catch {
    return hold('its recorded start folder could not be proven');
  }
  if (!bareShellEmptyPrompt(launch?.paneText(session, anchor.pane), undefined, cwd)) {
    return hold('its shell is not at an empty prompt');
  }
  return {
    kind: 'ready', target: {
      ...anchor, shell: processes.shell, born,
      requireChannel: held?.channel_launch === true || channelLaunchEnabled(held?.launch_line),
      requireEndpoint: held?.codex_endpoint !== undefined,
    },
  };
}

/** Keep a claim through launch and readback. The registered records and live host sessions
 * also cover conversations held by earlier passes and by unmanaged panes. */
export function checkManagedConversation(scope: Scope, seat: Seat, target: ManagedRestore): string | null {
  let records;
  try {
    const dirs = new Set([scope.dir, ...Object.values(readTeams(scope.sources.home)).map((row) => join(row.root, '.agents'))]);
    records = [...dirs].map((dir) => ({ dir, sessions: readState(dir).sessions }));
  } catch {
    return 'the machine’s registered seat records could not be checked for another claim on the conversation';
  }
  for (const { dir, sessions } of records) {
    for (const [session, state] of Object.entries(sessions)) {
      for (const [name, row] of Object.entries(state.seats)) {
        if (dir === scope.dir && session === scope.session && name === seat.name) continue;
        if (row.agent_session === target.id && (row.cli === undefined || row.cli === seat.cli)) {
          return 'another seat record claims its conversation';
        }
      }
    }
  }
  const live = scope.sources.hostSessions?.()?.filter((row) => row.running).map((row) => row.name);
  if (live == null || !live.includes(scope.session)) return 'the running terminal sessions could not be checked for another copy of the conversation';
  for (const session of live) {
    const agents = scope.sources.launch?.agents(session, true) ?? null;
    if (agents === null) return 'a running terminal session could not be checked for another copy of the conversation';
    for (const agent of agents) {
      if (agent.session !== target.id) continue;
      if (session !== scope.session || agent.pane !== target.pane
        || agent.workspace !== target.workspace || (agent.name !== null && agent.name !== seat.name)) {
        return 'another pane reports its conversation';
      }
    }
  }
  return null;
}

export function lockManagedConversation(home: string, id: string) {
  return acquireSeatLock(machineConfigDir(home), 'restore-conversations', hash(id));
}

/** A receipt wakes the sweep even when the daemon missed the terminal server's whole restart. */
export function managedHandoffDue(root: string, dir: string, session: string): boolean {
  const scope = { root, dir, session };
  try {
    const names = new Set(readdirSync(folder(scope)));
    if (![...names].some((name) => name.endsWith('.receipt'))) return false;
    const records = readState(dir).sessions[session]?.seats ?? {};
    return Object.entries(records).some(([name, row]) => {
      if (row.cli === undefined) return false;
      const anchor = anchorOf(scope, { name, cli: row.cli, stopped: false, parked: false }, row);
      return anchor !== null && names.has(`${anchor.generation}.receipt`)
        && enrollmentOf(armed(scope, name), root)?.generation === anchor.generation;
    });
  } catch {
    return false;
  }
}

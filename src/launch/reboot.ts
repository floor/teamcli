// A host restore can hand a seat back on a pane the record has never seen. The pane id is not
// the proof, and neither is the title: the running CLI and the conversation id are, read
// against the agent record. The same-pane reading stays in the placement module; this file
// only adds the new-id case and the two restores that follow it.
import { recordedCliAtPane } from '../placement/recorded-cli.ts';
import type { PaneProcesses } from '../herdr.ts';
import { reportedLiveAgent } from './agent.ts';
import { launchedIdentity, paneHoldsOnlyShell, seatProcessVerdict, type LaunchedIdentity } from './identity.ts';
import { channelLaunchEnabled } from '../mcp/channel.ts';
import { profileFor } from '../profiles/index.ts';
import { isNotStartedScreen } from '../profiles/profile.ts';
import { readAgents } from '../registry/agents.ts';
import { readScreen } from '../watch/screen.ts';

/** The dialog Codex shows when a front end does not share the server feature set. The sentence
 *  alone is not the dialog: the profile's startup screen is, option rows included. A working
 *  pane that quotes the sentence is not it. A relaunch never answers it. */
export const FEATURE_DIALOG = 'background server has incompatible feature settings';

export function featureDialog(screen: string | null): boolean {
  if (screen === null || screen === '') return false;
  if (!isNotStartedScreen(profileFor('codex'), screen)) return false;
  return readScreen('codex', screen).kind !== 'working';
}

/** Whether the pane may be closed for that dialog. The screen is the dialog, the process in
 *  front is this seat's own CLI, the pane holds the recorded conversation, and the seat is
 *  not working. Any miss leaves the pane as it is. */
export function featureDialogClose(input: {
  screen: string | null;
  cli: string;
  launched: LaunchedIdentity | undefined;
  processes: PaneProcesses | null;
  foreground: readonly string[] | null;
  liveSession: string | undefined;
  recordedSession: string | undefined;
  status?: string | null;
}): boolean {
  if (input.cli !== 'codex' || !featureDialog(input.screen)) return false;
  if (input.status === 'working') return false;
  if (input.recordedSession === undefined || input.recordedSession === '') return false;
  if (input.liveSession !== input.recordedSession) return false;
  const names = profileFor(input.cli)?.processNames ?? [];
  const verdict = seatProcessVerdict(input.launched, input.processes);
  if (verdict !== 'same' && verdict !== 'replaced') return false;
  if (launchedIdentity(input.processes) === null) return false;
  return reportedLiveAgent(input.foreground, names);
}

/** A channel seat adopted in place, when the launch cannot bring the inbox back. The one
 *  step is named; nothing is typed into the pane. */
export function channelRestoreStep(launch: string | undefined): string | null {
  if (!channelLaunchEnabled(launch)) return null;
  return 'its channel did not reconnect; the one step is to open /mcp in its pane';
}

export type RestoredPane = { pane: string; workspace: string };

/**
 * The one pane whose id is not the recorded one, whose running CLI is the seat's, and whose
 * conversation id is the one on the agent record. A title is never read. A pane the placement
 * module already ties to a record is not a new id. Zero matches and two matches are no match.
 */
export function restoredPaneByConversation(input: {
  home: string;
  session: string;
  seat: string;
  cli: string;
  recordedPane: string;
  recordedSession: string;
  agents: readonly { pane: string; session?: string; workspace: string }[];
  foreground: (pane: string) => readonly string[] | null;
  processes: (pane: string) => PaneProcesses | null;
}): RestoredPane | null {
  let records: ReturnType<typeof readAgents>;
  try {
    records = readAgents(input.home);
  } catch {
    return null;
  }
  const mine = records.filter((agent) =>
    agent.lifecycle !== 'retired'
    && agent.reach.seat === input.seat
    && agent.reach.session === input.session
    && agent.reach.agent_session === input.recordedSession,
  );
  if (mine.length !== 1) return null;
  const record = mine[0]!;
  if (record.cli !== input.cli) return null;
  const names = profileFor(record.cli)?.processNames ?? [];
  if (names.length === 0) return null;
  const hits: RestoredPane[] = [];
  for (const agent of input.agents) {
    if (agent.pane === input.recordedPane) continue;
    if (!agent.workspace) continue;
    if (agent.session !== input.recordedSession) continue;
    const foreground = input.foreground(agent.pane);
    if (foreground === null || !reportedLiveAgent(foreground, names)) continue;
    const processes = input.processes(agent.pane);
    if (processes === null) continue;
    const placed = recordedCliAtPane({
      home: input.home,
      session: input.session,
      pane: agent.pane,
      agentSession: agent.session,
      processes,
      foreground,
    });
    if (placed.kind !== 'absent') continue;
    hits.push({ pane: agent.pane, workspace: agent.workspace });
  }
  if (hits.length !== 1) return null;
  return hits[0]!;
}

export type AdoptedUnrecordedAgent = {
  seat: string;
  pane: string;
  workspace: string;
  cli: string;
  launched: LaunchedIdentity;
  agentSession?: string;
};

export type UnrecordedAgentSummary = {
  pane: string;
  workspace: string;
  name: string | null;
  agent: string | null;
};

export function formatUnrecordedUntouchedNote(untouched: readonly UnrecordedAgentSummary[]): string {
  if (untouched.length === 0) return '';
  const items = untouched.map((u) => `${u.name ?? 'unnamed'}${u.agent && u.agent !== '-' ? ` (${u.agent})` : ''} at ${u.pane}`);
  return `unrecorded left untouched: ${items.join(', ')}`;
}

/**
 * Classifies unrecorded running agents seen during a restore pass.
 * An agent is adopted ONLY when it uniquely matches a declared, active, unrecorded seat AND its
 * pane, workspace membership, live process table, and CLI foreground match that seat.
 * Every other unrecorded agent is returned in `untouched` so restore names it and leaves it alone.
 */
export function classifyUnrecordedRestoreAgents(input: {
  home: string;
  session: string;
  seats: readonly { name: string; cli: string; human?: boolean; stopped?: boolean }[];
  recorded: Readonly<Record<string, { pane?: string }>>;
  unknown: readonly { name: string | null; agent: string | null; pane: string; workspace: string; session?: string }[];
  uniqueSeatCwds?: ReadonlyMap<string, string>;
  workspacePanes?: (workspace: string) => readonly string[] | null;
  paneCwd?: (pane: string) => string | null;
  foreground?: (pane: string) => readonly string[] | null;
  processes?: (pane: string) => PaneProcesses | null;
}): { adopted: AdoptedUnrecordedAgent[]; untouched: UnrecordedAgentSummary[] } {
  const eligibleSeats = input.seats.filter(
    (seat) => !seat.human && !seat.stopped && !Object.hasOwn(input.recorded, seat.name),
  );
  const eligibleByName = new Map(eligibleSeats.map((seat) => [seat.name, seat]));
  const nameCounts = new Map<string, number>();
  for (const agent of input.unknown) {
    if (agent.name) nameCounts.set(agent.name, (nameCounts.get(agent.name) ?? 0) + 1);
  }
  let agentRecords: ReturnType<typeof readAgents> = [];
  try {
    agentRecords = readAgents(input.home);
  } catch {
    agentRecords = [];
  }

  const candidateBySeat = new Map<string, AdoptedUnrecordedAgent[]>();
  const matchedPanes = new Set<string>();

  for (const agent of input.unknown) {
    if (!agent.pane || !agent.workspace) continue;
    let seat: { name: string; cli: string } | undefined;
    if (agent.name !== null) {
      if (nameCounts.get(agent.name) === 1) seat = eligibleByName.get(agent.name);
    } else if (agent.session) {
      const hits = agentRecords.filter(
        (rec) =>
          rec.lifecycle !== 'retired'
          && rec.reach.session === input.session
          && rec.reach.agent_session === agent.session
          && rec.reach.seat !== undefined
          && eligibleByName.has(rec.reach.seat),
      );
      if (hits.length === 1 && hits[0]!.reach.seat !== undefined) {
        const candidate = eligibleByName.get(hits[0]!.reach.seat);
        if (candidate && hits[0]!.cli === candidate.cli) seat = candidate;
      }
    } else if (input.uniqueSeatCwds && input.paneCwd) {
      const cwd = input.paneCwd(agent.pane);
      if (cwd !== null) {
        const seatName = input.uniqueSeatCwds.get(cwd);
        if (seatName !== undefined) seat = eligibleByName.get(seatName);
      }
    }
    if (!seat) continue;

    // Pane membership, CLI foreground, and live process proof (all mandatory).
    if (input.workspacePanes) {
      const panes = input.workspacePanes(agent.workspace);
      if (panes === null || !panes.includes(agent.pane)) continue;
    }
    const names = profileFor(seat.cli)?.processNames ?? [];
    if (names.length === 0) continue;
    const fg = input.foreground?.(agent.pane) ?? null;
    if (fg === null || !reportedLiveAgent(fg, names)) continue;
    const procs = input.processes?.(agent.pane) ?? null;
    if (procs === null || paneHoldsOnlyShell(procs)) continue;
    const launched = launchedIdentity(procs);
    if (launched === null) continue;
    if (agent.session) {
      const placed = recordedCliAtPane({
        home: input.home,
        session: input.session,
        pane: agent.pane,
        agentSession: agent.session,
        processes: procs,
        foreground: fg,
      });
      if (placed.kind === 'refused' || (placed.kind === 'seat' && placed.name !== seat.name)) continue;
    }
    const list = candidateBySeat.get(seat.name) ?? [];
    list.push({
      seat: seat.name,
      pane: agent.pane,
      workspace: agent.workspace,
      cli: seat.cli,
      launched,
      ...(agent.session ? { agentSession: agent.session } : {}),
    });
    candidateBySeat.set(seat.name, list);
  }

  const adopted: AdoptedUnrecordedAgent[] = [];
  for (const list of candidateBySeat.values()) {
    if (list.length === 1) {
      adopted.push(list[0]!);
      matchedPanes.add(list[0]!.pane);
    }
  }
  const untouched: UnrecordedAgentSummary[] = input.unknown
    .filter((agent) => !matchedPanes.has(agent.pane))
    .map((agent) => ({
      pane: agent.pane,
      workspace: agent.workspace,
      name: agent.name,
      agent: agent.agent ?? null,
    }));
  return { adopted, untouched };
}

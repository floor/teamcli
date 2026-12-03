// Orphaned seat panes: a workspace `team` made for a seat that no seat record names any more.
//
// `up`, `add` and `restart` make a seat's workspace with the seat's own title
// (`workspaceLabel`) and its own start folder (`workspace create --cwd <folder> --label <title>`).
// A launch that failed after the create, or an earlier build's retry that made a second workspace
// instead of reusing its pane, leaves that workspace behind: its pane keeps a CLI running, the
// sidebar shows a second copy of the seat, and nothing closes it, because no record points at it.
// A host restart leaves more of them: the restored workspace of a seat whose record moved on, its
// pane a bare shell whose CLI has exited, still under the seat's title.
//
// The title is how `team` knows the workspace is its own: a workspace carrying no seat's title is
// never touched, whatever runs in it, since a person may have opened it.
//
// A pane is an orphan only when every one of these holds, read from the host and the records:
//   - its workspace carries the title of exactly one declared seat, and that seat is no human's:
//     a title `team` gives no seat, or one two seats share, is not a workspace `team` can say it
//     made for that seat;
//   - its cwd, as the host reports it (the agent row's, or the pane's own start folder when the
//     host lists no agent there, as for a shell whose CLI exited), is exactly one of the places
//     `team` starts this team's seats: that seat's own folders (its start folder, its worktree,
//     the start folder its record keeps), the team root, the team's lobby, or a seat's folder in
//     that lobby. A pane anywhere else stays;
//   - no seat record of any team in the session names the pane or its workspace, and no pane
//     this run is about to adopt, reuse or repair is in it;
//   - the host names it for no seat at all: a pane named for a human or for another seat is that
//     seat's, and one named for this seat is where the host holds the seat now (a host-moved
//     seat whose record has not caught up), never a leftover; and it is not the pane this
//     command runs in.
// A workspace is offered only when every pane in it is such an orphan, because the host's close
// takes the whole workspace. Anything the host could not read offers nothing.
//
// One such pane is not a leftover at all: the seat itself, when the seat's record names no live
// pane (a host restore can drop it) and the pane runs a CLI in the seat's own folder that is not
// proven to be another CLI than the seat's. Exactly one of them is the seat's pane, not
// recorded: `team register <seat> --pane <id>` re-attaches it. Two or more could each be the
// seat. Either way none of them is ever closed. Only a bare shell, a CLI in one of the team's
// shared places, or a CLI proven not to be the seat's stays an orphan.
//
// The close is the one `team` already makes of its own seat workspaces (`workspaceClose` through
// the launch host), re-proved from fresh readings immediately before it (`reproveOrphan`). No
// process is signalled here.
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { HerdrAgent, PaneProcesses } from '../herdr.ts';
import { processNameMatches } from '../clis.ts';
import { reportedAgentIsCli } from './agent.ts';
import { paneHoldsOnlyShell } from './identity.ts';
import type { SessionState } from '../state.ts';

/** A seat whose orphans are looked for: its name, its workspace title, and its own folders.
 *  `cli` and `processNames` are its declared CLI; `recorded` is the pane and workspace its record
 *  names, when it names one. */
export type OrphanSeat = {
  name: string;
  label: string;
  folders: readonly string[];
  cli?: string;
  processNames?: readonly string[];
  recorded?: { pane?: string; workspace?: string };
};

/** A pane that is the seat itself while the seat's record names no live pane: `alone` when it is
 *  the only such pane, so it is the seat's; otherwise one of several that could each be. */
export type UnrecordedSeatPane = { seat: string; pane: string; workspace: string; label: string; folder: string; alone: boolean };

/** Every declared seat of the team, as the label owner check needs it. */
export type OrphanDeclared = { name: string; label: string; human?: boolean };

/** One orphaned workspace: the seat it was made for, its id and title, its panes, and the folder
 *  they sit in. */
export type SeatOrphan = { seat: string; workspace: string; label: string; panes: string[]; folder: string };

/** The panes and workspaces records name: a seat's, a waiting seat's, the watch's, the Bus's. */
export type RecordNames = { panes: Set<string>; workspaces: Set<string> };

export type OrphanReads = {
  workspaces: readonly { id: string; label: string }[] | null;
  agents: readonly (Pick<HerdrAgent, 'pane' | 'workspace' | 'name' | 'cwd'> & { agent?: string | null })[] | null;
  workspacePanes(workspace: string): readonly string[] | null;
  /** The folder a pane was started in, for a pane the agent list carries no cwd for. Absent:
   *  such a pane has no folder to prove, and it stays. */
  paneCwd?(pane: string): string | null;
  /** The pane's process identity: a pane whose foreground is its own shell alone is a bare
   *  shell. Absent or unread: the pane is not proven bare. */
  processes?(pane: string): PaneProcesses | null;
  /** The pane's foreground program names. Absent or unread: its CLI is not proven to be another
   *  than the seat's. */
  foreground?(pane: string): readonly string[] | null;
};

function canonical(path: string): string {
  const at = resolve(path);
  try {
    return realpathSync(at);
  } catch {
    return at;
  }
}

/** Whether the host's cwd for a pane is exactly this folder: the same path once resolved, or the
 *  same folder on disk. A folder inside it is not it. */
export function sameFolder(cwd: string, folder: string): boolean {
  if (resolve(cwd) === resolve(folder)) return true;
  return canonical(cwd) === canonical(folder);
}

/** The pane and workspace every record of a session names. */
export function recordNames(sessions: readonly (SessionState | undefined)[]): RecordNames {
  const names: RecordNames = { panes: new Set(), workspaces: new Set() };
  const add = (pane: unknown, workspace: unknown): void => {
    if (typeof pane === 'string' && pane !== '') names.panes.add(pane);
    if (typeof workspace === 'string' && workspace !== '') names.workspaces.add(workspace);
  };
  for (const session of sessions) {
    if (session === undefined) continue;
    for (const held of Object.values(session.seats ?? {})) add(held.pane, held.workspace);
    add(session.watch?.pane, session.watch?.workspace);
    add(session.bus?.pane, session.bus?.workspace);
    add(session.watchdog?.pane, undefined);
  }
  return names;
}

/** A seat's own folders, absolute: each given one resolved against the root, duplicates dropped. */
export function ownFolders(root: string, folders: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const folder of folders) {
    if (folder === undefined || folder === '') continue;
    const at = isAbsolute(folder) ? resolve(folder) : resolve(root, folder);
    if (!out.includes(at)) out.push(at);
  }
  return out;
}

/** The seat a workspace title belongs to, or null when no declared seat, two of them, or a
 *  human's carries it. */
function ownerOf(label: string, declared: readonly OrphanDeclared[]): OrphanDeclared | null {
  const owners = declared.filter((seat) => seat.label === label);
  if (owners.length !== 1) return null;
  const owner = owners[0]!;
  return owner.human === true ? null : owner;
}

/**
 * The orphaned workspaces of `seats`, in the host's workspace order. `named` is every pane and
 * workspace a record of the session names, plus what this run is about to adopt, reuse or repair;
 * `keep` is the panes never closed whatever they hold (the pane this command runs in).
 */
export function seatOrphans(input: Parameters<typeof seatOrphanReading>[0]): SeatOrphan[] {
  return seatOrphanReading(input).orphans;
}

/** The orphans, and apart from them the panes that are the seat itself while its record names
 *  no live pane (`UnrecordedSeatPane`). Neither list's panes are in the other. */
export function seatOrphanReading(input: {
  seats: readonly OrphanSeat[];
  declared: readonly OrphanDeclared[];
  named: RecordNames;
  keep?: ReadonlySet<string>;
  /** The team's own places every seat may start in: its root, its lobby, a seat's lobby folder. */
  places?: readonly string[];
  reads: OrphanReads;
}): { orphans: SeatOrphan[]; seatPanes: UnrecordedSeatPane[] } {
  const { reads } = input;
  const none = { orphans: [], seatPanes: [] };
  if (reads.workspaces === null || reads.agents === null || input.seats.length === 0) return none;
  const agents = reads.agents;
  const out: SeatOrphan[] = [];
  const seatLike: Omit<UnrecordedSeatPane, 'alone'>[] = [];
  const recordLive = new Map<string, boolean>();
  for (const workspace of reads.workspaces) {
    if (input.named.workspaces.has(workspace.id)) continue;
    const owner = ownerOf(workspace.label, input.declared);
    if (owner === null) continue;
    const seat = input.seats.find((one) => one.name === owner.name);
    if (seat === undefined) continue;
    const folders = [...seat.folders, ...(input.places ?? [])];
    if (folders.length === 0) continue;
    const panes = reads.workspacePanes(workspace.id);
    if (panes === null || panes.length === 0) continue;
    let folder: string | undefined;
    let every = true;
    let mayBeSeat = false;
    for (const pane of panes) {
      const at = paneOrphanFolder(pane, workspace.id, folders, agents, reads, input.named, input.keep);
      if (at === null || (folder !== undefined && at !== folder)) {
        every = false;
        break;
      }
      folder = at;
      if (!recordLive.has(seat.name)) recordLive.set(seat.name, recordNamesLivePane(seat, agents, reads));
      if (recordLive.get(seat.name) === false && mayBeTheSeat(pane, at, seat, agents, reads)) mayBeSeat = true;
    }
    if (!every || folder === undefined) continue;
    if (mayBeSeat) {
      for (const pane of panes) seatLike.push({ seat: seat.name, pane, workspace: workspace.id, label: workspace.label, folder });
      continue;
    }
    out.push({ seat: seat.name, workspace: workspace.id, label: workspace.label, panes: [...panes], folder });
  }
  const seatPanes = seatLike.map((one) => ({ ...one, alone: seatLike.filter((other) => other.seat === one.seat).length === 1 }));
  return { orphans: out, seatPanes };
}

/** Whether the seat's record names a pane the host still holds. A record naming no pane, or one
 *  the host lists nowhere, does not. A host that cannot answer for the recorded workspace is read
 *  as holding it: nothing is then taken for the seat but its own record. */
function recordNamesLivePane(
  seat: OrphanSeat,
  agents: readonly Pick<HerdrAgent, 'pane'>[],
  reads: OrphanReads,
): boolean {
  const pane = seat.recorded?.pane;
  if (pane === undefined || pane === '') return false;
  if (agents.some((agent) => agent.pane === pane)) return true;
  if (seat.recorded?.workspace === undefined) return false;
  const panes = reads.workspacePanes(seat.recorded.workspace);
  return panes === null || panes.includes(pane);
}

/** Whether a pane could be the seat itself: in one of the seat's own folders (not a shared place
 *  of the team), not proven a bare shell, and its CLI not proven to be another than the seat's. */
function mayBeTheSeat(
  pane: string,
  folder: string,
  seat: OrphanSeat,
  agents: readonly (Pick<HerdrAgent, 'pane'> & { agent?: string | null })[],
  reads: OrphanReads,
): boolean {
  if (!seat.folders.includes(folder)) return false;
  const process = reads.processes?.(pane) ?? null;
  if (process !== null && paneHoldsOnlyShell(process)) return false;
  const names = seat.processNames ?? [];
  const reported = agents.find((agent) => agent.pane === pane)?.agent ?? null;
  if (seat.cli !== undefined && reportedAgentIsCli(reported, seat.cli, names)) return true;
  const foreground = reads.foreground?.(pane) ?? null;
  if (foreground === null || foreground.length === 0) return true;
  // A readable foreground with none of the seat's CLI names in it is another program.
  return foreground.some((name) => processNameMatches(name, names));
}

/** The seat folder one pane sits in when it is an orphan of `seat`, or null when it is not. */
function paneOrphanFolder(
  pane: string,
  workspace: string,
  folders: readonly string[],
  agents: readonly Pick<HerdrAgent, 'pane' | 'workspace' | 'name' | 'cwd'>[],
  reads: Pick<OrphanReads, 'paneCwd'>,
  named: RecordNames,
  keep: ReadonlySet<string> | undefined,
): string | null {
  if (named.panes.has(pane) || keep?.has(pane) === true) return null;
  const rows = agents.filter((agent) => agent.pane === pane);
  if (rows.length > 1) return null;
  const row = rows[0];
  if (row !== undefined && (row.workspace !== workspace || row.name !== null)) return null;
  // The agent row's cwd, or — for a pane the host lists no agent in, a shell whose CLI exited —
  // the folder the pane itself was started in. A pane with neither is not proven anywhere.
  const cwd = row?.cwd ?? reads.paneCwd?.(pane) ?? null;
  if (cwd === null) return null;
  return folders.find((folder) => sameFolder(cwd, folder)) ?? null;
}

/**
 * The fresh proof the close needs, taken immediately before it: the workspace still carries the
 * seat's title and holds exactly the planned panes, no record names it or them, and each pane
 * still sits in the seat's folder under no other seat's name. Null when every proof holds;
 * otherwise why the workspace is left.
 */
export function reproveOrphan(
  orphan: Pick<SeatOrphan, 'seat' | 'workspace' | 'label' | 'panes' | 'folder'>,
  reads: OrphanReads,
  records: Readonly<Record<string, { pane?: string; workspace?: string }>> | null,
  keep?: ReadonlySet<string>,
): string | null {
  if (reads.workspaces === null) return 'the workspaces could not be read';
  const now = reads.workspaces.find((one) => one.id === orphan.workspace);
  if (now === undefined) return 'is no longer listed';
  if (now.label !== orphan.label) return 'carries another title now';
  const panes = reads.workspacePanes(orphan.workspace);
  if (panes === null || panes.length === 0) return 'could not be read';
  if (panes.length !== orphan.panes.length || panes.some((pane) => !orphan.panes.includes(pane))) {
    return 'holds other panes now';
  }
  if (records === null) return 'the seat records could not be read';
  for (const held of Object.values(records)) {
    if (held.workspace === orphan.workspace) return 'is named by a seat record now';
    if (held.pane !== undefined && panes.includes(held.pane)) return 'holds a pane a seat record names now';
  }
  if (reads.agents === null) return 'holds panes whose names could not be read';
  const none: RecordNames = { panes: new Set(), workspaces: new Set() };
  for (const pane of panes) {
    if (paneOrphanFolder(pane, orphan.workspace, [orphan.folder], reads.agents, reads, none, keep) === null) {
      return `holds a pane (${pane}) not proven to be this seat's orphan`;
    }
  }
  return null;
}

/** The line `team check` prints for one orphaned pane. */
export function orphanLine(orphan: SeatOrphan, pane: string): string {
  return `${orphan.seat}: orphaned pane ${pane} in workspace ${orphan.workspace} (${orphan.label}), started in ${orphan.folder}; no seat record names it`;
}

/** The line `team check` prints for a pane that is the seat itself, or may be. */
export function seatPaneLine(one: UnrecordedSeatPane): string {
  return one.alone
    ? `${one.seat}: pane ${one.pane} in workspace ${one.workspace} (${one.label}) is the seat's pane, not recorded: it runs the seat's CLI in ${one.folder} while the seat's record names no live pane; never closed as an orphan`
    : `${one.seat}: pane ${one.pane} in workspace ${one.workspace} (${one.label}) may be the seat's pane, not recorded: more than one pane runs a CLI in ${one.folder} while the seat's record names no live pane; none is closed`;
}

/** How a seat's own unrecorded pane is re-attached. */
export function seatPaneRepair(one: UnrecordedSeatPane): string {
  return one.alone
    ? `team register ${one.seat} --pane ${one.pane} re-attaches it`
    : `look at the panes; team register ${one.seat} --pane <id> re-attaches the seat's own`;
}

/** How an orphan is cleared, as `team check` names it. */
export function orphanRepair(seat: string): string {
  return `team up ${seat} or team restart ${seat} closes it before the launch`;
}

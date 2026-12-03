// The team side of the orphaned-pane reading (src/launch/orphan-panes.ts): which panes and
// workspaces the records of every team in a session name, and a team's seats as the reading
// needs them. Kept apart from the reading itself, which the plan executor imports.
import { join, resolve } from 'node:path';
import { workspaceLabel } from '../file/sections/seats.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { readTeams } from '../registry/teams.ts';
import { readState, recordedStartFolder, worktreeOf, type SessionState } from '../state.ts';
import { seatStart } from '../worktree/place.ts';
import { lobbyOf, type LobbySeed } from '../lobby/recorded.ts';
import { ownFolders, recordNames, seatOrphanReading, type OrphanReads, type RecordNames, type SeatOrphan, type UnrecordedSeatPane } from './orphan-panes.ts';
import { profileFor } from '../profiles/index.ts';

/** The panes and workspaces this team's record of the session names, and every other registered
 *  team's record of the same session. A team whose record cannot be read adds nothing. */
export function sessionRecordsOfTeams(home: string | undefined, root: string, session: string, own: SessionState | undefined): RecordNames {
  const sessions: (SessionState | undefined)[] = [own];
  if (home !== undefined) {
    try {
      const ownRoot = resolve(root);
      for (const record of Object.values(readTeams(home))) {
        if (resolve(record.root) === ownRoot) continue;
        try {
          sessions.push(readState(join(record.root, '.agents')).sessions[session]);
        } catch {
          // A sibling team whose state cannot be read names nothing here.
        }
      }
    } catch {
      // No team registry to read: this team's own record is all there is.
    }
  }
  return recordNames(sessions);
}

/**
 * The orphaned workspaces of the named seats of one team. `seats` carries each seat's planned
 * folders; the folder its record keeps is added. `alsoNamed` is what the caller's own run is about
 * to adopt, reuse or repair, which is never closed as an orphan.
 */
export function teamSeatOrphans(input: Parameters<typeof teamSeatReading>[0]): SeatOrphan[] {
  return teamSeatReading(input).orphans;
}

/** The orphans of the named seats, and apart from them each pane that is the seat itself while
 *  its record names no live pane (src/launch/orphan-panes.ts). */
export function teamSeatReading(input: {
  declared: readonly Pick<Seat, 'name' | 'role' | 'label' | 'labelWritten' | 'human' | 'cli'>[];
  root: string;
  home: string | undefined;
  session: string;
  state: SessionState | undefined;
  seats: readonly { name: string; folders: readonly (string | undefined)[] }[];
  alsoNamed?: { panes: readonly (string | undefined)[]; workspaces: readonly (string | undefined)[] };
  keep?: ReadonlySet<string>;
  /** The team's own places (`teamPlaces`): a pane started there in a seat's workspace is that
   *  seat's leftover too. */
  places?: readonly (string | undefined)[];
  reads: OrphanReads;
}): { orphans: SeatOrphan[]; seatPanes: UnrecordedSeatPane[] } {
  const declared = input.declared.map((seat) => ({
    name: seat.name,
    label: workspaceLabel(seat),
    ...(seat.human === true ? { human: true } : {}),
  }));
  const seats = input.seats.flatMap((seat) => {
    const owner = declared.find((one) => one.name === seat.name);
    if (owner === undefined || owner.human === true) return [];
    const record = input.state?.seats[seat.name];
    const cli = input.declared.find((one) => one.name === seat.name)?.cli;
    return [{
      name: seat.name,
      label: owner.label,
      folders: ownFolders(input.root, [...seat.folders, recordedStartFolder(record)]),
      ...(cli === undefined ? {} : { cli, processNames: profileFor(cli)?.processNames ?? [] }),
      ...(record === undefined ? {} : { recorded: { ...(record.pane === undefined ? {} : { pane: record.pane }), ...(record.workspace === undefined ? {} : { workspace: record.workspace }) } }),
    }];
  });
  if (seats.length === 0) return { orphans: [], seatPanes: [] };
  const named = sessionRecordsOfTeams(input.home, input.root, input.session, input.state);
  for (const pane of input.alsoNamed?.panes ?? []) if (pane !== undefined && pane !== '') named.panes.add(pane);
  for (const workspace of input.alsoNamed?.workspaces ?? []) if (workspace !== undefined && workspace !== '') named.workspaces.add(workspace);
  const places = ownFolders(input.root, input.places ?? []);
  return seatOrphanReading({ seats, declared, named, places, ...(input.keep === undefined ? {} : { keep: input.keep }), reads: input.reads });
}

/** A declared seat's own folders as the file and the session's record place it: where `up` would
 *  start it, and its recorded worktree. A seat whose start cannot be placed has only its worktree
 *  here; the folder its record keeps is added by `teamSeatOrphans`. */
export function declaredSeatFolders(
  team: Parameters<typeof seatStart>[0],
  seat: Seat,
  root: string,
  home: string | undefined,
  state: SessionState | undefined,
): (string | undefined)[] {
  const tree = state === undefined ? undefined : worktreeOf(state, seat.name)?.path;
  let start: string | undefined;
  try {
    const placed = seatStart(team, seat, root, home, undefined, tree, state);
    if (!('problem' in placed)) start = placed.cwd;
  } catch {
    // A start that cannot be read places nothing.
  }
  return [start, tree];
}

/** Every declared, running-eligible seat of a team with its declared folders: the shape
 *  `teamSeatOrphans` reads when no launch plan has placed the seats. */
export function declaredOrphanSeats(
  team: Pick<TeamFile, 'seats'> & Parameters<typeof seatStart>[0],
  root: string,
  home: string | undefined,
  state: SessionState | undefined,
): { name: string; folders: (string | undefined)[] }[] {
  return team.seats
    .filter((seat) => seat.human !== true && seat.stopped !== true)
    .map((seat) => ({ name: seat.name, folders: declaredSeatFolders(team, seat, root, home, state) }));
}

/** The places `team` starts this team's seats beyond each seat's own folder: the team root (a
 *  lead's, an operator's), the team's lobby (a seat that waits there), and each declared seat's
 *  folder in that lobby. A lobby that cannot be read adds only the root. */
export function teamPlaces(
  team: Pick<TeamFile, 'seats'> & LobbySeed,
  root: string,
  home: string | undefined,
): string[] {
  const out = [root];
  if (home === undefined) return out;
  try {
    const lobby = lobbyOf(home, root, team);
    out.push(lobby, ...team.seats.map((seat) => join(lobby, seat.name)));
  } catch {
    // No lobby to read: the root alone.
  }
  return out;
}

// The lead's one notice when a seat's screen is one its profile cannot place.
//
// A typed wake never types into a screen it cannot read back (src/send/typed-wake.ts): an
// unrecognised frame refuses, and the message stays in the seat's inbox for the next try. That is
// safe, but it was silent: on 2026-11-20 two vlist Cursor seats sat at a new idle layout for
// hours while every send ended "not delivered: no live route". The first refusal of an episode
// now tells the seat's lead which seat and pane need a capture. The notice carries no screen
// content at all: a pane holds a seat's transcript and drafts, which are never copied into
// another seat's mailbox. One notice per episode: the marker beside the seat's mail is reserved
// before the notice; a delivered wake, or a pass that reads the seat's screen again, ends it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeRuntimeMailboxRecord } from '../bus/owner.ts';
import { entityOrchestratorOf } from '../bus/seats.ts';
import { readTeams, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { queueAlarm } from '../alarms/outbox.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { reserveWake as reserveMarker } from './wake-marker.ts';
import { mkdirSync, unlinkSync } from '../host/guarded-fs.ts';

/** The episode marker beside the seat's mail folder (dot-named: no listing takes it for mail). */
export function unrecognisedScreenPath(dropDir: string): string {
  return join(dropDir, '.unrecognised-screen');
}

export type UnrecognisedScreenInput = {
  dropDir: string;
  root: string;
  session: string;
  home: string;
  seat: string;
  pane: string;
  /** The seat's lead (the team's orchestrator, else its operator). When it is this seat, the
   * entity main receives the notice instead; an unresolved entity route remains refused. */
  lead: string;
  at: Date;
  /** For a test only: runs after the notice's record landed, before the marker is marked. */
  afterPublish?: () => void;
};

/** The team's lead as its own file at `root` names it: the orchestrator, else the operator;
 *  empty when the file cannot be read or names neither. */
export function leadOfRoot(root: string, home: string): string {
  try {
    const loaded = readTeamConfig(root, { home });
    if (!loaded.ok) return '';
    return loaded.team.orchestrator !== '' ? loaded.team.orchestrator : loaded.team.operator;
  } catch {
    return '';
  }
}

/** The notice's whole text: names only, never anything read off the pane. */
export function unrecognisedScreenText(seat: string, pane: string): string {
  return `${seat} (pane ${pane}): screen not recognised, capture needed. The wake could not be confirmed; its mail waits in its inbox. Any unsubmitted wake text is withdrawn only when its exact contents and pane ownership can be proved; no Enter is sent on an unrecognised screen.`;
}

/** The episode marker's record: when the episode began and the notice's own record id. It is
 *  written once, when the episode is reserved, and never rewritten: the notice counts as
 *  published when a mailbox record exists under that id. */
type EpisodeMark = { at: string; id: string };

function episodeOf(path: string): EpisodeMark | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<EpisodeMark>;
    if (typeof parsed.at !== 'string' || typeof parsed.id !== 'string') return null;
    return { at: parsed.at, id: parsed.id };
  } catch {
    return null;
  }
}

/** Tells the lead once per episode. True when this call published the notice. The marker is the
 *  episode's reservation and names the notice's record id; nothing writes it again after that,
 *  so a marker the watch or a delivered wake clears is never recreated. Publication is the
 *  record itself: each pass of an open episode asks the mailbox's create-once write for that
 *  id, which writes it when a writer was cut off before it landed and answers `existing`
 *  otherwise, so the lead gets one record per episode. */
export function noteUnrecognisedScreen(input: UnrecognisedScreenInput): boolean {
  if (input.lead === '') return false;
  let target = { root: input.root, session: input.session, seat: input.lead };
  let remote: TeamRecord | undefined;
  if (input.lead === input.seat) {
    // The affected lead cannot receive its own recovery notice. Use the same entity-main
    // resolver and signed alarm outbox as other seat-status notices, without opening panes.
    try {
      const teams = readTeams(input.home), id = teamIdOf(input.root);
      const main = entityOrchestratorOf(teams, id);
      if (main !== null) {
        if (main.root === input.root && main.session === input.session && main.seat === input.seat) return false;
        target = main;
      } else {
        remote = teams[id];
        if (remote?.entity == null) return false;
      }
    } catch { return false; }
  }
  const marker = unrecognisedScreenPath(input.dropDir);
  let episode: EpisodeMark;
  if (existsSync(marker)) {
    const standing = episodeOf(marker);
    if (standing === null) return false;
    episode = standing;
  } else {
    try {
      // A seat that never received mail through its folder has none yet: the marker's place is made.
      mkdirSync(input.dropDir, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
    episode = { at: input.at.toISOString(), id: `unrecognised-screen-${input.seat}-${String(input.at.getTime())}` };
    if (!reserveMarker(marker, { ...episode, state: 'reserved', seat: input.seat, pane: input.pane })) return false;
  }
  if (remote !== undefined && remote.entity !== null) {
    const queued = queueAlarm(input.home, {
      id: episode.id, entity: remote.entity, entity_main: true, project: remote.project, seat: input.seat,
      text: unrecognisedScreenText(input.seat, input.pane), at: episode.at, session: input.session,
      ...(remote.projectId === null ? {} : { in_project: remote.projectId }),
    });
    input.afterPublish?.();
    return queued === 'queued';
  }
  const wrote = writeRuntimeMailboxRecord({
    root: target.root,
    home: input.home,
    to: target.seat,
    id: episode.id,
    text: unrecognisedScreenText(input.seat, input.pane),
    session: target.session,
    at: episode.at,
    once: true,
  });
  input.afterPublish?.();
  return wrote.ok && wrote.existing !== true;
}

/** Ends the episode: the seat's screen was read (a delivered wake, or a pass that placed it), so
 *  a later unrecognised frame is a new episode and its lead hears of it again. */
export function clearUnrecognisedScreen(dropDir: string): void {
  try {
    if (existsSync(unrecognisedScreenPath(dropDir))) unlinkSync(unrecognisedScreenPath(dropDir));
  } catch {
    // A marker that cannot be removed only keeps the next episode quiet.
  }
}

/** The episode's start, when one is open: for a reader such as `team doctor`. */
export function unrecognisedScreenSince(dropDir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(unrecognisedScreenPath(dropDir), 'utf8')) as { at?: unknown };
    return typeof parsed.at === 'string' ? parsed.at : null;
  } catch {
    return null;
  }
}

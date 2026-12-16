// Where the change feed's lines come from. Every function here reads and derives; none writes.
//
//   the team's signed event log    seat, message and prompt events, as the bus and the watch wrote them
//   the mailbox folders            a message landing, read or acknowledged, the moment its file does
//   the team's state record        a seat launched, placed or gone
//   the team's stored definition   a seat's declared model
//   the machine's usage readings   that an account's figures moved (never the figures)
//   the owner's request folders    an approval asked for or answered
//
// A message record's body is never opened: a new message is known from its file name alone, and a
// receipt is read only to verify its signature and to see how it was read.
import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { KeyObject } from 'node:crypto';
import { eventLogPath, parsePlainEventLine, parseSignedEventLine, readEventsFromCursor, verifySignedEvent, type EventPayload } from '../bus/log.ts';
import { eventLogSettingsFor } from '../bus/log-settings.ts';
import { actionRequestsFolder } from '../client/team-create.ts';
import { grantRequestsFolder } from '../client/emission.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { machineAccountsByEntityOf, ownerEntityOf } from '../information/machine-accounts.ts';
import { readMachineReadings } from '../information/machine-readings.ts';
import { isConfirmedReadBy, readVerifiedReceipt } from '../send/record.ts';
import { teamConfigRecordPath } from '../registry/team-config-store.ts';
import { readStateShared } from '../state.ts';
import { cleanName, cleanRef, draftsOfBusRecord, messageDraft, seatDraft, type FeedDraft } from './envelope.ts';

export type FeedTeam = { id: string; name: string; root: string; session: string };

/** Where the feed stands in one team's sources. Saved beside the journal. */
export type TeamPosition = {
  /** The last bus sequence read. */
  log: number;
  /** The live segment that sequence was read from, and the byte after it. */
  ino: number;
  off: number;
  /** Each seat's launch facts and declared model, as last seen. */
  seats: Record<string, string>;
  models: Record<string, string>;
};

export function freshPosition(): TeamPosition {
  return { log: 0, ino: -1, off: 0, seats: {}, models: {} };
}

/** The most one pump reads from one log; a longer backlog continues on the next pump. */
const MAX_LOG_READ = 4 * 1024 * 1024;

function readRange(path: string, from: number, length: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const chunk = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const n = readSync(fd, chunk, got, length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    return chunk.subarray(0, got);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Places a team seen for the first time at the end of its log: the feed reports what happens from
 *  now on and replays no history. */
export function placeAtLogEnd(team: FeedTeam, position: TeamPosition, home: string): void {
  const path = eventLogPath(team.name, team.root, home);
  let size: number;
  let ino: number;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return;
    size = stat.size;
    ino = stat.ino;
  } catch {
    position.ino = -1;
    position.off = 0;
    return;
  }
  const window = Math.min(size, 256 * 1024);
  const tail = readRange(path, size - window, window);
  const end = tail === null ? -1 : tail.lastIndexOf(0x0a);
  if (tail !== null && end >= 0) {
    const start = tail.lastIndexOf(0x0a, end - 1) + 1;
    const signed = eventLogSettingsFor(team.root, home).signedHistory;
    const text = tail.subarray(start, end).toString('utf8');
    const last = signed ? parseSignedEventLine(text) : parsePlainEventLine(text);
    if (last !== null && (!signed || verifySignedEvent(last, home))) {
      position.log = last.payload.seq;
      position.ino = ino;
      position.off = size - window + end + 1;
      return;
    }
  }
  const read = readEventsFromCursor(team.name, team.root, home, Number.MAX_SAFE_INTEGER);
  position.log = read.ok && read.kind === 'events' ? read.newestSeq ?? 0 : 0;
  position.ino = ino;
  position.off = 0;
}

/**
 * The verified records past this team's position, read from the live segment by byte offset. A
 * segment that rotated away falls back once to the log's own cursor read, which walks the sealed
 * segments and declares a gap; a declared gap is reported to the caller, because what happened in
 * it can only be recovered from a snapshot.
 */
export function drainLog(team: FeedTeam, position: TeamPosition, home: string): { records: EventPayload[]; gap: boolean; more: boolean } {
  const path = eventLogPath(team.name, team.root, home);
  let size: number;
  let ino: number;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return { records: [], gap: false, more: false };
    size = stat.size;
    ino = stat.ino;
  } catch {
    return { records: [], gap: false, more: false };
  }
  const records: EventPayload[] = [];
  let gap = false;
  if (ino !== position.ino || size < position.off) {
    if (position.ino !== -1) {
      const read = readEventsFromCursor(team.name, team.root, home, position.log);
      if (read.ok && read.kind === 'gap') {
        gap = true;
        position.log = read.newest_seq;
      } else if (read.ok) {
        for (const record of read.events) records.push(record.payload);
        position.log = read.cursor;
      }
    }
    position.ino = ino;
    position.off = 0;
  }
  const want = Math.min(size - position.off, MAX_LOG_READ);
  if (want <= 0) return { records, gap, more: false };
  const chunk = readRange(path, position.off, want);
  const end = chunk === null ? -1 : chunk.lastIndexOf(0x0a);
  if (chunk === null || end < 0) return { records, gap, more: false };
  position.off += end + 1;
  const signedHistory = eventLogSettingsFor(team.root, home).signedHistory;
  for (const text of chunk.subarray(0, end).toString('utf8').split('\n')) {
    const record = signedHistory ? parseSignedEventLine(text) : parsePlainEventLine(text);
    if (record === null || record.payload.seq <= position.log) continue;
    if (signedHistory && !verifySignedEvent(record, home)) continue;
    records.push(record.payload);
    position.log = record.payload.seq;
  }
  return { records, gap, more: position.off < size };
}

export function draftsFromLog(team: FeedTeam, records: readonly EventPayload[]): FeedDraft[] {
  return records.flatMap((record) => draftsOfBusRecord(record, team));
}

const MESSAGE_FILE = /^[0-9a-f][0-9a-f-]{7,63}(?:\.json)?$/;
const RECEIPT_FILE = /^([0-9a-f][0-9a-f-]{7,63})\.(read|ack|replied|cleared)\.json$/;

export type MailChange = { session: string; seat: string; id: string; what: 'new' | 'read' | 'ack' | 'replied' | 'cleared' };

/** What one changed path under a mail tree means: `<session>/<seat>/<file>`. An archive path, a
 *  marker, a temporary file and any other name mean nothing. */
export function mailChangeOf(relative: string): MailChange | null {
  const parts = relative.split('/');
  if (parts.length !== 3) return null;
  const [session, seat, file] = parts as [string, string, string];
  if (cleanName(session) === null || cleanName(seat) === null) return null;
  const receipt = RECEIPT_FILE.exec(file);
  if (receipt !== null) return { session, seat, id: receipt[1]!, what: receipt[2] as MailChange['what'] };
  if (MESSAGE_FILE.test(file)) return { session, seat, id: file.replace(/\.json$/, ''), what: 'new' };
  return null;
}

/** The line one mailbox change makes, or null when its file is gone or its receipt does not verify
 *  against this team's seat, session and root. A new message is reported from its name alone. */
export function draftOfMailChange(team: FeedTeam, tree: string, change: MailChange, key: KeyObject | null, at: string): FeedDraft | null {
  const folder = join(tree, change.session, change.seat);
  if (change.what === 'new') {
    try {
      const named = lstatSync(join(folder, change.id));
      if (named.isFile()) return messageDraft(team, change.id, 'new', at, { seat: change.seat, to: change.seat });
    } catch {
      // The name may carry the `.json` ending.
    }
    try {
      if (lstatSync(join(folder, `${change.id}.json`)).isFile()) return messageDraft(team, change.id, 'new', at, { seat: change.seat, to: change.seat });
    } catch {
      // Gone already.
    }
    return null;
  }
  if (key === null) return null;
  const context = { to: change.seat, root: team.root, session: change.session };
  const path = join(folder, `${change.id}.${change.what}.json`);
  const status = change.what === 'replied' ? 'replied' : 'read';
  const receipt = readVerifiedReceipt(path, change.id, status, context, key);
  if (receipt === null) return null;
  const when = receipt.payload.at;
  const state = change.what === 'replied'
    ? 'replied'
    : change.what === 'read' && !isConfirmedReadBy(receipt.payload.read_by)
      ? 'read'
      : 'acked';
  return messageDraft(team, change.id, state, when, { seat: change.seat, to: change.seat });
}

/** A seat's launch facts from the team's state record, as one comparable word per seat. */
export function seatFacts(team: FeedTeam): Record<string, { stage: string; pane: string | null }> | null {
  try {
    const session = readStateShared(join(team.root, '.agents')).sessions[team.session];
    const out: Record<string, { stage: string; pane: string | null }> = {};
    for (const [name, seat] of Object.entries(session?.seats ?? {})) {
      if (cleanName(name) !== null) out[name] = { stage: seat.stage, pane: seat.pane ?? null };
    }
    return out;
  } catch {
    return null;
  }
}

export function draftsFromSeatFacts(team: FeedTeam, position: TeamPosition, at: string, nonce: string): FeedDraft[] {
  const facts = seatFacts(team);
  if (facts === null) return [];
  const drafts: FeedDraft[] = [];
  const next: Record<string, string> = {};
  for (const [seat, fact] of Object.entries(facts)) {
    const word = `${fact.stage}|${fact.pane ?? ''}`;
    next[seat] = word;
    if (position.seats[seat] !== word) {
      drafts.push(seatDraft(team, seat, at, `s:${team.id}:${seat}:${nonce}`, { field: 'launch', stage: fact.stage, ...(fact.pane === null ? {} : { pane: fact.pane }) }));
    }
  }
  for (const seat of Object.keys(position.seats)) {
    if (next[seat] === undefined) drafts.push(seatDraft(team, seat, at, `s:${team.id}:${seat}:${nonce}`, { field: 'launch', stage: 'gone' }));
  }
  position.seats = next;
  return drafts;
}

/** A word that changes when a file or folder changes, from one stat. */
function stampOf(path: string): string {
  try {
    const stat = lstatSync(path);
    return `${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeMs)}`;
  } catch {
    return '-';
  }
}

/** Whether the team's definition can have changed: its stored record or its team file. */
export function definitionStamp(team: FeedTeam, home: string): string {
  return `${stampOf(teamConfigRecordPath(home, team.id))}|${stampOf(join(team.root, '.agents', 'team.yaml'))}`;
}

/** Whether a request can have changed: one is added, answered or removed by an entry in its folder. */
export function requestsStamp(home: string): string {
  return `${stampOf(grantRequestsFolder(home))}|${stampOf(actionRequestsFolder(home))}`;
}

/** Each seat's declared model, from the team's stored definition. */
export function draftsFromModels(team: FeedTeam, position: TeamPosition, home: string, at: string, nonce: string): FeedDraft[] {
  let seats;
  try {
    const loaded = readTeamConfig(team.root, { home, checkOnly: true });
    if (!loaded.ok) return [];
    seats = loaded.team.seats;
  } catch {
    return [];
  }
  const drafts: FeedDraft[] = [];
  const next: Record<string, string> = {};
  for (const seat of seats) {
    if (cleanName(seat.name) === null) continue;
    next[seat.name] = seat.model;
    if (position.models[seat.name] !== undefined && position.models[seat.name] !== seat.model) {
      drafts.push(seatDraft(team, seat.name, at, `c:${team.id}:${seat.name}:${nonce}`, { field: 'model', model: seat.model }));
    }
  }
  position.models = next;
  return drafts;
}

/** A comparable word for the usage figures of the accounts this entity owns. The figures stay out
 *  of the feed: a consumer that may read them reads them with `team usage`. */
export function usageWord(home: string, entity: string | null): string {
  if (entity === null) return '';
  const owners = ownerEntityOf(machineAccountsByEntityOf(home));
  const rows: string[] = [];
  for (const reading of readMachineReadings(home)) {
    if (owners.get(reading.account) !== entity) continue;
    rows.push(`${reading.account}|${reading.window}|${reading.pool ?? ''}|${String(reading.left)}`);
  }
  return rows.sort().join('\n');
}

export type RequestRow = { state: 'requested' | 'answered'; team: string | null; tid: string | null };

function jsonOf(path: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function fieldsOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The owner's open requests that belong to this entity: grant requests by the entity they name,
 * owner-action requests by the team root they name. Only ids, the team and whether an answer
 * exists are taken from a record; its reason, its words and its keys are not read into anything.
 */
export function ownerRequests(home: string, entity: string | null, teams: readonly FeedTeam[]): Record<string, RequestRow> {
  const out: Record<string, RequestRow> = {};
  const list = (folder: string): string[] => {
    try {
      return readdirSync(folder);
    } catch {
      return [];
    }
  };
  const grants = grantRequestsFolder(home);
  const grantNames = list(grants);
  const used = new Set(grantNames.filter((name) => name.endsWith('.used')));
  for (const name of grantNames) {
    const match = /^(gr_[0-9a-f]{24})\.json$/.exec(name);
    if (match === null) continue;
    const params = fieldsOf(fieldsOf(jsonOf(join(grants, name))?.grant_request)?.params);
    if (params === null || (params.entity ?? null) !== entity) continue;
    const up = fieldsOf(params.up);
    const known = teams.find((team) => team.id === up?.team_id);
    out[match[1]!] = {
      state: used.has(`${match[1]!}.used`) ? 'answered' : 'requested',
      team: known?.name ?? cleanName(up?.project),
      tid: known?.id ?? null,
    };
  }
  const actions = actionRequestsFolder(home);
  const actionNames = list(actions);
  const answered = new Set(actionNames.filter((name) => name.endsWith('.seat-answer.json')));
  for (const name of actionNames) {
    const match = /^(oa_[0-9a-f]{24})\.json$/.exec(name);
    if (match === null) continue;
    const record = jsonOf(join(actions, name));
    const params = fieldsOf(record?.params);
    const known = teams.find((team) => team.root === params?.root);
    if (known === undefined) continue;
    out[match[1]!] = {
      state: answered.has(`${match[1]!}.seat-answer.json`) ? 'answered' : 'requested',
      team: known.name,
      tid: known.id,
    };
  }
  return out;
}

export function draftsFromRequests(previous: Readonly<Record<string, RequestRow>>, next: Readonly<Record<string, RequestRow>>, at: string): FeedDraft[] {
  const drafts: FeedDraft[] = [];
  const line = (id: string, row: RequestRow, state: string): FeedDraft => ({
    at,
    team: row.team,
    tid: row.tid,
    seat: null,
    kind: 'approval',
    ref: cleanRef(id),
    key: `r:${id}:${state}`,
    patch: { state },
  });
  for (const [id, row] of Object.entries(next)) {
    if (previous[id]?.state !== row.state) drafts.push(line(id, row, row.state));
  }
  for (const [id, row] of Object.entries(previous)) {
    if (next[id] === undefined) drafts.push(line(id, row, 'closed'));
  }
  return drafts;
}

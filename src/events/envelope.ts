// The envelope of `team events`: one small line per change, naming what changed and never holding
// it. State stays the truth, so a line carries enough to patch one row or to refetch one record,
// and a lost line corrupts nothing.
//
// What may enter a line is decided here and nowhere else. Every field is a closed word or a name
// of a fixed shape; `patch` is an allow-list of keys, each with its own shape, and none of those
// shapes admits a space. A message body, a prompt's text, a reason in someone's words or any key
// material has no field to arrive in and no value shape that would pass.
import type { EventPayload } from '../bus/log.ts';

/** The kinds a line can be. New kinds join this list without changing the envelope. */
export const FEED_KINDS = ['seat', 'message', 'approval'] as const;
export type FeedKind = (typeof FEED_KINDS)[number];

/** Lines about the stream itself: they carry no team change and every filter lets them through. */
export const CONTROL_KINDS = ['heartbeat', 'resync'] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

export type FeedPatch = Record<string, string | number>;

export type FeedEnvelope = {
  /** The one cursor: strictly increasing per entity, across every team and source. */
  seq: number;
  at: string;
  entity: string | null;
  team: string | null;
  seat: string | null;
  kind: FeedKind | ControlKind;
  /** The record to refetch: a message id, `seat:<name>`, a request id, or `usage`. */
  ref: string | null;
  patch?: FeedPatch;
};

/** One change before it has a place in the feed. `key` makes a second sighting of the same change
 *  (another source, another follower, a replay after a crash) a no-op; `tid` is the team's registry
 *  id, which the access rule reads and which is never printed. */
export type FeedDraft = Omit<FeedEnvelope, 'seq' | 'entity'> & { key: string; tid: string | null };

export function isFeedKind(word: string): word is FeedKind {
  return (FEED_KINDS as readonly string[]).includes(word);
}

const WORD = /^[a-z][a-z0-9-]{0,39}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/;
const PANE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,39}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9:._@-]{0,159}$/;

const PATCH_SHAPES: Readonly<Record<string, RegExp>> = {
  state: WORD,
  event: WORD,
  source: WORD,
  field: WORD,
  prompt: WORD,
  stage: WORD,
  reason: WORD,
  model: MODEL,
  pane: PANE,
  from: NAME,
  to: NAME,
  thread: NAME,
};

const PATCH_NUMBERS: ReadonlySet<string> = new Set(['oldest', 'newest']);

/** The patch as it may be written: unknown keys and values of the wrong shape are dropped. */
export function cleanPatch(input: Record<string, unknown>): FeedPatch | undefined {
  const out: FeedPatch = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' && PATCH_SHAPES[key]?.test(value) === true) out[key] = value;
    else if (typeof value === 'number' && Number.isSafeInteger(value) && PATCH_NUMBERS.has(key)) out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

export function cleanName(value: unknown): string | null {
  return typeof value === 'string' && NAME.test(value) ? value : null;
}

export function cleanRef(value: unknown): string | null {
  return typeof value === 'string' && REF.test(value) ? value : null;
}

function draft(
  input: { at: string; team: string; tid: string; seat: string | null; kind: FeedKind; ref: string | null; key: string; patch?: Record<string, unknown> },
): FeedDraft {
  const patch = input.patch === undefined ? undefined : cleanPatch(input.patch);
  return {
    at: input.at,
    team: input.team,
    tid: input.tid,
    seat: input.seat,
    kind: input.kind,
    ref: cleanRef(input.ref),
    key: input.key,
    ...(patch === undefined ? {} : { patch }),
  };
}

export type DraftTeam = { id: string; name: string };

/** A seat change, named the way a consumer refetches it. */
export function seatDraft(team: DraftTeam, seat: string, at: string, key: string, patch: Record<string, unknown>): FeedDraft {
  return draft({ at, team: team.name, tid: team.id, seat, kind: 'seat', ref: `seat:${seat}`, key, patch });
}

/** One message's move to a state. The key is the message and the state, so the mailbox and the
 *  bus log naming the same read are one line. */
export function messageDraft(
  team: DraftTeam,
  id: string,
  state: string,
  at: string,
  fields: { seat?: string | null; from?: unknown; to?: unknown; thread?: unknown } = {},
): FeedDraft {
  return draft({
    at,
    team: team.name,
    tid: team.id,
    seat: cleanName(fields.seat ?? fields.to),
    kind: 'message',
    ref: id,
    key: `m:${team.id}:${id}:${state}`,
    patch: { state, from: fields.from, to: fields.to ?? fields.seat, thread: fields.thread },
  });
}

/** A seat's permission prompt, as an approval a person or a lead has to clear. */
function promptDraft(team: DraftTeam, seat: string, state: string, payload: EventPayload): FeedDraft {
  return draft({
    at: payload.ts,
    team: team.name,
    tid: team.id,
    seat,
    kind: 'approval',
    ref: `prompt:${seat}`,
    key: `b:${team.id}:${String(payload.seq)}:approval`,
    patch: { state, prompt: payload.prompt },
  });
}

const SEAT_STATES: Readonly<Partial<Record<string, string>>> = {
  'seat.working': 'working',
  'seat.idle': 'idle',
  'seat.idle-timeout': 'idle',
  'seat.blocked': 'blocked',
  'seat.unreachable': 'unreachable',
  'seat.done': 'done',
};

const MESSAGE_STATES: Readonly<Partial<Record<string, string>>> = {
  'message.staged': 'new',
  'message.arrived': 'new',
  'message.read': 'read',
  'message.replied': 'replied',
  'message.held': 'held',
};

const ROSTER_EVENTS: Readonly<Partial<Record<string, string>>> = {
  'team.seat-added': 'added',
  'team.seat-removed': 'removed',
  'team.seat-reloaded': 'reloaded',
};

/**
 * What one verified bus record means to the feed. Most kinds of the closed table are the bus's own
 * business (walk steps, refusals, retention) and mean nothing here. Only named fields are read; a
 * record's free-text fields (`subject`, `reason`, `config_*`) are never looked at.
 */
export function draftsOfBusRecord(payload: EventPayload, team: DraftTeam): FeedDraft[] {
  const kind = payload.kind as string;
  const seat = cleanName(payload.seat ?? payload.subject);
  const key = `b:${team.id}:${String(payload.seq)}:seat`;

  const message = MESSAGE_STATES[kind];
  if (message !== undefined) {
    const id = cleanRef(payload.record_id.split(':')[0]);
    if (id === null) return [];
    return [messageDraft(team, id, message, payload.ts, {
      seat: cleanName(payload.to),
      from: payload.from,
      to: payload.to,
      thread: payload.thread,
    })];
  }
  if (seat === null) return [];
  if (kind === 'presence.changed') {
    return [seatDraft(team, seat, payload.ts, key, { state: payload.presence_state, event: payload.presence_event, source: payload.presence_source })];
  }
  // A finished turn a person has since looked at: the seat is idle, and the line says it was seen.
  if (kind === 'seat.seen') return [seatDraft(team, seat, payload.ts, key, { state: 'idle', event: 'seen' })];
  const state = SEAT_STATES[kind];
  if (state !== undefined) return [seatDraft(team, seat, payload.ts, key, { state })];
  if (kind === 'seat.status') return [seatDraft(team, seat, payload.ts, key, { field: 'status' })];
  const roster = ROSTER_EVENTS[kind];
  if (roster !== undefined) return [seatDraft(team, seat, payload.ts, key, { field: 'roster', event: roster })];
  if (kind === 'seat.at-prompt') {
    return [seatDraft(team, seat, payload.ts, key, { state: 'at-prompt' }), promptDraft(team, seat, 'waiting', payload)];
  }
  if (kind === 'seat.prompt-escalated') return [promptDraft(team, seat, 'escalated', payload)];
  if (kind === 'seat.unblocked') {
    return [seatDraft(team, seat, payload.ts, key, { state: 'working' }), promptDraft(team, seat, 'cleared', payload)];
  }
  return [];
}

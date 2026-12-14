// `seat_condition`: one seat's state for a machine, the same shape wherever a document carries it
// (`team status`, `team seats`, `team seat`, `team list --seats`, and presence). The words of
// `state` and `reason` are stable; `reason_text` is for a person and may be reworded.
import type { JsonSchema } from '../file/sections/section.ts';

export const CONDITION_STATES = ['working', 'ready', 'waiting', 'blocked', 'draft', 'exited', 'not_running', 'unknown'] as const;
export type ConditionState = (typeof CONDITION_STATES)[number];

/** Why a seat is blocked; or `unread`, with `unknown`: it looks idle, and nothing proved its input
 *  box empty (no screen was read, or none its profile places). A build may add a code; a reader treats one it does not know as `other`. */
export const CONDITION_REASONS = ['dialog', 'usage', 'context_full', 'model_error', 'other', 'unread'] as const;
export type ConditionReason = (typeof CONDITION_REASONS)[number];

export type SeatCondition = {
  state: ConditionState;
  /** Set while `state` is `blocked`, and `unread` on an `unknown` nothing proved ready. */
  reason: ConditionReason | null;
  /** What a person reads beside the state, where there is something to say. */
  reason_text: string | null;
  /** When this state began, ISO 8601 UTC, where something recorded it. */
  since: string | null;
};

export const SEAT_CONDITION_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['state', 'reason', 'reason_text', 'since'],
  properties: {
    state: { type: 'string', enum: [...CONDITION_STATES] },
    reason: { type: ['string', 'null'], enum: [...CONDITION_REASONS, null] },
    reason_text: { type: ['string', 'null'] },
    since: { type: ['string', 'null'] },
  },
};

/** What `unread` says to a person. */
export const UNREAD_TEXT = 'idle; its input box was not read';

/** What a presence projection says, in the same shape. `live` false is a word nothing vouches for
 *  now: unknown. */
export function conditionOfPresence(presence: { state: string; since: string; live: boolean }): SeatCondition {
  const base = { reason: null, reason_text: null, since: presence.since } as const;
  if (!presence.live) return { state: 'unknown', reason: null, reason_text: `last known: ${presence.state}`, since: null };
  if (presence.state === 'working') return { ...base, state: 'working' };
  if (presence.state === 'idle') return { state: 'unknown', reason: 'unread', reason_text: UNREAD_TEXT, since: presence.since };
  if (presence.state === 'gone') return { ...base, state: 'exited' };
  if (presence.state === 'waiting-for-a-person') return { ...base, state: 'blocked', reason: 'dialog', reason_text: 'waiting for a person' };
  return { state: 'unknown', reason: null, reason_text: null, since: null };
}

/** The comparison's condition, with the instant the seat's own live presence gives the same state
 *  when nothing else recorded one. */
export function withPresenceSince(condition: SeatCondition, presence: { state: string; since: string; live: boolean } | undefined): SeatCondition {
  if (condition.since !== null || presence === undefined || !presence.live) return condition;
  const same = presence.state === 'working' ? condition.state === 'working'
    : presence.state === 'idle' ? condition.state === 'ready' || condition.reason === 'unread'
      : presence.state === 'gone' ? condition.state === 'exited'
        : presence.state === 'waiting-for-a-person' && condition.reason === 'dialog';
  return same ? { ...condition, since: presence.since } : condition;
}

/** A `team list --seats` row's condition: the agent list's word alone, with no screen read. */
export function conditionOfRoster(status: string | null): SeatCondition {
  const none = { reason: null, reason_text: null, since: null } as const;
  if (status === 'working') return { ...none, state: 'working' };
  if (status === 'ready' || status === 'idle' || status === 'done') return { ...none, state: 'unknown', reason: 'unread', reason_text: UNREAD_TEXT };
  if (status === 'waiting' || status === 'blocked') return { ...none, state: 'blocked', reason: 'dialog' };
  if (status === 'stopped') return { ...none, state: 'not_running' };
  return { ...none, state: 'unknown' };
}

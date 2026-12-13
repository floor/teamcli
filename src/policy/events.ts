// Amendment 01 to 002 (draft 3) §4.3–§4.5: the event vocabulary's default recipients, the
// privileged kinds, and the routing settings' release defaults.
//
// This is a settings group of its own, not a catalogue policy. A catalogue value is one scalar
// (or one ordered list) per level; event routing is a map from event kind to recipients, and its
// levels grow a set instead of replacing a value — a level adds recipients and takes none away
// that a higher level or the default table set. The inheritance reading for it is therefore its
// own: `src/bus/routing.ts` folds the chain and judges each word a writer asks to make; the bus
// (and the watch) read the group through it. The values here are the release defaults the draft
// names; the changing numbers are named constants so the owner can set them in one place.
import type { PolicyLevel } from './types.ts';

/** The levels an event-routing word may be set at (§4.4), outermost first. */
export const EVENT_ROUTING_LEVELS: readonly PolicyLevel[] = ['entity', 'project', 'team', 'seat'];

/**
 * A recipient the bus resolves against the event it is delivering: `lead` is the seat whose role
 * holds `leads`, `operator` the file's operator seat, `sender` and `subject` the record's own
 * fields, `entity` the lead of the entity's own team — the seat above the team in the entity's
 * chain (`src/bus/seats.ts` reads it) — and `owner` the owner's own runtime, never a seat.
 */
export type RoutingPosition = 'lead' | 'operator' | 'sender' | 'subject' | 'entity' | 'owner';

/** One recipient: a position, or a seat by its registry id (`agt_…`), the draft's own two forms. */
export type RoutingRecipient = RoutingPosition | { seat: string };

/**
 * The routing map's value: event kind to recipients. A kind left out of a level's word keeps the
 * recipients it already has; a kind named with an empty list is written but adds nothing — a
 * level cannot empty a kind it did not fill.
 */
export type EventRouting = Readonly<Record<string, readonly RoutingRecipient[]>>;

/**
 * One level's word on routing: the recipients it adds, and the recipients it would remove. A
 * removal that names a recipient standing in the chain above the level is refused (the chain is
 * a growing set); `src/bus/routing.ts` names the rule. `remove` exists so that refusal is a
 * decision with a name, not an unexpressible wish.
 */
export type RoutingChange = {
  readonly add?: readonly RoutingRecipient[];
  readonly remove?: readonly RoutingRecipient[];
};

/** A level's whole word: one change per kind. */
export type RoutingWord = Readonly<Record<string, RoutingChange>>;

/**
 * The default recipients of §4.3's table, for the kinds whose default is a routing decision.
 * `message.arrived` is absent on purpose: it *is* the delivery, addressed to the record's own
 * recipient, so there is nothing to route. The conditional lines of the table are the raising
 * side's: the owner joins an at-prompt whose kind is a permission, trust, login or vendor notice;
 * a red gate on the integration tip also reaches every seat holding `merge` and the operator. A
 * position the event does not carry (no `subject`, no `sender`) resolves to nobody.
 */
export const EVENT_ROUTING_DEFAULTS: EventRouting = {
  'message.delivered': ['sender'],
  'message.read': ['sender'],
  'message.replied': ['sender'],
  // The lead's copy is raised only after `held-threshold`; the sender's word is immediate.
  'message.held': ['sender', 'lead'],
  // Working is read by the bus and the watch; a lead that wants it adds itself.
  // A worker seat idle past its window with assigned work reaches its lead once per idle stretch.
  'seat.working': [],
  'seat.idle': ['lead'],
  'seat.idle-timeout': ['lead'],
  'seat.blocked': ['lead', 'operator'],
  'seat.at-prompt': ['lead', 'operator'],
  // A prompt the watch climbs: its lead's window ran out (or the prompt is the lead's own), so
  // the event reaches the entity's own lead and the owner at once. The owner stands even when
  // the registry names no entity lead, so a climb is never silent.
  'seat.prompt-escalated': ['entity', 'owner'],
  'seat.dialog-blocked': ['entity', 'owner'],
  // A seat that was blocked at a prompt and is now working again: closes the open at-prompt
  // notice for the lead and operator.
  'seat.unblocked': ['lead', 'operator'],
  'seat.unreachable': ['lead', 'operator'],
  'seat.done': ['lead', 'operator'],
  // A person looked at a finished turn: a record for people, never a notice (src/bus/kinds.ts).
  'seat.seen': [],
  // A presence transition is a feed record, not an instruction: no seat is told by default. A
  // lead or a watch that wants it adds itself through the routing setting.
  'presence.changed': [],
  'work.claimed': ['lead'],
  'work.done': ['lead'],
  'work.released': ['lead'],
  'work.gate': ['lead'],
  'work.suite': ['lead'],
  'team.seat-added': ['lead', 'owner'],
  'team.seat-removed': ['lead', 'owner'],
  'team.seat-reloaded': ['lead', 'owner'],
  'team.grant-issued': ['lead', 'subject', 'owner'],
  'team.grant-revoked': ['lead', 'subject', 'owner'],
  'team.grant-expired': ['lead', 'subject', 'owner'],
  'team.policy-changed': ['lead', 'subject', 'owner'],
  'cycle.milestone-opened': ['lead', 'owner'],
  'cycle.milestone-closed': ['lead', 'owner'],
  // A setting is a value, not a limit, so the audience is the same as a policy change's without
  // the refusal's owner-only treatment: the lead, the seat it concerns and the owner.
  'config.changed': ['lead', 'subject', 'owner'],
  // The one answer that moves a table default: a refusal names a rule, so the owner is the
  // audience; the operational log holds the same record for every reader.
  'team.policy-refused': ['owner'],
  // The lead's own words to the owner, raised through `team raise`: a release is ready, or a
  // decision is needed. Each is a decision moment the owner answers, so the audience is the
  // owner alone and the watch delivers it at once (`DEFAULT_OWNER_AT_ONCE_KINDS`).
  'release.ready': ['owner'],
  'decision.needed': ['owner'],
  // Refusals that name a broken record or a denied identity: owner-only, like the policy
  // refusal, because a rule was broken rather than work advanced.
  'record.invalid': ['owner'],
  'security.refused': ['owner'],
  // Retention is operational, not governance: a dropped range is declared to the lead and the
  // operator, and the record itself is in the log every reader already verifies.
  'team.event-log-dropped': ['lead', 'operator'],
};

/** Every event kind the default table routes, in the table's own order. */
export const EVENT_KINDS: readonly string[] = Object.keys(EVENT_ROUTING_DEFAULTS);

/**
 * The kinds privileged from the start: a grant record's life, a policy record's life, a seat
 * at a prompt, and the two refusals that name a broken record or a denied identity
 * (`record.invalid`, `security.refused`). `team.policy-refused` matches `team.policy-*` and is
 * raised by the bus itself.
 */
export const PRIVILEGED_KINDS: readonly string[] = [
  'team.grant-*',
  'team.policy-*',
  'cycle.*',
  'seat.at-prompt',
  'seat.prompt-escalated',
  'seat.dialog-blocked',
  'record.invalid',
  'security.refused',
];

/**
 * The setting's name, levels and owner sovereignty: the list grows only by the owner's act, at
 * any scope, and no level removes a kind from it. The bus never edits this list; it reads it.
 */
export const PRIVILEGED_KINDS_SETTING = {
  name: 'privileged-kinds',
  levels: EVENT_ROUTING_LEVELS,
  ownerSovereign: true,
  /** The release defaults; the owner's additions stand beside them and never replace them. */
  defaults: PRIVILEGED_KINDS,
} as const;

/** The routing setting's name and levels, for the bus's reader and the policy surface. */
export const EVENT_ROUTING_SETTING = {
  name: 'event-routing',
  levels: EVENT_ROUTING_LEVELS,
} as const;

/**
 * The shipping defaults of the event settings, in seconds (and counts where a count is the unit),
 * in the shape the existing state thresholds use. These are the numbers every command reads: the
 * pending retry window and the inbox fallback are ten minutes, the lead is told about an idle seat
 * after five, `reconcile-interval` mirrors the watch's two-minute poll, a thread stays open for 72
 * hours after its newest record or until it holds 50 records, and the event log keeps 30 days. The
 * owner may change them, and the delay thresholds only ever shorten.
 */
export const EVENT_THRESHOLDS = {
  /** How long a record may wait before `message.held` reaches the lead. */
  held_threshold_seconds: 600,
  /** How long a seat that watches nothing reads `sent` before it is `unreachable`, and is told. */
  unreachable_threshold_seconds: 600,
  /** How long a seat may be `idle` before `seat.idle-timeout` reaches the lead. */
  idle_threshold_seconds: 300,
  /** How long a team's lead has to clear a seat's prompt before `seat.prompt-escalated` climbs
   *  to the entity's lead and the owner. A lead's own prompt climbs at once. */
  prompt_escalation_seconds: 300,
  /** How often the bus reconciles records against the log. */
  reconcile_interval_seconds: 120,
  /** How long an unanswered thread stays open before `thread-ttl` closes it. */
  thread_ttl_seconds: 72 * 60 * 60,
  /** How many messages one thread may hold before a reply opens a new one. */
  thread_cap: 50,
  /** How many days the event log keeps before rotation drops its oldest segment. */
  retention_days: 30,
} as const;

export type EventThreshold = keyof typeof EVENT_THRESHOLDS;

/**
 * The bus log's segment size: one open segment reaches this many megabytes before it rotates, so
 * a reader never has more than one segment's worth of open bytes to verify. The policy catalogue
 * carries the setting as `event-segment-mb` (the bus setting group spells it `bus.segment_mb`);
 * the default is the release number, and the parser's ceiling is half the retained-size cap
 * (`EVENT_LOG_TOTAL_BYTES` in `src/bus/log.ts`), so a full live segment and its predecessor can
 * both sit under the cap. A segment at or above the cap could never leave room for the one it
 * replaces.
 */
export const EVENT_SEGMENT_MB = 2;

/** The segment size's upper bound: half of the 100 MB retained-size cap. */
export const EVENT_SEGMENT_MB_MAX = 50;

/** The segment size in the bytes the append path compares against. */
export const EVENT_SEGMENT_BYTES = EVENT_SEGMENT_MB * 1_000_000;

/**
 * The threshold set's descriptor, in the shape the other two settings carry: the name a policy
 * surface writes, the levels that may declare a word, and owner sovereignty over the numbers
 * shipped here. It is a set, not one scalar: each field resolves on its own, and a level's word
 * on a delay threshold may only shorten it (answer 8). The setter enforces that direction; the
 * constants above are where it starts.
 */
export const EVENT_THRESHOLDS_SETTING = {
  name: 'event-thresholds',
  levels: EVENT_ROUTING_LEVELS,
  ownerSovereign: true,
  defaults: EVENT_THRESHOLDS,
  /** The delay thresholds, the fields bound to move in one direction only: shorter. */
  shortenOnly: [
    'held_threshold_seconds',
    'unreachable_threshold_seconds',
    'idle_threshold_seconds',
    'prompt_escalation_seconds',
  ],
} as const;

/**
 * The seven event thresholds as catalogue policies, in the order `team policy view` lists them:
 * each field's signed policy name. The prompt-escalation window is not one of them in this
 * release; `src/policy/thresholds.ts` reads a resolved chain through this map, so a number is
 * named once here and the policy catalogue and every reader take it from the same place.
 */
export const EVENT_THRESHOLD_POLICIES = {
  thread_ttl_seconds: 'event-thread-ttl-seconds',
  thread_cap: 'event-thread-cap',
  retention_days: 'event-retention-days',
  held_threshold_seconds: 'event-held-threshold-seconds',
  unreachable_threshold_seconds: 'event-unreachable-threshold-seconds',
  idle_threshold_seconds: 'event-idle-threshold-seconds',
  reconcile_interval_seconds: 'event-reconcile-interval-seconds',
} as const;

/** One field of the threshold set an owner may set through `team policy set`. */
export type EventThresholdField = keyof typeof EVENT_THRESHOLD_POLICIES;

/** The catalogued policy name of one threshold field. */
export type EventThresholdPolicyName = (typeof EVENT_THRESHOLD_POLICIES)[EventThresholdField];

/**
 * Whether a kind is privileged under a list of patterns. A pattern is an exact kind or a prefix
 * ending in `*` (`team.grant-*`); the release kinds use the two forms the draft names. The list
 * in force is the release defaults grown by the owner's additions (`growPrivilegedKinds`).
 */
export function isPrivilegedKind(kind: string, patterns: readonly string[] = PRIVILEGED_KINDS): boolean {
  return patterns.some((pattern) => {
    if (pattern.endsWith('*')) return kind.startsWith(pattern.slice(0, -1));
    return kind === pattern;
  });
}

/**
 * The privileged list after the owner's own word: his additions join the defaults, and a kind
 * already covered — exactly, or by a pattern standing in the list — is no change. This is the
 * only write the list takes: no level removes a kind, and no caller other than the owner reaches
 * it (`checkPrivilegedKindsWrite` in `src/bus/routing.ts` refuses the rest).
 */
export function growPrivilegedKinds(current: readonly string[], additions: readonly string[]): readonly string[] {
  const out = [...current];
  for (const kind of additions) {
    if (out.includes(kind)) continue;
    if (!kind.endsWith('*') && isPrivilegedKind(kind, out)) continue;
    out.push(kind);
  }
  return out;
}

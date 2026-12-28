import {
  seatKey,
  teamKey,
  type Seat,
  type StatusSnapshot,
  type StatusWarning,
  type Team1Event,
} from "./team1";

export const REMOTE_ALARMS_NOTE =
  "Remote alarms reflect seat status only. Live alarm events are available on the local machine.";

export type AttentionKind =
  | "failed"
  | "alarm"
  | "idle_waiting"
  | "waiting"
  | "owner_inbox";

export type OpenAlarm = {
  key: string;
  machine: string;
  team: string;
  seat: string;
  episode: string | number;
  state: string | null;
  reason: string | null;
  openedAt: string;
};

export type AlarmState = {
  openAlarms: Map<string, OpenAlarm>;
  lastId: number | null;
};

export type OwnerInboxItem = {
  machine: string;
  team: string;
  count: number;
  needsAction?: number;
  unreadNotice?: number;
  since: string | null;
  summary?: string | null;
};

export type AttentionExtras = {
  ownerInbox?: readonly OwnerInboxItem[];
  localMachine?: string;
};

export type AttentionItem = {
  id: string;
  kind: AttentionKind;
  priority: number;
  machine: string;
  team: string;
  seat: string | null;
  episode: string | number | null;
  lab: string | null;
  state: string | null;
  reason: string | null;
  waiting: number;
  what: string;
  since: string | null;
};

export type EventsStreamState = {
  connected: boolean;
  error: string | null;
};

export type AttentionSnapshot = {
  items: AttentionItem[];
  seats: Seat[];
  openAlarms: OpenAlarm[];
  warnings: StatusWarning[];
  remoteAlarmsNote: string;
  eventsConnected: boolean;
  eventsError: string | null;
  updatedAt: string;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseEpisode(value: unknown): string | number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return nonEmptyString(value);
}

const waitingLabel = (count: number): string =>
  count === 1 ? "1 message waiting" : count + " messages waiting";

export const alarmKey = (
  team: string,
  seat: string,
  episode: string | number,
  machine = "local",
): string => machine + ":" + seat + "@" + team + "#" + String(episode);

export function createAlarmState(): AlarmState {
  return { openAlarms: new Map(), lastId: null };
}

// TeamCLI SeatState and TROUBLE in src/store.ts and src/seats.ts.
export function isFailureState(state: string): boolean {
  return state === "failed";
}

export function isStatusAlarmState(state: string): boolean {
  return state === "blocked" || state === "out of quota";
}

export function applyAlarmEvent(
  openAlarms: ReadonlyMap<string, OpenAlarm>,
  event: Team1Event,
  defaultMachine = "local",
): Map<string, OpenAlarm> {
  const next = new Map(openAlarms);
  if (event.type !== "alarm.opened" && event.type !== "alarm.closed") return next;

  const data = record(event.data) ? event.data : null;
  const team = nonEmptyString(event.team) ?? nonEmptyString(data?.team);
  const seat = nonEmptyString(event.seat) ?? nonEmptyString(data?.seat);
  const episode = parseEpisode(data?.episode);
  if (!team || !seat || episode === null) return next;

  const machine =
    nonEmptyString(event.machine) ?? nonEmptyString(data?.machine) ?? defaultMachine;
  const key = alarmKey(team, seat, episode, machine);

  if (event.type === "alarm.opened") {
    next.set(key, {
      key,
      machine,
      team,
      seat,
      episode,
      state: nonEmptyString(data?.state),
      reason: nonEmptyString(data?.reason),
      openedAt: event.at,
    });
    return next;
  }

  next.delete(key);
  return next;
}

export function applyAlarmStateEvent(
  state: AlarmState,
  event: Team1Event,
  defaultMachine = "local",
): AlarmState {
  const hasId = typeof event.id === "number" && Number.isFinite(event.id);
  if (hasId && state.lastId !== null && (event.id as number) <= state.lastId) {
    return state;
  }
  const openAlarms = applyAlarmEvent(state.openAlarms, event, defaultMachine);
  const lastId = hasId ? (event.id as number) : state.lastId;
  return { openAlarms, lastId };
}

export function applyAlarmEvents(
  state: AlarmState,
  events: readonly Team1Event[],
  defaultMachine = "local",
): AlarmState {
  let current = state;
  for (const event of events) {
    current = applyAlarmStateEvent(current, event, defaultMachine);
  }
  return current;
}

function toAlarmMap(
  openAlarms: ReadonlyMap<string, OpenAlarm> | readonly OpenAlarm[],
): Map<string, OpenAlarm> {
  if (openAlarms instanceof Map) {
    return new Map<string, OpenAlarm>(openAlarms as ReadonlyMap<string, OpenAlarm>);
  }
  const map = new Map<string, OpenAlarm>();
  for (const alarm of openAlarms as readonly OpenAlarm[]) {
    map.set(alarm.key, alarm);
  }
  return map;
}

export function attentionItems(
  seats: readonly Seat[],
  openAlarms: ReadonlyMap<string, OpenAlarm> | readonly OpenAlarm[] = [],
  now: Date = new Date(),
  extras?: AttentionExtras,
): AttentionItem[] {
  void now;
  const alarms = toAlarmMap(openAlarms);
  const seatByKey = new Map<string, Seat>();
  for (const seat of seats) seatByKey.set(seatKey(seat), seat);

  const localMachine = extras?.localMachine ?? "local";
  const isLocal = (seat: Pick<Seat, "machine" | "local">): boolean =>
    seat.local !== undefined ? seat.local : seat.machine === localMachine;
  const items: AttentionItem[] = [];

  for (const seat of seats) {
    const key = seatKey(seat);
    const failed = isFailureState(seat.state);
    const remoteStatusAlarm =
      !isLocal(seat) && !failed && isStatusAlarmState(seat.state);
    const isIdle = seat.state.trim().toLowerCase() === "idle";

    if (failed) {
      const parts = [seat.state];
      if (seat.reason) parts.push(seat.reason);
      if (seat.waiting > 0) parts.push(waitingLabel(seat.waiting));
      items.push({
        id: key,
        kind: "failed",
        priority: 0,
        machine: seat.machine,
        team: seat.team,
        seat: seat.seat,
        episode: null,
        lab: seat.lab,
        state: seat.state,
        reason: seat.reason,
        waiting: seat.waiting,
        what: parts.join(" · "),
        since: seat.since,
      });
      continue;
    }

    if (remoteStatusAlarm) {
      const parts = ["alarm (" + seat.state + ")"];
      if (seat.reason) parts.push(seat.reason);
      if (seat.waiting > 0) parts.push(waitingLabel(seat.waiting));
      items.push({
        id: key + "#status",
        kind: "alarm",
        priority: 1,
        machine: seat.machine,
        team: seat.team,
        seat: seat.seat,
        episode: null,
        lab: seat.lab,
        state: seat.state,
        reason: seat.reason,
        waiting: seat.waiting,
        what: parts.join(" · "),
        since: seat.since,
      });
      continue;
    }

    if (isIdle && seat.waiting > 0) {
      items.push({
        id: key,
        kind: "idle_waiting",
        priority: 2,
        machine: seat.machine,
        team: seat.team,
        seat: seat.seat,
        episode: null,
        lab: seat.lab,
        state: seat.state,
        reason: null,
        waiting: seat.waiting,
        what: "idle · " + waitingLabel(seat.waiting),
        since: seat.since,
      });
      continue;
    }

    if (seat.waiting > 0) {
      items.push({
        id: key,
        kind: "waiting",
        priority: 3,
        machine: seat.machine,
        team: seat.team,
        seat: seat.seat,
        episode: null,
        lab: seat.lab,
        state: seat.state,
        reason: null,
        waiting: seat.waiting,
        what: seat.state + " · " + waitingLabel(seat.waiting),
        since: seat.since,
      });
    }
  }

  for (const alarm of alarms.values()) {
    const sKey = seatKey({ machine: alarm.machine, team: alarm.team, seat: alarm.seat });
    const seat = seatByKey.get(sKey) ?? null;
    const parts = [alarm.state ? "alarm (" + alarm.state + ")" : "alarm"];
    if (alarm.reason) parts.push(alarm.reason);
    items.push({
      id: alarm.key,
      kind: "alarm",
      priority: 1,
      machine: alarm.machine,
      team: alarm.team,
      seat: alarm.seat,
      episode: alarm.episode,
      lab: seat?.lab ?? null,
      state: alarm.state ?? seat?.state ?? null,
      reason: alarm.reason,
      waiting: 0,
      what: parts.join(" · "),
      since: alarm.openedAt,
    });
  }

  if (extras?.ownerInbox) {
    for (const entry of extras.ownerInbox) {
      if (entry.count <= 0) continue;
      let summary = entry.summary ?? null;
      if (!summary) {
        const base =
          entry.count === 1
            ? "1 owner message waiting"
            : entry.count + " owner messages waiting";
        const breakdown: string[] = [];
        if (typeof entry.needsAction === "number" && entry.needsAction > 0) {
          breakdown.push(entry.needsAction + " needs action");
        }
        if (typeof entry.unreadNotice === "number" && entry.unreadNotice > 0) {
          breakdown.push(
            entry.unreadNotice === 1
              ? "1 unread notice"
              : entry.unreadNotice + " unread notices",
          );
        }
        summary = breakdown.length ? base + " (" + breakdown.join(", ") + ")" : base;
      }
      items.push({
        id: teamKey(entry.machine, entry.team) + ":owner_inbox",
        kind: "owner_inbox",
        priority: 4,
        machine: entry.machine,
        team: entry.team,
        seat: null,
        episode: null,
        lab: null,
        state: null,
        reason: null,
        waiting: entry.count,
        what: summary,
        since: entry.since,
      });
    }
  }

  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.priority >= 2 && a.waiting !== b.waiting) return b.waiting - a.waiting;
    const ta = a.since ? Date.parse(a.since) : Number.POSITIVE_INFINITY;
    const tb = b.since ? Date.parse(b.since) : Number.POSITIVE_INFINITY;
    const na = Number.isNaN(ta) ? Number.POSITIVE_INFINITY : ta;
    const nb = Number.isNaN(tb) ? Number.POSITIVE_INFINITY : tb;
    if (na !== nb) return na - nb;
    if (a.machine !== b.machine) {
      if (a.machine === localMachine) return -1;
      if (b.machine === localMachine) return 1;
      return a.machine.localeCompare(b.machine);
    }
    if (a.team !== b.team) return a.team.localeCompare(b.team);
    if ((a.seat ?? "") !== (b.seat ?? "")) return (a.seat ?? "").localeCompare(b.seat ?? "");
    return String(a.episode ?? "").localeCompare(String(b.episode ?? ""));
  });

  return items;
}

export function buildAttentionSnapshot(
  status: StatusSnapshot,
  openAlarms: ReadonlyMap<string, OpenAlarm>,
  eventsState: EventsStreamState,
  now: Date = new Date(),
  extras?: AttentionExtras,
): AttentionSnapshot {
  const localMachine = extras?.localMachine ?? status.localMachine ?? "local";
  const items = attentionItems(status.seats, openAlarms, now, { ...extras, localMachine });
  return {
    items,
    seats: status.seats,
    openAlarms: [...openAlarms.values()],
    warnings: status.warnings,
    remoteAlarmsNote: REMOTE_ALARMS_NOTE,
    eventsConnected: eventsState.connected,
    eventsError: eventsState.error,
    updatedAt: status.updatedAt,
  };
}

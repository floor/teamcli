import { renderListRow } from "material/components/list";
import {
  autosize,
  createVList,
  groups,
  selection,
  snapshots,
  type CreateVListConfig,
  type ItemState,
  type VListPlugin,
  type VListItem,
} from "vlist";
import type { AttentionItem } from "../server/attention";
import type { InboxGroups, InboxMessage, InboxMessageState, TeamInbox } from "../server/inbox";
import { newestFirst, seatKey, teamKey, type Seat, type Team1Event } from "../server/team1";
import type { UsageAccount } from "../server/usage";
import {
  eventMatchesTeam,
  inboxGroupsUnreadCount,
  USAGE_NO_LAB_VALUE,
  type AttentionDrawerKind,
  type InboxSelection,
} from "./drawers";
import {
  groupProjects,
  UNASSIGNED_PROJECT_KEY,
  UNASSIGNED_PROJECT_LABEL,
  type ProjectGroup,
} from "./projects";

export const MAX_LOG_CHARS = 200_000;
export const LOG_FOLLOW_THRESHOLD_PX = 120;
export const UNASSIGNED_LAB_KEY = "__no_lab__";
export const UNASSIGNED_LAB_LABEL = "Other";
export const GROUP_HEADER_HEIGHT = 32;

export type NamedOption = {
  value: string;
  label: string;
};

export type SeatListFilters = {
  teamKey?: string | null;
  machine?: string | null;
  lab?: string | null;
  state?: string | null;
  role?: string | null;
};

export type SeatListRow = VListItem & {
  id: string;
  seat: Seat;
  projectKey: string;
  projectLabel: string;
  teamKey: string;
  teamLabel: string;
  isOrchestrator: boolean;
  groupKey: string;
  groupLabel: string;
  groupMeta: string;
  hasFailed: boolean;
};

export type SeatFilterOptions = {
  machines: string[];
  teams: NamedOption[];
  labs: string[];
  states: string[];
  roles: string[];
};

export type AttentionListFilters = {
  kind?: AttentionDrawerKind;
  machine?: string | null;
  teamKey?: string | null;
  lab?: string | null;
  state?: string | null;
  role?: string | null;
};

export type AttentionSectionKey = Exclude<AttentionDrawerKind, "all">;

export type AttentionListRow = VListItem & {
  id: string;
  item: AttentionItem;
  role: string | null;
  seatKey: string | null;
  groupKey: AttentionSectionKey;
  groupLabel: string;
  groupMeta: string;
  urgent: boolean;
};

export type AttentionFilterOptions = {
  machines: string[];
  teams: NamedOption[];
  labs: string[];
  states: string[];
  roles: string[];
};

export type InboxStateFilter = "all" | "waiting" | "answered" | InboxMessageState;

export type InboxListFilters = {
  state?: InboxStateFilter;
  machine?: string | null;
  teamKey?: string | null;
  lab?: string | null;
  role?: string | null;
};

export type InboxScope = InboxSelection | { kind: "all" };

export type InboxListRow = VListItem & {
  id: string;
  teamInbox: TeamInbox;
  scopeKind: "owner" | "seat";
  sectionLabel: string;
  address: string;
  seat: string | null;
  lab: string | null;
  role: string | null;
  projectKey: string;
  projectLabel: string;
  teamLabel: string;
  message: InboxMessage;
  groupKey: string;
  groupLabel: string;
  groupMeta: string;
};

export type InboxFilterOptions = {
  machines: string[];
  teams: NamedOption[];
  labs: string[];
  states: InboxMessageState[];
  roles: string[];
};

export type EventListFilters = {
  teamKey?: string | null;
  machine?: string | null;
  lab?: string | null;
  state?: string | null;
  role?: string | null;
};

export type EventListRow = VListItem & {
  id: string;
  event: Team1Event;
  machine: string;
  teamKey: string | null;
  lab: string | null;
  seatState: string | null;
  role: string | null;
  dayKey: string;
  groupKey: string;
  groupLabel: string;
};

export type EventFilterOptions = {
  machines: string[];
  teams: NamedOption[];
  labs: string[];
  states: string[];
  roles: string[];
};

export type UsagePaceFilter = "all" | "limited" | "over_pace" | "normal" | "unknown";

export type UsageListFilters = {
  lab?: string | null;
  state?: UsagePaceFilter;
};

export type UsageListRow = VListItem & {
  id: string;
  account: UsageAccount;
  primaryLabKey: string;
  primaryLabLabel: string;
  paceState: Exclude<UsagePaceFilter, "all">;
  groupKey: string;
  groupLabel: string;
};

export type UsageFilterOptions = {
  labs: NamedOption[];
  states: Array<Exclude<UsagePaceFilter, "all">>;
};

export type LogLineItem = VListItem & {
  id: number;
  text: string;
};

type OrderedTeamMeta = {
  key: string;
  machine: string;
  team: string;
  projectKey: string;
  projectLabel: string;
  teamLabel: string;
  isOrchestrator: boolean;
  seats: Seat[];
  waitingTotal: number;
};

const ATTENTION_SECTIONS: ReadonlyArray<{
  key: AttentionSectionKey;
  label: string;
  urgent: boolean;
  matches: (item: AttentionItem) => boolean;
}> = [
  {
    key: "urgent",
    label: "Failures & alarms",
    urgent: true,
    matches: item => item.kind === "failed" || item.kind === "alarm",
  },
  {
    key: "idle_waiting",
    label: "Idle with work waiting",
    urgent: false,
    matches: item => item.kind === "idle_waiting",
  },
  {
    key: "waiting",
    label: "Messages waiting",
    urgent: false,
    matches: item => item.kind === "waiting",
  },
  {
    key: "owner_inbox",
    label: "Owner messages waiting",
    urgent: false,
    matches: item => item.kind === "owner_inbox",
  },
];

const INBOX_BUCKET_ORDER: ReadonlyArray<{
  key: InboxMessageState;
  read: (groups: InboxGroups) => readonly InboxMessage[];
}> = [
  { key: "needs_action", read: groups => groups.needsAction },
  { key: "unread_notice", read: groups => groups.unreadNotice },
  { key: "answered", read: groups => groups.answered },
  { key: "handled", read: groups => groups.handled },
];

const USAGE_STATE_ORDER: ReadonlyArray<Exclude<UsagePaceFilter, "all">> = [
  "limited",
  "over_pace",
  "normal",
  "unknown",
];

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function normalizedValue(value: string | null | undefined): string {
  return value && value.trim() ? value.trim() : "unknown";
}

function teamGroupHeading(projectLabel: string, teamLabel: string, isOrchestrator: boolean, unassigned: boolean): string {
  if (isOrchestrator && !unassigned) {
    return projectLabel;
  }
  return projectLabel + " · " + teamLabel;
}

function seatMapByKey(seats: readonly Seat[]): Map<string, Seat> {
  const map = new Map<string, Seat>();
  for (const seat of seats) {
    map.set(seatKey(seat), seat);
  }
  return map;
}

function buildOrderedProjectTeams(
  seats: readonly Seat[],
  extraTeams: ReadonlyArray<{ key: string; machine: string; team: string }> = [],
): OrderedTeamMeta[] {
  const projectGroups: ProjectGroup[] = groupProjects(seats);
  const seenKeys = new Set<string>();
  const ordered: OrderedTeamMeta[] = [];

  for (const group of projectGroups) {
    for (const team of group.teams) {
      seenKeys.add(team.key);
      ordered.push({
        key: team.key,
        machine: team.machine,
        team: team.team,
        projectKey: group.key,
        projectLabel: group.label,
        teamLabel: team.label,
        isOrchestrator: team.isOrchestrator,
        seats: team.seats,
        waitingTotal: team.waitingTotal,
      });
    }
  }

  const missing = extraTeams
    .filter(team => !seenKeys.has(team.key))
    .sort((a, b) => a.team.localeCompare(b.team) || a.machine.localeCompare(b.machine));

  for (const team of missing) {
    ordered.push({
      key: team.key,
      machine: team.machine,
      team: team.team,
      projectKey: UNASSIGNED_PROJECT_KEY,
      projectLabel: UNASSIGNED_PROJECT_LABEL,
      teamLabel: team.team,
      isOrchestrator: false,
      seats: [],
      waitingTotal: 0,
    });
  }

  return ordered;
}

// --- Seats / Teams ---

export function filterSeats(
  seats: readonly Seat[],
  filters: SeatListFilters = {},
): Seat[] {
  return seats.filter(seat => {
    if (filters.teamKey && teamKey(seat.machine, seat.team) !== filters.teamKey) return false;
    if (filters.machine && seat.machine !== filters.machine) return false;
    if (filters.lab && normalizedValue(seat.lab) !== filters.lab) return false;
    if (filters.state && seat.state !== filters.state) return false;
    if (filters.role && normalizedValue(seat.role) !== filters.role) return false;
    return true;
  });
}

export function seatFilterOptions(seats: readonly Seat[]): SeatFilterOptions {
  const orderedTeams = buildOrderedProjectTeams(seats);
  return {
    machines: sortedUnique(seats.map(seat => seat.machine)),
    teams: orderedTeams.map(team => ({ value: team.key, label: team.teamLabel })),
    labs: sortedUnique(seats.map(seat => normalizedValue(seat.lab))),
    states: sortedUnique(seats.map(seat => seat.state)),
    roles: sortedUnique(seats.map(seat => normalizedValue(seat.role))),
  };
}

export function buildSeatListItems(
  seats: readonly Seat[],
  filters: SeatListFilters = {},
): SeatListRow[] {
  const filtered = filterSeats(seats, filters);
  const projects = groupProjects(filtered);
  const rows: SeatListRow[] = [];

  for (const project of projects) {
    for (const team of project.teams) {
      const seatCountLabel = team.seats.length === 1 ? "1 seat" : team.seats.length + " seats";
      const meta = team.waitingTotal > 0
        ? seatCountLabel + " · " + team.waitingTotal + " waiting"
        : seatCountLabel;
      const hasFailed = team.seats.some(seat => seat.state === "failed");
      const heading = teamGroupHeading(project.label, team.label, team.isOrchestrator, project.unassigned);
      const groupKey = project.key + "::" + team.key;

      for (const seat of team.seats) {
        rows.push({
          id: seatKey(seat),
          seat,
          projectKey: project.key,
          projectLabel: project.label,
          teamKey: team.key,
          teamLabel: team.label,
          isOrchestrator: team.isOrchestrator,
          groupKey,
          groupLabel: heading,
          groupMeta: meta,
          hasFailed,
        });
      }
    }
  }

  return rows;
}

// --- Attention ---

function attentionTeamLabelMap(seats: readonly Seat[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const team of buildOrderedProjectTeams(seats)) {
    map.set(team.key, team.teamLabel);
  }
  return map;
}

export function filterAttentionItems(
  items: readonly AttentionItem[],
  seats: readonly Seat[],
  filters: AttentionListFilters = {},
): AttentionItem[] {
  const bySeat = seatMapByKey(seats);
  return items.filter(item => {
    if (filters.kind && filters.kind !== "all") {
      if (filters.kind === "urgent") {
        if (item.kind !== "failed" && item.kind !== "alarm") return false;
      } else if (item.kind !== filters.kind) {
        return false;
      }
    }
    if (filters.machine && item.machine !== filters.machine) return false;
    if (filters.teamKey && teamKey(item.machine, item.team) !== filters.teamKey) return false;
    if (filters.lab && normalizedValue(item.lab) !== filters.lab) return false;
    if (filters.state && normalizedValue(item.state) !== filters.state) return false;
    if (filters.role) {
      const seat = item.seat ? bySeat.get(seatKey({ machine: item.machine, team: item.team, seat: item.seat })) : undefined;
      if (normalizedValue(seat?.role) !== filters.role) return false;
    }
    return true;
  });
}

export function attentionFilterOptions(
  items: readonly AttentionItem[],
  seats: readonly Seat[],
): AttentionFilterOptions {
  const bySeat = seatMapByKey(seats);
  const labelMap = attentionTeamLabelMap(seats);
  const seenTeams = new Map<string, string>();
  const roles: string[] = [];

  for (const item of items) {
    const key = teamKey(item.machine, item.team);
    if (!seenTeams.has(key)) {
      seenTeams.set(key, labelMap.get(key) ?? item.team);
    }
    const seat = item.seat ? bySeat.get(seatKey({ machine: item.machine, team: item.team, seat: item.seat })) : undefined;
    if (seat?.role) roles.push(seat.role);
  }

  const teams = [...seenTeams.entries()]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));

  return {
    machines: sortedUnique(items.map(item => item.machine)),
    teams,
    labs: sortedUnique(items.map(item => normalizedValue(item.lab))),
    states: sortedUnique(items.map(item => normalizedValue(item.state))),
    roles: sortedUnique(roles),
  };
}

export function buildAttentionListItems(
  items: readonly AttentionItem[],
  seats: readonly Seat[],
  filters: AttentionListFilters = {},
): AttentionListRow[] {
  const bySeat = seatMapByKey(seats);
  const filtered = filterAttentionItems(items, seats, filters);
  const rows: AttentionListRow[] = [];
  const seenIds = new Map<string, number>();

  for (const section of ATTENTION_SECTIONS) {
    const matching = filtered.filter(section.matches);
    if (!matching.length) continue;
    const meta = matching.length === 1 ? "1 item" : matching.length + " items";

    for (const item of matching) {
      const count = seenIds.get(item.id) ?? 0;
      seenIds.set(item.id, count + 1);
      const id = count === 0 ? item.id : item.id + ":" + count;
      const key = item.seat
        ? seatKey({ machine: item.machine, team: item.team, seat: item.seat })
        : null;
      const seat = key ? bySeat.get(key) : undefined;
      rows.push({
        id,
        item,
        role: seat?.role ?? null,
        seatKey: key,
        groupKey: section.key,
        groupLabel: section.label,
        groupMeta: meta,
        urgent: section.urgent,
      });
    }
  }

  return rows;
}

// --- Inbox ---

export function inboxMessageMatchesStateFilter(
  state: InboxMessageState,
  filter: InboxStateFilter | undefined,
): boolean {
  if (!filter || filter === "all") return true;
  if (filter === "waiting") return state === "needs_action" || state === "unread_notice";
  return state === filter;
}

function stableInboxRowId(
  seen: Map<string, number>,
  prefix: string,
  message: InboxMessage,
): string {
  const base = message.id !== null
    ? prefix + ":" + String(message.id)
    : prefix + ":" + (message.at ?? "") + ":" + (message.from ?? "") + ":" + (message.to ?? "");
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : base + "#" + count;
}

export function filterInboxRows(
  rows: readonly InboxListRow[],
  filters: InboxListFilters = {},
): InboxListRow[] {
  return rows.filter(row => {
    if (!inboxMessageMatchesStateFilter(row.message.state, filters.state)) return false;
    if (filters.machine && row.teamInbox.machine !== filters.machine) return false;
    if (filters.teamKey && row.teamInbox.key !== filters.teamKey) return false;
    if (filters.lab && normalizedValue(row.lab) !== filters.lab) return false;
    if (filters.role && normalizedValue(row.role) !== filters.role) return false;
    return true;
  });
}

export function inboxFilterOptions(rows: readonly InboxListRow[]): InboxFilterOptions {
  const seenTeams = new Map<string, string>();
  const labs: string[] = [];
  const roles: string[] = [];
  const statesSet = new Set<InboxMessageState>();

  for (const row of rows) {
    if (!seenTeams.has(row.teamInbox.key)) {
      seenTeams.set(row.teamInbox.key, row.teamLabel);
    }
    if (row.lab) labs.push(row.lab);
    if (row.role) roles.push(row.role);
    statesSet.add(row.message.state);
  }

  return {
    machines: sortedUnique(rows.map(row => row.teamInbox.machine)),
    teams: [...seenTeams.entries()].map(([value, label]) => ({ value, label })),
    labs: sortedUnique(labs),
    states: INBOX_BUCKET_ORDER.map(b => b.key).filter(state => statesSet.has(state)),
    roles: sortedUnique(roles),
  };
}

export function buildInboxListItems(options: {
  seats: readonly Seat[];
  inboxTeams: readonly TeamInbox[];
  selection: InboxScope;
  filters?: InboxListFilters;
}): InboxListRow[] {
  const bySeat = seatMapByKey(options.seats);
  const inboxByKey = new Map<string, TeamInbox>(
    options.inboxTeams.map(team => [team.key, team]),
  );
  const orderedTeams = buildOrderedProjectTeams(options.seats, options.inboxTeams);
  const seenIds = new Map<string, number>();
  const rawRows: InboxListRow[] = [];

  const pushOwnerRows = () => {
    for (const meta of orderedTeams) {
      const teamInbox = inboxByKey.get(meta.key);
      if (!teamInbox) continue;
      const waiting = inboxGroupsUnreadCount(teamInbox.owner);
      const unassigned = meta.projectKey === UNASSIGNED_PROJECT_KEY;
      const teamTitle = teamGroupHeading(meta.projectLabel, meta.teamLabel, meta.isOrchestrator, unassigned);
      const groupLabel = "Owner · " + teamTitle;
      const groupMeta = waiting > 0 ? waiting + " waiting" : teamInbox.ownerAddress;

      for (const bucket of INBOX_BUCKET_ORDER) {
        for (const msg of bucket.read(teamInbox.owner)) {
          rawRows.push({
            id: stableInboxRowId(seenIds, teamInbox.key + ":owner", msg),
            teamInbox,
            scopeKind: "owner",
            sectionLabel: "Owner (" + teamInbox.ownerAddress + ")",
            address: teamInbox.ownerAddress,
            seat: null,
            lab: null,
            role: null,
            projectKey: meta.projectKey,
            projectLabel: meta.projectLabel,
            teamLabel: meta.teamLabel,
            message: msg,
            groupKey: "owner::" + teamInbox.key,
            groupLabel,
            groupMeta,
          });
        }
      }
    }
  };

  const pushTeamSeatRows = (teamKeyFilter: string | null) => {
    for (const meta of orderedTeams) {
      if (teamKeyFilter !== null && meta.key !== teamKeyFilter) continue;
      const teamInbox = inboxByKey.get(meta.key);
      if (!teamInbox) continue;
      const unassigned = meta.projectKey === UNASSIGNED_PROJECT_KEY;
      const teamTitle = teamGroupHeading(meta.projectLabel, meta.teamLabel, meta.isOrchestrator, unassigned);
      const sortedSeats = [...teamInbox.seats].sort((a, b) => a.seat.localeCompare(b.seat));

      const teamWaiting = sortedSeats.reduce((total, entry) => total + inboxGroupsUnreadCount(entry.groups), 0);
      for (const seatInbox of sortedSeats) {
        const seatInfo = bySeat.get(seatKey({
          machine: teamInbox.machine,
          team: teamInbox.team,
          seat: seatInbox.seat,
        }));
        const isSingleTeam = teamKeyFilter !== null;
        const waiting = isSingleTeam ? inboxGroupsUnreadCount(seatInbox.groups) : teamWaiting;
        const groupKey = isSingleTeam
          ? "seat::" + teamInbox.key + "::" + seatInbox.seat
          : "team::" + meta.projectKey + "::" + teamInbox.key;
        const groupLabel = isSingleTeam ? seatInbox.address : teamTitle;
        const groupMeta = waiting > 0 ? waiting + " waiting" : "";

        for (const bucket of INBOX_BUCKET_ORDER) {
          for (const msg of bucket.read(seatInbox.groups)) {
            rawRows.push({
              id: stableInboxRowId(seenIds, teamInbox.key + ":seat-" + seatInbox.seat, msg),
              teamInbox,
              scopeKind: "seat",
              sectionLabel: seatInbox.address,
              address: seatInbox.address,
              seat: seatInbox.seat,
              lab: seatInfo?.lab ?? null,
              role: seatInfo?.role ?? null,
              projectKey: meta.projectKey,
              projectLabel: meta.projectLabel,
              teamLabel: meta.teamLabel,
              message: msg,
              groupKey,
              groupLabel,
              groupMeta,
            });
          }
        }
      }
    }
  };

  if (options.selection.kind === "owner") {
    pushOwnerRows();
  } else if (options.selection.kind === "team") {
    pushTeamSeatRows(options.selection.teamKey);
  } else {
    pushOwnerRows();
    pushTeamSeatRows(null);
  }

  return filterInboxRows(rawRows, options.filters);
}

// --- Events ---

export function eventStableKey(event: Team1Event): string {
  return event.id !== undefined
    ? String(event.id)
    : JSON.stringify([event.at, event.type, event.seat ?? null, event.team ?? null]);
}

function eventMachineName(event: Team1Event): string {
  return typeof event.machine === "string" && event.machine.trim()
    ? event.machine.trim()
    : "local";
}

function pad2(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

export function eventDayKey(at: string, useUtc = false): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "unknown";
  const year = useUtc ? date.getUTCFullYear() : date.getFullYear();
  const month = (useUtc ? date.getUTCMonth() : date.getMonth()) + 1;
  const day = useUtc ? date.getUTCDate() : date.getDate();
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

export function formatEventDayLabel(
  dayKey: string,
  now: Date = new Date(),
  useUtc = false,
): string {
  if (dayKey === "unknown") return "Unknown date";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) return dayKey;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = useUtc
    ? new Date(Date.UTC(year, month - 1, day, 12))
    : new Date(year, month - 1, day, 12);

  const formatted = date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(useUtc ? { timeZone: "UTC" } : {}),
  });

  const todayKey = eventDayKey(now.toISOString(), useUtc);
  const yesterday = new Date(now.getTime() - 86_400_000);
  const yesterdayKey = eventDayKey(yesterday.toISOString(), useUtc);

  if (dayKey === todayKey) return "Today · " + formatted;
  if (dayKey === yesterdayKey) return "Yesterday · " + formatted;
  return formatted;
}

export function filterEventRows(
  rows: readonly EventListRow[],
  filters: EventListFilters = {},
): EventListRow[] {
  return rows.filter(row => {
    if (filters.teamKey) {
      const idx = filters.teamKey.indexOf(":");
      const machine = idx >= 0 ? filters.teamKey.slice(0, idx) : "local";
      const team = idx >= 0 ? filters.teamKey.slice(idx + 1) : filters.teamKey;
      if (!eventMatchesTeam(row.event, { machine, team })) return false;
    }
    if (filters.machine && row.machine !== filters.machine) return false;
    if (filters.lab && normalizedValue(row.lab) !== filters.lab) return false;
    if (filters.state && normalizedValue(row.seatState) !== filters.state) return false;
    if (filters.role && normalizedValue(row.role) !== filters.role) return false;
    return true;
  });
}

export function eventFilterOptions(
  rows: readonly EventListRow[],
  seats: readonly Seat[],
): EventFilterOptions {
  const labelMap = attentionTeamLabelMap(seats);
  const seenTeams = new Map<string, string>();
  const labs: string[] = [];
  const states: string[] = [];
  const roles: string[] = [];

  for (const row of rows) {
    if (row.teamKey && row.event.team && !seenTeams.has(row.teamKey)) {
      seenTeams.set(row.teamKey, labelMap.get(row.teamKey) ?? row.event.team);
    }
    if (row.lab) labs.push(row.lab);
    if (row.seatState) states.push(row.seatState);
    if (row.role) roles.push(row.role);
  }

  return {
    machines: sortedUnique(rows.map(row => row.machine)),
    teams: [...seenTeams.entries()]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value)),
    labs: sortedUnique(labs),
    states: sortedUnique(states),
    roles: sortedUnique(roles),
  };
}

export function buildEventListItems(
  events: readonly Team1Event[],
  seats: readonly Seat[],
  filters: EventListFilters = {},
  options: { limit?: number; now?: Date; useUtc?: boolean } = {},
): EventListRow[] {
  const bySeat = seatMapByKey(seats);
  const ordered = newestFirst([...events]);
  const now = options.now ?? new Date();
  const useUtc = options.useUtc ?? false;

  const allRows: EventListRow[] = ordered.map(event => {
    const machine = eventMachineName(event);
    const tKey = event.team ? teamKey(machine, event.team) : null;
    const seat = event.team && event.seat
      ? bySeat.get(seatKey({ machine, team: event.team, seat: event.seat }))
      : undefined;
    const dayKey = eventDayKey(event.at, useUtc);
    return {
      id: eventStableKey(event),
      event,
      machine,
      teamKey: tKey,
      lab: seat?.lab ?? null,
      seatState: seat?.state ?? null,
      role: seat?.role ?? null,
      dayKey,
      groupKey: dayKey,
      groupLabel: formatEventDayLabel(dayKey, now, useUtc),
    };
  });

  const filtered = filterEventRows(allRows, filters);
  return options.limit !== undefined ? filtered.slice(0, options.limit) : filtered;
}

// --- Usage ---

export function usageAccountPaceState(
  account: Pick<UsageAccount, "wall" | "overPace" | "maxPace">,
): Exclude<UsagePaceFilter, "all"> {
  if (account.wall) return "limited";
  if (account.overPace) return "over_pace";
  if (account.maxPace !== null) return "normal";
  return "unknown";
}

export function usagePaceFilterLabel(state: Exclude<UsagePaceFilter, "all">): string {
  if (state === "limited") return "Limited";
  if (state === "over_pace") return "Over pace";
  if (state === "normal") return "Within pace";
  return "Pace unknown";
}

export function filterUsageAccounts(
  accounts: readonly UsageAccount[],
  filters: UsageListFilters = {},
): UsageAccount[] {
  return accounts.filter(account => {
    if (filters.lab) {
      if (filters.lab === USAGE_NO_LAB_VALUE || filters.lab === UNASSIGNED_LAB_KEY) {
        if (account.labs.length !== 0) return false;
      } else if (!account.labs.includes(filters.lab)) {
        return false;
      }
    }
    if (filters.state && filters.state !== "all") {
      if (usageAccountPaceState(account) !== filters.state) return false;
    }
    return true;
  });
}

export function usageFilterOptions(accounts: readonly UsageAccount[]): UsageFilterOptions {
  const labSet = new Set<string>();
  let hasNoLab = false;
  const statesSet = new Set<Exclude<UsagePaceFilter, "all">>();

  for (const account of accounts) {
    statesSet.add(usageAccountPaceState(account));
    if (!account.labs.length) {
      hasNoLab = true;
    } else {
      for (const lab of account.labs) labSet.add(lab);
    }
  }

  const labs: NamedOption[] = [...labSet]
    .sort((a, b) => a.localeCompare(b))
    .map(lab => ({ value: lab, label: lab }));
  if (hasNoLab) {
    labs.push({ value: USAGE_NO_LAB_VALUE, label: UNASSIGNED_LAB_LABEL });
  }

  return {
    labs,
    states: USAGE_STATE_ORDER.filter(state => statesSet.has(state)),
  };
}

export function buildUsageListItems(
  accounts: readonly UsageAccount[],
  filters: UsageListFilters = {},
): UsageListRow[] {
  const filtered = filterUsageAccounts(accounts, filters);
  const byLab = new Map<string, { label: string; accounts: UsageAccount[] }>();
  const pinnedLab = filters.lab && filters.lab !== USAGE_NO_LAB_VALUE && filters.lab !== UNASSIGNED_LAB_KEY
    ? filters.lab
    : null;

  for (const account of filtered) {
    const primary = pinnedLab
      ? pinnedLab
      : account.labs.length > 0
        ? [...account.labs].sort((a, b) => a.localeCompare(b))[0]!
        : UNASSIGNED_LAB_KEY;
    const label = primary === UNASSIGNED_LAB_KEY ? UNASSIGNED_LAB_LABEL : primary;
    let bucket = byLab.get(primary);
    if (!bucket) {
      bucket = { label, accounts: [] };
      byLab.set(primary, bucket);
    }
    bucket.accounts.push(account);
  }

  const orderedKeys = [...byLab.keys()].sort((a, b) => {
    if (a === UNASSIGNED_LAB_KEY) return 1;
    if (b === UNASSIGNED_LAB_KEY) return -1;
    return a.localeCompare(b);
  });

  const rows: UsageListRow[] = [];
  const seenIds = new Map<string, number>();

  for (const labKey of orderedKeys) {
    const bucket = byLab.get(labKey)!;
    for (const account of bucket.accounts) {
      const count = seenIds.get(account.account) ?? 0;
      seenIds.set(account.account, count + 1);
      const id = count === 0 ? account.account : account.account + ":" + count;
      rows.push({
        id,
        account,
        primaryLabKey: labKey,
        primaryLabLabel: bucket.label,
        paceState: usageAccountPaceState(account),
        groupKey: labKey,
        groupLabel: bucket.label,
      });
    }
  }

  return rows;
}

// --- Log helpers (pure) ---

export function shouldFollowLogEnd(state: {
  isEmpty: boolean;
  scrollPosition: number;
  maxScroll: number;
  threshold?: number;
}): boolean {
  if (state.isEmpty) return true;
  if (state.maxScroll <= 0) return true;
  const threshold = state.threshold ?? LOG_FOLLOW_THRESHOLD_PX;
  return state.maxScroll - state.scrollPosition <= threshold;
}

export function trimLogLines(
  lines: readonly LogLineItem[],
  maxChars: number = MAX_LOG_CHARS,
): { kept: LogLineItem[]; removedIds: number[]; totalChars: number } {
  if (!lines.length) {
    return { kept: [], removedIds: [], totalChars: 0 };
  }

  let totalChars = 0;
  for (const line of lines) {
    totalChars += line.text.length + 1;
  }

  if (totalChars <= maxChars) {
    return { kept: [...lines], removedIds: [], totalChars };
  }

  let start = 0;
  const removedIds: number[] = [];
  while (start < lines.length - 1 && totalChars > maxChars) {
    removedIds.push(lines[start]!.id);
    totalChars -= lines[start]!.text.length + 1;
    start++;
  }

  const kept = lines.slice(start);
  if (kept.length === 1 && kept[0]!.text.length + 1 > maxChars) {
    const sliced = maxChars <= 1 ? "" : kept[0]!.text.slice(1 - maxChars);
    kept[0] = { id: kept[0]!.id, text: sliced };
    totalChars = sliced.length + 1;
  }

  return { kept, removedIds, totalChars };
}

export function splitLogTextToLines(
  text: string,
  startId = 1,
  maxChars: number = MAX_LOG_CHARS,
): { lines: LogLineItem[]; nextId: number } {
  if (!text) return { lines: [], nextId: startId };
  const bounded = text.length > maxChars ? text.slice(-maxChars) : text;
  const raw = bounded.split(/\r?\n/);
  if (raw.length > 0 && raw[raw.length - 1] === "") {
    raw.pop();
  }
  let id = startId;
  const lines = raw.map(line => ({ id: id++, text: line }));
  return { lines, nextId: id };
}

export function diffSnapshotLines(
  prev: readonly LogLineItem[],
  nextText: string,
  nextId: number,
  maxChars: number = MAX_LOG_CHARS,
):
  | { kind: "unchanged"; nextId: number }
  | { kind: "append"; added: LogLineItem[]; nextId: number }
  | { kind: "replace"; lines: LogLineItem[]; nextId: number } {
  const bounded = nextText.length > maxChars ? nextText.slice(-maxChars) : nextText;
  const nextTexts = bounded ? bounded.split(/\r?\n/) : [];
  if (nextTexts.length > 0 && nextTexts[nextTexts.length - 1] === "") {
    nextTexts.pop();
  }

  if (prev.length === nextTexts.length && prev.every((line, i) => line.text === nextTexts[i])) {
    return { kind: "unchanged", nextId };
  }

  if (prev.length > 0 && nextTexts.length > prev.length && prev.every((line, i) => line.text === nextTexts[i])) {
    let id = nextId;
    const added = nextTexts.slice(prev.length).map(text => ({ id: id++, text }));
    return { kind: "append", added, nextId: id };
  }

  let id = nextId;
  const lines = nextTexts.map(text => ({ id: id++, text }));
  return { kind: "replace", lines, nextId: id };
}

// --- Plain-text DOM builders (no innerHTML) ---

const SVG_NS = "http://www.w3.org/2000/svg";

export function createSvgIcon(pathD: string, viewBox = "0 0 24 24"): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", pathD);
  svg.append(path);
  return svg;
}

export function buildMaterialRowElement(options: {
  leadingPath?: string;
  leadingViewBox?: string;
  overline?: string;
  headline: string;
  supportingText?: string;
  trailingText?: string;
  selected?: boolean;
  lines?: 1 | 2 | 3;
}): HTMLElement {
  let leading: HTMLElement | undefined;
  if (options.leadingPath) {
    leading = document.createElement("span");
    leading.append(createSvgIcon(options.leadingPath, options.leadingViewBox));
  }
  const row = renderListRow({
    lines: options.lines ?? 3,
    selected: options.selected,
    headline: options.headline,
    overline: options.overline,
    supportingText: options.supportingText,
    leading: leading ? { type: "icon", content: leading } : undefined,
    trailing: options.trailingText ? { type: "text", content: options.trailingText } : undefined,
  });
  row.classList.add("console-row");
  return row;
}

export function buildGroupHeaderElement(
  title: string,
  meta?: string,
  options: { urgent?: boolean } = {},
): HTMLElement {
  const header = document.createElement("div");
  header.className = options.urgent
    ? "console-group-header console-group-header--urgent"
    : "console-group-header";

  const titleEl = document.createElement("span");
  titleEl.className = "console-group-header__title";
  titleEl.textContent = title;
  header.append(titleEl);

  if (meta) {
    const metaEl = document.createElement("span");
    metaEl.className = "console-group-header__meta";
    metaEl.textContent = meta;
    header.append(metaEl);
  }

  return header;
}

// --- Managed vlist wrapper ---

type GroupedRow = VListItem & {
  groupKey: string;
  groupLabel: string;
  groupMeta?: string;
  urgent?: boolean;
  hasFailed?: boolean;
};

export function describeGroups(items: readonly GroupedRow[], countLabel?: string) {
  const headers = new Map<string, { label: string; meta?: string; urgent: boolean; count: number }>();
  for (const row of items) {
    const previous = headers.get(row.groupKey);
    if (previous) {
      previous.count++;
    } else {
      headers.set(row.groupKey, {
        label: row.groupLabel,
        meta: row.groupMeta,
        urgent: Boolean(row.urgent || row.hasFailed),
        count: 1,
      });
    }
  }
  if (countLabel) {
    for (const header of headers.values()) {
      header.meta = header.count + " " + countLabel + (header.count === 1 ? "" : "s");
    }
  }
  return { headers, signature: JSON.stringify([...headers]) };
}

export type ManagedVList<T extends VListItem> = {
  setItems(items: T[], options?: { preserveScroll?: boolean }): void;
  setSelected(id: string | number | null): void;
  destroy(): void;
};

export function createManagedGroupedList<T extends GroupedRow>(options: {
  container: HTMLElement;
  ariaLabel: string;
  items: T[];
  estimatedHeight: number;
  renderItem: (item: T, index: number, state: ItemState) => HTMLElement;
  countLabel?: string;
  initialSelectedId?: string | number | null;
  onSelect: (item: T) => void;
  /** Where this list keeps its scroll position (sessionStorage), read when scrolled. */
  scrollKey?: () => string;
  /** Custom group header renderer (e.g. a material list subheader) and its height. */
  headerTemplate?: (label: string, meta: string | undefined, urgent: boolean) => HTMLElement;
  headerHeight?: number;
}): ManagedVList<T> {
  let currentItems = [...options.items];
  let descriptions = describeGroups(currentItems, options.countLabel);
  let suppressSelect = false;

  const config: CreateVListConfig<T> = {
    container: options.container,
    ariaLabel: options.ariaLabel,
    items: currentItems,
    item: {
      estimatedHeight: options.estimatedHeight,
      template: (item, index, state) => options.renderItem(item, index, state),
    },
  };

  const list = createVList(config, [
    autosize<T>(),
    groups<T>({
      getGroupForIndex: (index, item) => {
        const entry = item ?? currentItems[index];
        return entry?.groupKey ?? "";
      },
      header: {
        height: options.headerHeight ?? GROUP_HEADER_HEIGHT,
        template: groupKey => {
          const info = descriptions.headers.get(groupKey);
          if (options.headerTemplate) return options.headerTemplate(info?.label ?? groupKey, info?.meta, !!info?.urgent);
          return buildGroupHeaderElement(info?.label ?? groupKey, info?.meta, { urgent: info?.urgent });
        },
      },
      sticky: true,
    }),
    selection<T>({
      mode: "single",
      initial: options.initialSelectedId != null ? [options.initialSelectedId] : undefined,
    }),
    snapshots<T>({ restorePosition: "anchor" }),
  ]);

  const unsubSelect = list.on("selection:change", ({ items }) => {
    if (suppressSelect) return;
    const chosen = items[0];
    if (chosen) {
      options.onSelect(chosen);
    }
  });

  // Keep the scroll position per view, and restore it once the list has items.
  let restored = false;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const restoreSaved = () => {
    if (restored || !options.scrollKey || currentItems.length === 0) return;
    restored = true;
    try {
      const saved = sessionStorage.getItem(options.scrollKey());
      if (saved) void list.restoreScroll(JSON.parse(saved), false);
    } catch {}
  };
  const onScroll = () => {
    if (!options.scrollKey || !restored) return;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        sessionStorage.setItem(options.scrollKey!(), JSON.stringify(list.getScrollSnapshot()));
      } catch {}
    }, 200);
  };
  if (options.scrollKey) {
    options.container.addEventListener("scroll", onScroll, { capture: true, passive: true });
    requestAnimationFrame(restoreSaved);
  }

  return {
    setItems(nextItems, opts) {
      const next = describeGroups(nextItems, options.countLabel);
      // vlist 3.12 reuses boundaries and sticky text for equal row counts.
      const sameLengthGroupChange = nextItems.length === currentItems.length &&
        next.signature !== descriptions.signature;
      currentItems = [...nextItems];
      descriptions = next;

      if (sameLengthGroupChange) {
        const snap = opts?.preserveScroll !== false ? list.getScrollSnapshot() : null;
        list.setItems([]);
        list.setItems(currentItems);
        if (snap) {
          void list.restoreScroll(snap, false);
        } else if (currentItems.length > 0) {
          list.scrollToIndex(0, "start");
        }
        return;
      }

      list.setItems(currentItems);
      if (opts?.preserveScroll === false && currentItems.length > 0 && restored) {
        list.scrollToIndex(0, "start");
      }
      if (!restored) requestAnimationFrame(restoreSaved);
    },
    setSelected(id) {
      suppressSelect = true;
      try {
        if (id === null) {
          list.clearSelection();
        } else {
          list.select(id);
        }
      } finally {
        suppressSelect = false;
      }
    },
    destroy() {
      unsubSelect();
      if (saveTimer !== null) clearTimeout(saveTimer);
      options.container.removeEventListener("scroll", onScroll, { capture: true });
      list.destroy();
    },
  };
}

export function createManagedPlainList<T extends VListItem>(options: {
  container: HTMLElement;
  ariaLabel: string;
  items: T[];
  estimatedHeight: number;
  renderItem: (item: T, index: number, state: ItemState) => HTMLElement;
}) {
  const config: CreateVListConfig<T> = {
    container: options.container,
    ariaLabel: options.ariaLabel,
    items: [...options.items],
    item: {
      estimatedHeight: options.estimatedHeight,
      template: (item, index, state) => options.renderItem(item, index, state),
    },
  };

  return createVList(config, [autosize<T>()]);
}

// --- Managed live / snapshot log vlist ---

export type ManagedLogVList = {
  readonly element: HTMLElement;
  readonly lineCount: number;
  appendLine(text: string): void;
  applySnapshot(text: string): void;
  reset(): void;
  destroy(): void;
};

export function createManagedLogList(options: {
  container: HTMLElement;
  ariaLabel: string;
  maxChars?: number;
}): ManagedLogVList {
  const maxChars = Math.max(1, options.maxChars ?? MAX_LOG_CHARS);
  let lines: LogLineItem[] = [];
  let nextId = 1;
  let totalChars = 0;
  let shouldFollow = () => true;
  let scrollToEnd: () => void;
  const followEnd: VListPlugin<LogLineItem> = {
    name: "follow-log-end",
    setup({ scroll }) {
      scrollToEnd = () => scroll.to(scroll.getMaxPixelEquivalent());
      shouldFollow = () => shouldFollowLogEnd({
        isEmpty: lines.length === 0,
        scrollPosition: scroll.getPixelEquivalent(),
        maxScroll: scroll.getMaxPixelEquivalent(),
      });
    },
  };

  const config: CreateVListConfig<LogLineItem> = {
    container: options.container,
    ariaLabel: options.ariaLabel,
    items: [],
    reverse: true,
    item: {
      estimatedHeight: 22,
      template: item => {
        const row = document.createElement("div");
        row.className = "log-line";
        row.textContent = item.text.length > 0 ? item.text : "\u00A0";
        return row;
      },
    },
  };

  const list = createVList(config, [autosize<LogLineItem>(), followEnd]);

  function append(added: LogLineItem[]) {
    const follow = shouldFollow();
    for (const line of added) {
      if (line.text.length >= maxChars) line.text = maxChars === 1 ? "" : line.text.slice(1 - maxChars);
      totalChars += line.text.length + 1;
      lines.push(line);
    }
    list.appendItems(added);
    if (totalChars > maxChars) {
      let count = 0;
      while (totalChars > maxChars && count < lines.length) {
        totalChars -= lines[count++]!.text.length + 1;
      }
      list.removeItems(lines.splice(0, count).map(line => line.id));
    }
    if (follow && lines.length) scrollToEnd();
  }

  return {
    get element() {
      return list.element;
    },
    get lineCount() {
      return lines.length;
    },
    appendLine(text: string) {
      append([{ id: nextId++, text }]);
    },
    applySnapshot(text: string) {
      const diff = diffSnapshotLines(lines, text, nextId, maxChars);
      nextId = diff.nextId;
      if (diff.kind === "unchanged") return;
      if (diff.kind === "append") return append(diff.added);
      const follow = shouldFollow();
      const trimmed = trimLogLines(diff.lines, maxChars);
      lines = trimmed.kept;
      totalChars = trimmed.totalChars;
      list.setItems([...lines]);
      if (follow && lines.length) scrollToEnd();
    },
    reset() {
      lines = [];
      totalChars = 0;
      list.setItems([]);
    },
    destroy() {
      list.destroy();
    },
  };
}

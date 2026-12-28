import type { AttentionItem } from "../server/attention";
import type { InboxGroups, TeamInbox } from "../server/inbox";
import type { Seat, Team1Event } from "../server/team1";
import type { UsageAccount } from "../server/usage";
import {
  groupProjects,
  UNASSIGNED_PROJECT_KEY,
  UNASSIGNED_PROJECT_LABEL,
  type ProjectGroup,
} from "./projects";

export type AttentionDrawerKind = "all" | "urgent" | "idle_waiting" | "waiting" | "owner_inbox";

export type InboxSelection =
  | { kind: "owner" }
  | { kind: "team"; teamKey: string };

export type DrawerLeafEntry = {
  value: string;
  label: string;
  badge?: string;
  disabled?: boolean;
};

export type DrawerGroupEntry = {
  value: string;
  label: string;
  expanded: boolean;
  items: DrawerLeafEntry[];
};

export type DrawerEntry = DrawerLeafEntry | DrawerGroupEntry;

export type DrawerModel = {
  ariaLabel: string;
  entries: DrawerEntry[];
  activeValue: string;
  allowExpandAll: boolean;
};

export const ALL_TEAMS_VALUE = "__all_teams__";
export const INBOX_OWNER_VALUE = "__owner__";
export const EVENTS_ALL_VALUE = "__events_all__";
export const USAGE_ALL_VALUE = "__usage_all__";
export const USAGE_NO_LAB_VALUE = "__usage_lab_none__";

const ATTENTION_PREFIX = "__attention_";
const USAGE_LAB_PREFIX = "__usage_lab_";

export function isDrawerGroup(entry: DrawerEntry): entry is DrawerGroupEntry {
  return "items" in entry;
}

export function attentionDrawerValue(kind: AttentionDrawerKind): string {
  return ATTENTION_PREFIX + kind + "__";
}

export function parseAttentionDrawerValue(value: string): AttentionDrawerKind | null {
  if (!value.startsWith(ATTENTION_PREFIX) || !value.endsWith("__")) return null;
  const inner = value.slice(ATTENTION_PREFIX.length, -2);
  if (
    inner === "all" ||
    inner === "urgent" ||
    inner === "idle_waiting" ||
    inner === "waiting" ||
    inner === "owner_inbox"
  ) {
    return inner;
  }
  return null;
}

export function usageLabValue(lab: string): string {
  return USAGE_LAB_PREFIX + lab;
}

export function parseUsageLabValue(value: string): string | null {
  if (value === USAGE_ALL_VALUE || value === USAGE_NO_LAB_VALUE) return null;
  if (!value.startsWith(USAGE_LAB_PREFIX)) return null;
  const lab = value.slice(USAGE_LAB_PREFIX.length);
  return lab.length > 0 ? lab : null;
}

export function inboxGroupsUnreadCount(
  groups: Pick<InboxGroups, "needsAction" | "unreadNotice">,
): number {
  return groups.needsAction.length + groups.unreadNotice.length;
}

export function ownerInboxUnreadCount(teams: readonly TeamInbox[]): number {
  return teams.reduce((sum, team) => sum + inboxGroupsUnreadCount(team.owner), 0);
}

export function teamSeatInboxUnreadCount(team: Pick<TeamInbox, "seats">): number {
  return team.seats.reduce((sum, seat) => sum + inboxGroupsUnreadCount(seat.groups), 0);
}

export function eventMatchesTeam(
  event: Pick<Team1Event, "team"> & { machine?: unknown },
  team: { team: string; machine: string },
): boolean {
  if (!event.team || event.team !== team.team) return false;
  const eventMachine = typeof event.machine === "string" && event.machine.trim()
    ? event.machine.trim()
    : "local";
  return eventMachine === team.machine;
}

function formatBadge(count: number): string | undefined {
  return count > 0 ? String(count) : undefined;
}

function isGroupExpanded(
  groupKey: string,
  teamKeys: readonly string[],
  selectedTeamKey: string | null,
  expandedState: ReadonlyMap<string, boolean>,
): boolean {
  if (expandedState.has(groupKey)) {
    return expandedState.get(groupKey) === true;
  }
  return selectedTeamKey !== null && teamKeys.includes(selectedTeamKey);
}

function buildProjectGroupsWithFallback(
  seats: readonly Seat[],
  extraTeams: ReadonlyArray<{ key: string; team: string; machine: string }> = [],
): Array<{
  key: string;
  label: string;
  teams: Array<{ key: string; team: string; machine: string; label: string; waitingTotal: number }>;
}> {
  const projectGroups: ProjectGroup[] = groupProjects(seats);
  const seenTeamKeys = new Set<string>();
  const result = projectGroups.map(group => ({
    key: group.key,
    label: group.label,
    teams: group.teams.map(team => {
      seenTeamKeys.add(team.key);
      return {
        key: team.key,
        team: team.team,
        machine: team.machine,
        label: team.label,
        waitingTotal: team.waitingTotal,
      };
    }),
  }));

  const missing = extraTeams
    .filter(team => !seenTeamKeys.has(team.key))
    .sort((a, b) => a.team.localeCompare(b.team) || a.machine.localeCompare(b.machine));

  if (missing.length > 0) {
    let unassigned = result.find(group => group.key === UNASSIGNED_PROJECT_KEY);
    if (!unassigned) {
      unassigned = {
        key: UNASSIGNED_PROJECT_KEY,
        label: UNASSIGNED_PROJECT_LABEL,
        teams: [],
      };
      result.push(unassigned);
    }
    for (const team of missing) {
      unassigned.teams.push({
        key: team.key,
        team: team.team,
        machine: team.machine,
        label: team.team,
        waitingTotal: 0,
      });
    }
  }

  return result;
}

export function buildTeamsDrawerModel(options: {
  seats: readonly Seat[];
  selectedTeamKey: string | null;
  expanded: ReadonlyMap<string, boolean>;
  includeOverview?: boolean;
}): DrawerModel {
  const groups = buildProjectGroupsWithFallback(options.seats);
  const entries: DrawerEntry[] = [];
  if (options.includeOverview !== false) {
    entries.push({ value: ALL_TEAMS_VALUE, label: "All teams" });
  }
  if (!groups.length) {
    entries.push({ value: "__no-projects__", label: "No projects loaded", disabled: true });
  } else {
    for (const group of groups) {
      entries.push({
        value: group.key,
        label: group.label,
        expanded: isGroupExpanded(
          group.key,
          group.teams.map(t => t.key),
          options.selectedTeamKey,
          options.expanded,
        ),
        items: group.teams.map(team => ({
          value: team.key,
          label: team.label,
          badge: formatBadge(team.waitingTotal),
        })),
      });
    }
  }

  return {
    ariaLabel: "Projects and teams",
    entries,
    activeValue: options.selectedTeamKey ?? ALL_TEAMS_VALUE,
    allowExpandAll: groups.length > 0,
  };
}

export function buildInboxDrawerModel(options: {
  seats: readonly Seat[];
  inboxTeams: readonly TeamInbox[];
  selection: InboxSelection;
  expanded: ReadonlyMap<string, boolean>;
  /** Attention is the Inbox drawer's first entry. Omit to leave it out. */
  attentionCount?: number;
  attentionActive?: boolean;
}): DrawerModel {
  const inboxByKey = new Map<string, TeamInbox>(
    options.inboxTeams.map(team => [team.key, team]),
  );
  const selectedTeamKey = options.selection.kind === "team" ? options.selection.teamKey : null;
  const groups = buildProjectGroupsWithFallback(options.seats, options.inboxTeams);
  const ownerUnread = ownerInboxUnreadCount(options.inboxTeams);

  const entries: DrawerEntry[] = [];
  if (options.attentionCount !== undefined) {
    entries.push({
      value: attentionDrawerValue("all"),
      label: "Attention",
      badge: formatBadge(options.attentionCount),
    });
  }
  entries.push({
    value: INBOX_OWNER_VALUE,
    label: "Owner",
    badge: formatBadge(ownerUnread),
  });

  if (!groups.length) {
    entries.push({ value: "__no-inboxes__", label: "No team inboxes loaded", disabled: true });
  } else {
    for (const group of groups) {
      entries.push({
        value: group.key,
        label: group.label,
        expanded: isGroupExpanded(
          group.key,
          group.teams.map(t => t.key),
          selectedTeamKey,
          options.expanded,
        ),
        items: group.teams.map(team => {
          const teamInbox = inboxByKey.get(team.key);
          const unread = teamInbox ? teamSeatInboxUnreadCount(teamInbox) : 0;
          return {
            value: team.key,
            label: team.label,
            badge: formatBadge(unread),
          };
        }),
      });
    }
  }

  return {
    ariaLabel: "Inboxes",
    entries,
    activeValue: options.attentionActive
      ? attentionDrawerValue("all")
      : selectedTeamKey ?? INBOX_OWNER_VALUE,
    // First row ("Owner") carries its own unread count badge, which the sibling
    // unfold button would overlap on the right edge of the first row.
    allowExpandAll: false,
  };
}

export function buildAttentionDrawerModel(options: {
  items: readonly AttentionItem[];
  filter: AttentionDrawerKind;
  includeOverview?: boolean;
}): DrawerModel {
  const urgentCount = options.items.filter(
    item => item.kind === "failed" || item.kind === "alarm",
  ).length;
  const idleWaitingCount = options.items.filter(item => item.kind === "idle_waiting").length;
  const waitingCount = options.items.filter(item => item.kind === "waiting").length;
  const ownerInboxCount = options.items.filter(item => item.kind === "owner_inbox").length;

  const entries: DrawerEntry[] = [];
  if (options.includeOverview !== false) {
    entries.push({
      value: attentionDrawerValue("all"),
      label: "All",
      badge: formatBadge(options.items.length),
    });
  }
  entries.push(
    {
      value: attentionDrawerValue("urgent"),
      label: "Failures & alarms",
      badge: formatBadge(urgentCount),
    },
    {
      value: attentionDrawerValue("idle_waiting"),
      label: "Idle with work waiting",
      badge: formatBadge(idleWaitingCount),
    },
    {
      value: attentionDrawerValue("waiting"),
      label: "Messages waiting",
      badge: formatBadge(waitingCount),
    },
    {
      value: attentionDrawerValue("owner_inbox"),
      label: "Owner messages waiting",
      badge: formatBadge(ownerInboxCount),
    },
  );

  return {
    ariaLabel: "Attention categories",
    entries,
    activeValue: attentionDrawerValue(options.filter),
    allowExpandAll: false,
  };
}

export function buildEventsDrawerModel(options: {
  seats: readonly Seat[];
  events: readonly Team1Event[];
  selectedTeamKey: string | null;
  expanded: ReadonlyMap<string, boolean>;
  includeOverview?: boolean;
}): DrawerModel {
  const groups = buildProjectGroupsWithFallback(options.seats);
  const entries: DrawerEntry[] = [];
  if (options.includeOverview !== false) {
    entries.push({ value: EVENTS_ALL_VALUE, label: "All events" });
  }
  if (!groups.length) {
    entries.push({ value: "__no-projects__", label: "No projects loaded", disabled: true });
  } else {
    for (const group of groups) {
      entries.push({
        value: group.key,
        label: group.label,
        expanded: isGroupExpanded(
          group.key,
          group.teams.map(t => t.key),
          options.selectedTeamKey,
          options.expanded,
        ),
        items: group.teams.map(team => {
          const count = options.events.filter(event => eventMatchesTeam(event, team)).length;
          return {
            value: team.key,
            label: team.label,
            badge: formatBadge(count),
          };
        }),
      });
    }
  }

  return {
    ariaLabel: "Events by project and team",
    entries,
    activeValue: options.selectedTeamKey ?? EVENTS_ALL_VALUE,
    allowExpandAll: groups.length > 0,
  };
}

export function buildUsageDrawerModel(options: {
  accounts: readonly UsageAccount[];
  selectedLab: string | null;
  includeOverview?: boolean;
}): DrawerModel {
  const labCounts = new Map<string, number>();
  let noLabCount = 0;
  for (const account of options.accounts) {
    if (!account.labs.length) {
      noLabCount++;
      continue;
    }
    for (const lab of new Set(account.labs)) {
      labCounts.set(lab, (labCounts.get(lab) ?? 0) + 1);
    }
  }

  const entries: DrawerEntry[] = [];
  if (options.includeOverview !== false) {
    entries.push({
      value: USAGE_ALL_VALUE,
      label: "All labs",
      badge: formatBadge(options.accounts.length),
    });
  }

  const labs = [...labCounts.keys()].sort((a, b) => a.localeCompare(b));
  for (const lab of labs) {
    entries.push({
      value: usageLabValue(lab),
      label: lab,
      badge: formatBadge(labCounts.get(lab) ?? 0),
    });
  }

  if (noLabCount > 0) {
    entries.push({
      value: USAGE_NO_LAB_VALUE,
      label: "Other",
      badge: formatBadge(noLabCount),
    });
  }

  const activeValue = options.selectedLab === null
    ? USAGE_ALL_VALUE
    : options.selectedLab === USAGE_NO_LAB_VALUE
      ? USAGE_NO_LAB_VALUE
      : usageLabValue(options.selectedLab);

  return {
    ariaLabel: "Usage by lab",
    entries,
    activeValue,
    allowExpandAll: false,
  };
}

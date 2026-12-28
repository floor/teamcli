import { describe, expect, test } from "bun:test";
import {
  ALL_TEAMS_VALUE,
  attentionDrawerValue,
  buildAttentionDrawerModel,
  buildEventsDrawerModel,
  buildInboxDrawerModel,
  buildTeamsDrawerModel,
  buildUsageDrawerModel,
  EVENTS_ALL_VALUE,
  INBOX_OWNER_VALUE,
  inboxGroupsUnreadCount,
  isDrawerGroup,
  ownerInboxUnreadCount,
  parseAttentionDrawerValue,
  parseUsageLabValue,
  teamSeatInboxUnreadCount,
  USAGE_ALL_VALUE,
  USAGE_NO_LAB_VALUE,
  usageLabValue,
} from "../src/client/drawers";
import { UNASSIGNED_PROJECT_KEY } from "../src/client/projects";
import type { AttentionItem } from "../src/server/attention";
import type { InboxGroups, InboxMessage, TeamInbox } from "../src/server/inbox";
import { parseStatus, type Team1Event } from "../src/server/team1";
import type { UsageAccount } from "../src/server/usage";

function makeMsg(state: InboxMessage["state"], text = "msg"): InboxMessage {
  return {
    id: 1,
    team: "beta-core",
    seat: null,
    from: "lead@beta-core",
    to: "team@beta-core",
    at: "2026-12-28T17:00:00.000Z",
    text,
    turn: null,
    kind: null,
    task: state === "needs_action",
    replyTo: null,
    done: state === "handled",
    answered: state === "answered",
    state,
  };
}

function makeGroups(counts: {
  needsAction?: number;
  unreadNotice?: number;
  answered?: number;
  handled?: number;
}): InboxGroups {
  return {
    needsAction: Array.from({ length: counts.needsAction ?? 0 }, () => makeMsg("needs_action")),
    unreadNotice: Array.from({ length: counts.unreadNotice ?? 0 }, () => makeMsg("unread_notice")),
    answered: Array.from({ length: counts.answered ?? 0 }, () => makeMsg("answered")),
    handled: Array.from({ length: counts.handled ?? 0 }, () => makeMsg("handled")),
  };
}

function makeTeamInbox(
  machine: string,
  team: string,
  ownerCounts: Parameters<typeof makeGroups>[0],
  seatCounts: Array<{ seat: string; counts: Parameters<typeof makeGroups>[0] }>,
): TeamInbox {
  return {
    key: machine + ":" + team,
    machine,
    team,
    ownerAddress: "team@" + team,
    owner: makeGroups(ownerCounts),
    seats: seatCounts.map(({ seat, counts }) => ({
      seat,
      address: seat + "@" + team,
      groups: makeGroups(counts),
    })),
  };
}

const sampleSeats = parseStatus(
  JSON.stringify([
    { seat: "lead", team: "beta-core", machine: "local", project: "beta", state: "working", waiting: 2 },
    { seat: "builder", team: "gamma-ext", machine: "remote", project: "gamma", projectOrchestrator: "gamma-ext", state: "idle", waiting: 0 },
    { seat: "builder", team: "gamma-docs", machine: "local", project: "gamma", projectOrchestrator: "gamma-ext", state: "working", waiting: 1 },
    { seat: "lead", team: "alpha-core", machine: "local", project: "alpha", projectOrchestrator: "alpha-core", state: "working", waiting: 0 },
    { seat: "lead", team: "alpha-web", machine: "remote", project: "alpha", projectOrchestrator: "alpha-core", state: "idle", waiting: 3 },
  ]),
);

describe("inbox unread counts and drawer", () => {
  test("counts needs_action + unread_notice separately for Owner and team seat inboxes", () => {
    const beta = makeTeamInbox(
      "local",
      "beta-core",
      { needsAction: 2, unreadNotice: 1, answered: 5, handled: 3 },
      [
        { seat: "lead", counts: { needsAction: 1, unreadNotice: 2, answered: 4 } },
        { seat: "worker-2", counts: { needsAction: 0, unreadNotice: 1, handled: 2 } },
      ],
    );
    const gammaExt = makeTeamInbox(
      "remote",
      "gamma-ext",
      { needsAction: 1, unreadNotice: 0 },
      [
        { seat: "builder", counts: { needsAction: 0, unreadNotice: 0, answered: 2 } },
      ],
    );

    expect(inboxGroupsUnreadCount(beta.owner)).toBe(3);
    expect(ownerInboxUnreadCount([beta, gammaExt])).toBe(4);
    expect(teamSeatInboxUnreadCount(beta)).toBe(4);
    expect(teamSeatInboxUnreadCount(gammaExt)).toBe(0);
  });

  test("builds Inbox drawer with Owner first, project disclosure groups, team-only labels, and team unread badges", () => {
    const inboxTeams: TeamInbox[] = [
      makeTeamInbox(
        "local",
        "beta-core",
        { needsAction: 2, unreadNotice: 1 },
        [{ seat: "lead", counts: { needsAction: 1, unreadNotice: 1 } }],
      ),
      makeTeamInbox(
        "remote",
        "gamma-ext",
        { needsAction: 4 },
        [{ seat: "builder", counts: { needsAction: 0, unreadNotice: 0 } }],
      ),
      makeTeamInbox(
        "local",
        "gamma-docs",
        { needsAction: 0 },
        [{ seat: "builder", counts: { needsAction: 3, unreadNotice: 0 } }],
      ),
      makeTeamInbox(
        "local",
        "alpha-core",
        { unreadNotice: 1 },
        [{ seat: "lead", counts: { needsAction: 2 } }],
      ),
      makeTeamInbox(
        "remote",
        "alpha-web",
        { needsAction: 0 },
        [{ seat: "lead", counts: { unreadNotice: 5 } }],
      ),
    ];

    const ownerModel = buildInboxDrawerModel({
      seats: sampleSeats,
      inboxTeams,
      selection: { kind: "owner" },
      expanded: new Map(),
    });

    expect(ownerModel.activeValue).toBe(INBOX_OWNER_VALUE);
    expect(ownerModel.allowExpandAll).toBe(false);
    expect(ownerModel.entries[0]).toEqual({
      value: INBOX_OWNER_VALUE,
      label: "Owner",
      badge: "8",
    });

    const groups = ownerModel.entries.slice(1).filter(isDrawerGroup);
    expect(groups.map(g => [g.value, g.label, g.expanded])).toEqual([
      ["alpha", "alpha", false],
      ["beta", "beta", false],
      ["gamma", "gamma", false],
    ]);

    const gamma = groups.find(g => g.value === "gamma")!;
    expect(gamma.items).toEqual([
      { value: "remote:gamma-ext", label: "gamma", badge: undefined },
      { value: "local:gamma-docs", label: "gamma-docs", badge: "3" },
    ]);

    const alpha = groups.find(g => g.value === "alpha")!;
    expect(alpha.items).toEqual([
      { value: "local:alpha-core", label: "alpha", badge: "2" },
      { value: "remote:alpha-web", label: "alpha-web", badge: "5" },
    ]);

    const teamSelectedModel = buildInboxDrawerModel({
      seats: sampleSeats,
      inboxTeams,
      selection: { kind: "team", teamKey: "remote:alpha-web" },
      expanded: new Map(),
    });
    expect(teamSelectedModel.activeValue).toBe("remote:alpha-web");
    expect(teamSelectedModel.entries.slice(1).filter(isDrawerGroup).map(g => [g.value, g.expanded])).toEqual([
      ["alpha", true],
      ["beta", false],
      ["gamma", false],
    ]);
  });

  test("places inbox teams missing from status into Unassigned so they remain reachable", () => {
    const extra = makeTeamInbox(
      "local",
      "orphan",
      { needsAction: 1 },
      [{ seat: "lead", counts: { needsAction: 2 } }],
    );
    const model = buildInboxDrawerModel({
      seats: [],
      inboxTeams: [extra],
      selection: { kind: "owner" },
      expanded: new Map(),
    });
    const groups = model.entries.slice(1).filter(isDrawerGroup);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toEqual({
      value: UNASSIGNED_PROJECT_KEY,
      label: "Unassigned",
      expanded: false,
      items: [{ value: "local:orphan", label: "orphan", badge: "2" }],
    });
  });
});

describe("Teams, Attention, Events and Usage drawers", () => {
  test("Teams drawer keeps All teams first, project groups, and waiting counts", () => {
    const model = buildTeamsDrawerModel({
      seats: sampleSeats,
      selectedTeamKey: "local:beta-core",
      expanded: new Map(),
    });
    expect(model.activeValue).toBe("local:beta-core");
    expect(model.allowExpandAll).toBe(true);
    expect(model.entries[0]).toEqual({ value: ALL_TEAMS_VALUE, label: "All teams" });
    const groups = model.entries.slice(1).filter(isDrawerGroup);
    expect(groups.map(g => [g.value, g.expanded])).toEqual([
      ["alpha", false],
      ["beta", true],
      ["gamma", false],
    ]);
    expect(groups[1]!.items).toEqual([
      { value: "local:beta-core", label: "beta-core", badge: "2" },
    ]);
  });

  test("Attention drawer groups by kind with combined failed + alarm urgent count", () => {
    const items: AttentionItem[] = [
      { id: "1", kind: "failed", priority: 1, machine: "local", team: "beta-core", seat: "worker-2", episode: null, lab: "google", state: "failed", reason: null, waiting: 0, what: "failed", since: null },
      { id: "2", kind: "alarm", priority: 2, machine: "local", team: "beta-core", seat: "worker-1", episode: "e1", lab: "openai", state: "blocked", reason: null, waiting: 0, what: "alarm", since: null },
      { id: "3", kind: "idle_waiting", priority: 3, machine: "local", team: "alpha-core", seat: "builder", episode: null, lab: "xai", state: "idle", reason: null, waiting: 1, what: "idle", since: null },
      { id: "4", kind: "owner_inbox", priority: 5, machine: "local", team: "beta-core", seat: null, episode: null, lab: null, state: null, reason: null, waiting: 2, what: "owner", since: null },
    ];
    const model = buildAttentionDrawerModel({ items, filter: "urgent" });
    expect(model.activeValue).toBe(attentionDrawerValue("urgent"));
    expect(parseAttentionDrawerValue(model.activeValue)).toBe("urgent");
    expect(model.allowExpandAll).toBe(false);
    expect(model.entries).toEqual([
      { value: attentionDrawerValue("all"), label: "All", badge: "4" },
      { value: attentionDrawerValue("urgent"), label: "Failures & alarms", badge: "2" },
      { value: attentionDrawerValue("idle_waiting"), label: "Idle with work waiting", badge: "1" },
      { value: attentionDrawerValue("waiting"), label: "Messages waiting", badge: undefined },
      { value: attentionDrawerValue("owner_inbox"), label: "Owner messages waiting", badge: "1" },
    ]);
  });

  test("Events drawer groups by project -> team and counts buffered events per machine:team", () => {
    const events: Team1Event[] = [
      { id: 1, at: "2026-12-28T17:00:00Z", type: "seat.state", team: "beta-core", seat: "worker-2" },
      { id: 2, at: "2026-12-28T17:01:00Z", type: "seat.state", team: "beta-core", seat: "worker-1" },
      { id: 3, at: "2026-12-28T17:02:00Z", type: "seat.state", team: "alpha-core", seat: "lead" },
    ];
    const model = buildEventsDrawerModel({
      seats: sampleSeats,
      events,
      selectedTeamKey: null,
      expanded: new Map(),
    });
    expect(model.activeValue).toBe(EVENTS_ALL_VALUE);
    expect(model.allowExpandAll).toBe(true);
    expect(model.entries[0]).toEqual({ value: EVENTS_ALL_VALUE, label: "All events" });
    const groups = model.entries.slice(1).filter(isDrawerGroup);
    expect(groups.find(g => g.value === "beta")!.items).toEqual([
      { value: "local:beta-core", label: "beta-core", badge: "2" },
    ]);
    expect(groups.find(g => g.value === "alpha")!.items).toEqual([
      { value: "local:alpha-core", label: "alpha", badge: "1" },
      { value: "remote:alpha-web", label: "alpha-web", badge: undefined },
    ]);
  });

  test("lists two same-named teams on local and remote with the same label and distinct machine:team values", () => {
    const dualSeats = [
      ...parseStatus(JSON.stringify([
        { seat: "lead", team: "shared", machine: "local", project: "delta", state: "working", waiting: 1 },
      ]), "local"),
      ...parseStatus(JSON.stringify([
        { seat: "lead", team: "shared", machine: "remote", project: "delta", state: "idle", waiting: 2 },
      ]), "remote"),
    ];
    const dualInboxes: TeamInbox[] = [
      makeTeamInbox("local", "shared", {}, [{ seat: "lead", counts: { needsAction: 1 } }]),
      makeTeamInbox("remote", "shared", {}, [{ seat: "lead", counts: { unreadNotice: 3 } }]),
    ];

    const teamsModel = buildTeamsDrawerModel({
      seats: dualSeats,
      selectedTeamKey: "local:shared",
      expanded: new Map(),
    });
    const teamsGroup = teamsModel.entries.slice(1).filter(isDrawerGroup)[0]!;
    expect(teamsGroup.items).toEqual([
      { value: "local:shared", label: "shared", badge: "1" },
      { value: "remote:shared", label: "shared", badge: "2" },
    ]);

    const inboxModel = buildInboxDrawerModel({
      seats: dualSeats,
      inboxTeams: dualInboxes,
      selection: { kind: "owner" },
      expanded: new Map(),
    });
    const inboxGroup = inboxModel.entries.slice(1).filter(isDrawerGroup)[0]!;
    expect(inboxGroup.items).toEqual([
      { value: "local:shared", label: "shared", badge: "1" },
      { value: "remote:shared", label: "shared", badge: "3" },
    ]);
  });

  test("Usage drawer lists All labs, sorted labs with account counts, and Other when unlabeled", () => {
    const accounts: UsageAccount[] = [
      { account: "a1", labs: ["openai", "anthropic"], windows: [], wall: null, tokens: [], maxPace: null, overPace: false },
      { account: "a2", labs: ["google"], windows: [], wall: null, tokens: [], maxPace: null, overPace: false },
      { account: "a3", labs: ["openai"], windows: [], wall: null, tokens: [], maxPace: null, overPace: false },
      { account: "a4", labs: [], windows: [], wall: null, tokens: [], maxPace: null, overPace: false },
    ];
    const model = buildUsageDrawerModel({ accounts, selectedLab: "openai" });
    expect(model.activeValue).toBe(usageLabValue("openai"));
    expect(parseUsageLabValue(model.activeValue)).toBe("openai");
    expect(model.allowExpandAll).toBe(false);
    expect(model.entries).toEqual([
      { value: USAGE_ALL_VALUE, label: "All labs", badge: "4" },
      { value: usageLabValue("anthropic"), label: "anthropic", badge: "1" },
      { value: usageLabValue("google"), label: "google", badge: "1" },
      { value: usageLabValue("openai"), label: "openai", badge: "2" },
      { value: USAGE_NO_LAB_VALUE, label: "Other", badge: "1" },
    ]);
  });
});

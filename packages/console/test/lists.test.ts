import { describe, expect, test } from "bun:test";
import {
  attentionFilterOptions,
  buildAttentionListItems,
  buildEventListItems,
  buildInboxListItems,
  buildSeatListItems,
  buildUsageListItems,
  describeGroups,
  diffSnapshotLines,
  eventDayKey,
  eventFilterOptions,
  filterAttentionItems,
  filterEventRows,
  filterInboxRows,
  filterSeats,
  filterUsageAccounts,
  formatEventDayLabel,
  inboxFilterOptions,
  LOG_FOLLOW_THRESHOLD_PX,
  seatFilterOptions,
  shouldFollowLogEnd,
  splitLogTextToLines,
  trimLogLines,
  UNASSIGNED_LAB_KEY,
  UNASSIGNED_LAB_LABEL,
  usageFilterOptions,
} from "../src/client/lists";
import { USAGE_NO_LAB_VALUE } from "../src/client/drawers";
import { UNASSIGNED_PROJECT_KEY } from "../src/client/projects";
import type { AttentionItem } from "../src/server/attention";
import type { InboxGroups, InboxMessage, TeamInbox } from "../src/server/inbox";
import { parseStatus, type Team1Event } from "../src/server/team1";
import type { UsageAccount } from "../src/server/usage";

const sampleSeats = parseStatus(
  JSON.stringify([
    {
      seat: "lead",
      team: "beta-core",
      machine: "local",
      project: "beta",
      state: "working",
      role: "orchestrator",
      model: "claude-opus-5-5",
      waiting: 2,
    },
    {
      seat: "worker-2",
      team: "beta-core",
      machine: "local",
      project: "beta",
      state: "idle",
      role: "builder",
      model: "gemini-4-neon-high",
      waiting: 0,
    },
    {
      seat: "builder",
      team: "gamma-ext",
      machine: "remote",
      project: "gamma",
      projectOrchestrator: "gamma-ext",
      state: "failed",
      role: "builder",
      model: "gpt-6.3-astra",
      waiting: 1,
    },
    {
      seat: "reviewer",
      team: "gamma-docs",
      machine: "local",
      project: "gamma",
      projectOrchestrator: "gamma-ext",
      state: "working",
      role: "reviewer",
      model: "gemini-4-neon-medium",
      waiting: 0,
    },
    {
      seat: "lead",
      team: "alpha-core",
      machine: "local",
      project: "alpha",
      projectOrchestrator: "alpha-core",
      state: "working",
      role: "orchestrator",
      model: "gemini-4-neon-high",
      waiting: 0,
    },
    {
      seat: "lead",
      team: "alpha-web",
      machine: "remote",
      project: "alpha",
      projectOrchestrator: "alpha-core",
      state: "idle",
      role: "orchestrator",
      model: "grok-4.7",
      waiting: 3,
    },
    {
      seat: "scout",
      team: "sandbox",
      machine: "local",
      project: null,
      state: "blocked",
      role: "tester",
      model: "claude-opus-5-5",
      waiting: 0,
    },
  ]),
);

function makeInboxMsg(
  id: number | null,
  state: InboxMessage["state"],
  text: string,
  team = "beta-core",
  to = "team@beta-core",
): InboxMessage {
  return {
    id,
    team,
    seat: null,
    from: "lead@" + team,
    to,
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

function makeInboxGroups(partial: Partial<InboxGroups>): InboxGroups {
  return {
    needsAction: partial.needsAction ?? [],
    unreadNotice: partial.unreadNotice ?? [],
    answered: partial.answered ?? [],
    handled: partial.handled ?? [],
  };
}

test("same-sized groups refresh badges and titles without a change in ID", () => {
  const rows = [{ id: 1, groupKey: "a", groupLabel: "A", groupMeta: "50 waiting" }];
  const first = describeGroups(rows);
  const updated = describeGroups([{ ...rows[0]!, groupMeta: "60 waiting" }]);
  expect(updated.signature).not.toBe(first.signature);
  expect(updated.headers.get("a")?.meta).toBe("60 waiting");
  expect(describeGroups([{ ...rows[0]!, groupLabel: "B" }]).signature).not.toBe(first.signature);
  expect(describeGroups(rows, "event").headers.get("a")?.meta).toBe("1 event");
  expect(describeGroups([...rows, { ...rows[0]!, id: 2 }], "event").headers.get("a")?.meta).toBe("2 events");
});

describe("seat list grouping and filters", () => {
  test("groups seats by project alphabetically with Unassigned last and orchestrator team first without machine in headers", () => {
    const rows = buildSeatListItems(sampleSeats);
    const groupOrder: Array<[string, string]> = [];
    for (const row of rows) {
      if (groupOrder.at(-1)?.[0] !== row.groupKey) {
        groupOrder.push([row.groupKey, row.groupLabel]);
      }
    }

    expect(groupOrder).toEqual([
      ["alpha::local:alpha-core", "alpha"],
      ["alpha::remote:alpha-web", "alpha · alpha-web"],
      ["beta::local:beta-core", "beta · beta-core"],
      ["gamma::remote:gamma-ext", "gamma"],
      ["gamma::local:gamma-docs", "gamma · gamma-docs"],
      [UNASSIGNED_PROJECT_KEY + "::local:sandbox", "Unassigned · sandbox"],
    ]);

    for (const [, label] of groupOrder) {
      expect(label).not.toContain("local");
      expect(label).not.toContain("remote");
      expect(label).not.toContain(" - ");
    }
  });

  test("filters seats by machine, team, lab, state and role alone and combined", () => {
    expect(filterSeats(sampleSeats, { machine: "remote" }).map(s => s.team)).toEqual([
      "gamma-ext",
      "alpha-web",
    ]);
    expect(filterSeats(sampleSeats, { teamKey: "local:beta-core" }).map(s => s.seat)).toEqual([
      "lead",
      "worker-2",
    ]);
    expect(filterSeats(sampleSeats, { lab: "google" }).map(s => s.seat + "@" + s.team)).toEqual([
      "worker-2@beta-core",
      "reviewer@gamma-docs",
      "lead@alpha-core",
    ]);
    expect(filterSeats(sampleSeats, { state: "failed" }).map(s => s.team)).toEqual([
      "gamma-ext",
    ]);
    expect(filterSeats(sampleSeats, { role: "builder" }).map(s => s.seat + "@" + s.team)).toEqual([
      "worker-2@beta-core",
      "builder@gamma-ext",
    ]);
    expect(
      filterSeats(sampleSeats, {
        machine: "local",
        lab: "google",
        state: "working",
        role: "reviewer",
      }).map(s => s.seat + "@" + s.team),
    ).toEqual(["reviewer@gamma-docs"]);

    const opts = seatFilterOptions(sampleSeats);
    expect(opts.machines).toEqual(["local", "remote"]);
    expect(opts.labs).toEqual(["anthropic", "google", "openai", "xai"]);
    expect(opts.states).toEqual(["blocked", "failed", "idle", "working"]);
    expect(opts.roles).toEqual(["builder", "orchestrator", "reviewer", "tester"]);
  });
});

describe("attention list grouping and filters", () => {
  const attentionItems: AttentionItem[] = [
    {
      id: "failed:remote:builder@gamma-ext",
      kind: "failed",
      priority: 1,
      machine: "remote",
      team: "gamma-ext",
      seat: "builder",
      episode: null,
      lab: "openai",
      state: "failed",
      reason: "crash",
      waiting: 1,
      what: "Turn failed",
      since: "2026-12-28T16:00:00.000Z",
    },
    {
      id: "alarm:local:lead@beta-core",
      kind: "alarm",
      priority: 2,
      machine: "local",
      team: "beta-core",
      seat: "lead",
      episode: "ep-1",
      lab: "anthropic",
      state: "working",
      reason: null,
      waiting: 2,
      what: "Alarm open",
      since: "2026-12-28T16:10:00.000Z",
    },
    {
      id: "idle:remote:lead@alpha-web",
      kind: "idle_waiting",
      priority: 3,
      machine: "remote",
      team: "alpha-web",
      seat: "lead",
      episode: null,
      lab: "xai",
      state: "idle",
      reason: null,
      waiting: 3,
      what: "Idle with 3 waiting",
      since: "2026-12-28T16:20:00.000Z",
    },
    {
      id: "owner:local:beta-core",
      kind: "owner_inbox",
      priority: 5,
      machine: "local",
      team: "beta-core",
      seat: null,
      episode: null,
      lab: null,
      state: null,
      reason: null,
      waiting: 1,
      what: "Owner message",
      since: "2026-12-28T16:30:00.000Z",
    },
  ];

  test("groups attention items by priority section and supports all filters alone and combined", () => {
    const rows = buildAttentionListItems(attentionItems, sampleSeats);
    expect(rows.map(r => [r.groupKey, r.id])).toEqual([
      ["urgent", "failed:remote:builder@gamma-ext"],
      ["urgent", "alarm:local:lead@beta-core"],
      ["idle_waiting", "idle:remote:lead@alpha-web"],
      ["owner_inbox", "owner:local:beta-core"],
    ]);

    expect(filterAttentionItems(attentionItems, sampleSeats, { kind: "urgent" })).toHaveLength(2);
    expect(filterAttentionItems(attentionItems, sampleSeats, { machine: "remote", role: "builder" }).map(i => i.id))
      .toEqual(["failed:remote:builder@gamma-ext"]);
    expect(filterAttentionItems(attentionItems, sampleSeats, { teamKey: "local:beta-core", lab: "anthropic", state: "working" }).map(i => i.id))
      .toEqual(["alarm:local:lead@beta-core"]);

    const opts = attentionFilterOptions(attentionItems, sampleSeats);
    expect(opts.machines).toEqual(["local", "remote"]);
    expect(opts.roles).toEqual(["builder", "orchestrator"]);
  });
});

describe("inbox list grouping and filters", () => {
  const inboxTeams: TeamInbox[] = [
    {
      key: "local:beta-core",
      machine: "local",
      team: "beta-core",
      ownerAddress: "team@beta-core",
      owner: makeInboxGroups({
        needsAction: [makeInboxMsg(1, "needs_action", "beta owner action", "beta-core", "team@beta-core")],
        answered: [makeInboxMsg(2, "answered", "beta owner answered", "beta-core", "team@beta-core")],
      }),
      seats: [
        {
          seat: "worker-2",
          address: "worker-2@beta-core",
          groups: makeInboxGroups({
            unreadNotice: [makeInboxMsg(3, "unread_notice", "worker notice", "beta-core", "worker-2@beta-core")],
          }),
        },
        {
          seat: "lead",
          address: "lead@beta-core",
          groups: makeInboxGroups({
            needsAction: [makeInboxMsg(4, "needs_action", "lead task", "beta-core", "lead@beta-core")],
          }),
        },
      ],
    },
    {
      key: "remote:gamma-ext",
      machine: "remote",
      team: "gamma-ext",
      ownerAddress: "team@gamma-ext",
      owner: makeInboxGroups({
        unreadNotice: [makeInboxMsg(5, "unread_notice", "gamma owner notice", "gamma-ext", "team@gamma-ext")],
      }),
      seats: [
        {
          seat: "builder",
          address: "builder@gamma-ext",
          groups: makeInboxGroups({
            handled: [makeInboxMsg(6, "handled", "builder done", "gamma-ext", "builder@gamma-ext")],
          }),
        },
      ],
    },
  ];

  test("puts Owner first, then project and team in drawer order without machine names in group headers", () => {
    const allRows = buildInboxListItems({
      seats: sampleSeats,
      inboxTeams,
      selection: { kind: "all" },
    });

    expect(describeGroups(allRows).headers.get("team::beta::local:beta-core")?.meta).toBe("2 waiting");
    const groups: Array<[string, string, string]> = [];
    for (const row of allRows) {
      if (groups.at(-1)?.[0] !== row.groupKey) {
        groups.push([row.groupKey, row.scopeKind, row.groupLabel]);
      }
    }

    expect(groups).toEqual([
      ["owner::local:beta-core", "owner", "Owner · beta · beta-core"],
      ["owner::remote:gamma-ext", "owner", "Owner · gamma"],
      ["team::beta::local:beta-core", "seat", "beta · beta-core"],
      ["team::gamma::remote:gamma-ext", "seat", "gamma"],
    ]);

    for (const [, , label] of groups) {
      expect(label).not.toContain("local");
      expect(label).not.toContain("remote");
      expect(label).not.toContain(" - ");
    }
  });

  test("filters inbox rows by state, machine, team, lab and role", () => {
    const allRows = buildInboxListItems({
      seats: sampleSeats,
      inboxTeams,
      selection: { kind: "all" },
    });

    expect(filterInboxRows(allRows, { state: "waiting" }).map(r => r.message.id)).toEqual([1, 5, 4, 3]);
    expect(filterInboxRows(allRows, { state: "answered" }).map(r => r.message.id)).toEqual([2]);
    expect(filterInboxRows(allRows, { machine: "remote" }).map(r => r.message.id)).toEqual([5, 6]);
    expect(filterInboxRows(allRows, { teamKey: "local:beta-core", lab: "google", role: "builder" }).map(r => r.message.id))
      .toEqual([3]);

    const teamRows = buildInboxListItems({
      seats: sampleSeats,
      inboxTeams,
      selection: { kind: "team", teamKey: "local:beta-core" },
    });
    expect(teamRows.map(r => [r.groupLabel, r.message.id])).toEqual([
      ["lead@beta-core", 4],
      ["worker-2@beta-core", 3],
    ]);

    const opts = inboxFilterOptions(teamRows);
    expect(opts.labs).toEqual(["anthropic", "google"]);
    expect(opts.roles).toEqual(["builder", "orchestrator"]);
    expect(opts.states).toEqual(["needs_action", "unread_notice"]);
  });
});

describe("events grouped by day and filtered", () => {
  const sampleEvents: Team1Event[] = [
    { id: 1, at: "2026-12-26T10:00:00.000Z", type: "seat.state", team: "beta-core", seat: "worker-2" },
    { id: 2, at: "2026-12-27T14:00:00.000Z", type: "alarm.opened", team: "gamma-ext", seat: "builder", machine: "remote" },
    { id: 3, at: "2026-12-28T09:00:00.000Z", type: "seat.state", team: "beta-core", seat: "lead" },
    { id: 4, at: "2026-12-28T16:30:00.000Z", type: "turn.done", team: "beta-core", seat: "worker-2" },
  ];

  test("groups newest-first events by day with Today / Yesterday labels", () => {
    const now = new Date("2026-12-28T18:00:00.000Z");
    const rows = buildEventListItems(sampleEvents, sampleSeats, {}, { now, useUtc: true });

    expect(rows.map(r => [r.event.id, r.dayKey])).toEqual([
      [4, "2026-12-28"],
      [3, "2026-12-28"],
      [2, "2026-12-27"],
      [1, "2026-12-26"],
    ]);
    expect(rows[0]!.groupLabel.startsWith("Today · ")).toBe(true);
    expect(rows[2]!.groupLabel.startsWith("Yesterday · ")).toBe(true);
    expect(rows[3]!.groupLabel.startsWith("Today · ")).toBe(false);
    expect(rows[3]!.groupLabel.startsWith("Yesterday · ")).toBe(false);
    expect(eventDayKey("not-a-date")).toBe("unknown");
    expect(formatEventDayLabel("unknown")).toBe("Unknown date");
  });

  test("filters events by machine, team, lab, state and role alone and combined", () => {
    const allRows = buildEventListItems(sampleEvents, sampleSeats, {}, { useUtc: true });

    expect(filterEventRows(allRows, { machine: "remote" }).map(r => r.event.id)).toEqual([2]);
    expect(filterEventRows(allRows, { teamKey: "local:beta-core" }).map(r => r.event.id)).toEqual([4, 3, 1]);
    expect(filterEventRows(allRows, { lab: "google" }).map(r => r.event.id)).toEqual([4, 1]);
    expect(filterEventRows(allRows, { state: "failed" }).map(r => r.event.id)).toEqual([2]);
    expect(filterEventRows(allRows, { role: "orchestrator" }).map(r => r.event.id)).toEqual([3]);
    expect(
      filterEventRows(allRows, {
        machine: "local",
        teamKey: "local:beta-core",
        lab: "google",
        state: "idle",
        role: "builder",
      }).map(r => r.event.id),
    ).toEqual([4, 1]);

    const opts = eventFilterOptions(allRows, sampleSeats);
    expect(opts.machines).toEqual(["local", "remote"]);
    expect(opts.labs).toEqual(["anthropic", "google", "openai"]);
    expect(opts.states).toEqual(["failed", "idle", "working"]);
    expect(opts.roles).toEqual(["builder", "orchestrator"]);
  });
});

describe("usage list grouped by lab and filtered", () => {
  const accounts: UsageAccount[] = [
    { account: "acct-wall", labs: ["openai"], windows: [], wall: { until: null, reason: "limit" }, tokens: [], maxPace: null, overPace: false },
    { account: "acct-over", labs: ["anthropic"], windows: [], wall: null, tokens: [], maxPace: 1.4, overPace: true },
    { account: "acct-ok", labs: ["anthropic"], windows: [], wall: null, tokens: [], maxPace: 0.5, overPace: false },
    { account: "acct-none", labs: [], windows: [], wall: null, tokens: [], maxPace: null, overPace: false },
  ];

  test("groups usage accounts by lab alphabetically with Other last and filters by lab and state", () => {
    const rows = buildUsageListItems(accounts);
    expect(rows.map(r => [r.groupKey, r.groupLabel, r.account.account])).toEqual([
      ["anthropic", "anthropic", "acct-over"],
      ["anthropic", "anthropic", "acct-ok"],
      ["openai", "openai", "acct-wall"],
      [UNASSIGNED_LAB_KEY, UNASSIGNED_LAB_LABEL, "acct-none"],
    ]);

    expect(filterUsageAccounts(accounts, { lab: "anthropic" }).map(a => a.account)).toEqual([
      "acct-over",
      "acct-ok",
    ]);
    expect(filterUsageAccounts(accounts, { lab: USAGE_NO_LAB_VALUE }).map(a => a.account)).toEqual([
      "acct-none",
    ]);
    expect(filterUsageAccounts(accounts, { state: "limited" }).map(a => a.account)).toEqual([
      "acct-wall",
    ]);
    expect(filterUsageAccounts(accounts, { lab: "anthropic", state: "over_pace" }).map(a => a.account)).toEqual([
      "acct-over",
    ]);

    const opts = usageFilterOptions(accounts);
    expect(opts.labs.map(l => l.label)).toEqual(["anthropic", "openai", "Other"]);
    expect(opts.states).toEqual(["limited", "over_pace", "normal", "unknown"]);
  });
});

describe("log follow-end rule, trimming and snapshot diffing", () => {
  test("follows when empty or within threshold of the end, and holds position when scrolled up", () => {
    expect(shouldFollowLogEnd({ isEmpty: true, scrollPosition: 0, maxScroll: 500 })).toBe(true);
    expect(shouldFollowLogEnd({ isEmpty: false, scrollPosition: 0, maxScroll: 0 })).toBe(true);
    expect(shouldFollowLogEnd({ isEmpty: false, scrollPosition: 500, maxScroll: 500 })).toBe(true);
    expect(shouldFollowLogEnd({
      isEmpty: false,
      scrollPosition: 500 - LOG_FOLLOW_THRESHOLD_PX,
      maxScroll: 500,
    })).toBe(true);
    expect(shouldFollowLogEnd({
      isEmpty: false,
      scrollPosition: 500 - LOG_FOLLOW_THRESHOLD_PX - 1,
      maxScroll: 500,
    })).toBe(false);
    expect(shouldFollowLogEnd({ isEmpty: false, scrollPosition: 40, maxScroll: 1200 })).toBe(false);
  });

  test("trims oldest log lines to stay within the character bound", () => {
    const { lines } = splitLogTextToLines("aaaa\nbbbb\ncccc\ndddd\n", 1);
    expect(lines).toEqual([
      { id: 1, text: "aaaa" },
      { id: 2, text: "bbbb" },
      { id: 3, text: "cccc" },
      { id: 4, text: "dddd" },
    ]);

    const trimmed = trimLogLines(lines, 10);
    expect(trimmed.kept).toEqual([
      { id: 3, text: "cccc" },
      { id: 4, text: "dddd" },
    ]);
    expect(trimmed.removedIds).toEqual([1, 2]);
    expect(trimmed.totalChars).toBe(10);
    expect(trimLogLines([{ id: 1, text: "abcdefgh" }], 5).kept).toEqual([{ id: 1, text: "efgh" }]);
  });

  test("detects unchanged, appended, and replaced remote snapshots cleanly", () => {
    const initial = splitLogTextToLines("line 1\nline 2\n", 1);
    expect(diffSnapshotLines(initial.lines, "line 1\nline 2\n", initial.nextId)).toEqual({
      kind: "unchanged",
      nextId: 3,
    });

    expect(diffSnapshotLines(initial.lines, "line 1\nline 2\nline 3\nline 4\n", initial.nextId)).toEqual({
      kind: "append",
      added: [
        { id: 3, text: "line 3" },
        { id: 4, text: "line 4" },
      ],
      nextId: 5,
    });

    expect(diffSnapshotLines(initial.lines, "line 2\nline 3\n", initial.nextId)).toEqual({
      kind: "replace",
      lines: [
        { id: 3, text: "line 2" },
        { id: 4, text: "line 3" },
      ],
      nextId: 5,
    });
  });
});

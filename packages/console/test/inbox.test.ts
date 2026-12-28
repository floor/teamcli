import { describe, expect, test } from "bun:test";
import { parseStatus } from "../src/server/team1";
import { buildAttentionSnapshot } from "../src/server/attention";
import {
  classifyInboxMessage,
  fetchCombinedInbox,
  INBOX_WINDOW_LABEL,
  inboxArgv,
  inboxTitle,
  InboxRefresher,
  isWaitingMessage,
  MAX_INBOX_CONCURRENCY,
  ownerInboxAddress,
  ownerInboxFromSnapshot,
  parseInbox,
  runBoundedPool,
  seatInboxAddress,
  splitInbox,
} from "../src/server/inbox";

const fixture = (name: string) => Bun.file(new URL("./fixtures/team1/" + name, import.meta.url)).text();
const statusText = await fixture("status.json");
const remoteStatusText = await fixture("remote-status.json");
const inboxFixture = JSON.parse(await fixture("inbox.json")) as {
  owner: Array<Record<string, unknown>>;
  shorthand: Array<Record<string, unknown>>;
  seat: Array<Record<string, unknown>>;
  error: { code: number; stdout: string; stderr: string };
};

const allSeats = [
  ...parseStatus(statusText, "local"),
  ...parseStatus(remoteStatusText, "remote"),
];

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("inbox argv hard rule", () => {
  test.each([
    ["local owner", ownerInboxAddress("beta-core"), "team@beta-core"],
    ["local seat", seatInboxAddress("beta-core", "worker-1"), "worker-1@beta-core"],
    ["remote owner", ownerInboxAddress("delta-ui"), "team@delta-ui"],
    ["remote seat", seatInboxAddress("delta-ui", "worker-a"), "worker-a@delta-ui"],
    ["remote owner hyphen", ownerInboxAddress("alpha-web"), "team@alpha-web"],
    ["remote seat hyphen", seatInboxAddress("gamma-ext", "contract-reviewer"), "contract-reviewer@gamma-ext"],
  ])("%s builds %s with --peek --all --json", (_label, addr, expectedAddr) => {
    expect(addr).toBe(expectedAddr);
    const argv = inboxArgv(addr);
    expect(argv).toEqual(["inbox", expectedAddr, "--peek", "--all", "--json"]);
    expect(argv).toContain("--peek");
    expect(argv).toContain("--all");
    expect(argv).toContain("--json");
    expect(argv).not.toContain("--now");
    expect(argv).not.toContain("--fresh");
  });

  test.each(["@demo", "@beta-core", "@delta-ui", "", " ", "-x", "@", "team@", "bad team", "a@b@c", "seat@-team", "x\0y"])
    ("rejects shorthand @<team> and invalid inbox address %p", bad => {
      expect(() => inboxArgv(bad)).toThrow();
    });
});

describe("synthetic inbox.json parsing and four-way state split", () => {
  test("parses shorthand identically to owner and classifies fixture owner and seat rows", () => {
    const ownerParsed = parseInbox(JSON.stringify(inboxFixture.owner), "team@demo");
    const shorthandParsed = parseInbox(JSON.stringify(inboxFixture.shorthand), "team@demo");
    expect(shorthandParsed).toEqual(ownerParsed);

    expect(ownerParsed).toHaveLength(2);
    expect(ownerParsed[0]).toMatchObject({
      id: "00000000-0000-4000-8000-000000000002",
      team: "demo",
      seat: "team",
      from: "team@demo",
      to: "team@demo",
      kind: "notice",
      task: false,
      done: true,
      answered: false,
      state: "handled",
    });
    expect(isWaitingMessage(ownerParsed[0]!)).toBe(false);

    expect(ownerParsed[1]).toMatchObject({
      id: "00000000-0000-4000-8000-000000000005",
      team: "demo",
      seat: "team",
      kind: "notice",
      task: false,
      done: false,
      answered: false,
      state: "unread_notice",
    });
    expect(isWaitingMessage(ownerParsed[1]!)).toBe(true);

    const seatParsed = parseInbox(JSON.stringify(inboxFixture.seat), "lead@demo");
    expect(seatParsed).toHaveLength(2);
    expect(seatParsed[0]).toMatchObject({
      id: "00000000-0000-4000-8000-000000000001",
      seat: "lead",
      from: "member@demo",
      to: "lead@demo",
      kind: "message",
      task: false,
      done: true,
      answered: false,
      state: "handled",
    });
    expect(seatParsed[1]).toMatchObject({
      id: "00000000-0000-4000-8000-000000000004",
      seat: "lead",
      from: "team@demo",
      to: "lead@demo",
      kind: "message",
      task: true,
      done: true,
      answered: true,
      state: "answered",
    });
  });

  test("keeps needs action, unread notice, answered, and read or handled distinct and newest first", () => {
    const rows = [
      { ...inboxFixture.seat[1], id: "task-wait", at: 1700000004000, task: 1, done: 0, answered: 0, text: "Open task" },
      { ...inboxFixture.owner[1], id: "notice-wait", at: 1700000005000, task: 0, done: 0, answered: 0, text: "Unread notice" },
      { ...inboxFixture.seat[0], id: "msg-wait", at: 1700000003000, kind: "message", task: 0, done: 0, answered: 0, text: "Unread plain msg" },
      { ...inboxFixture.seat[1], id: "task-answered", at: 1700000002000, task: 1, done: 1, answered: 1, text: "Answered task" },
      { ...inboxFixture.seat[1], id: "task-handled", at: 1700000001500, task: 1, done: 1, answered: 0, text: "Handled task" },
      { ...inboxFixture.owner[0], id: "notice-handled", at: 1700000001000, task: 0, done: 1, answered: 0, text: "Read notice" },
    ];

    const parsed = parseInbox(JSON.stringify(rows));
    expect(classifyInboxMessage(parsed[0]!)).toBe("needs_action");
    expect(classifyInboxMessage(parsed[1]!)).toBe("unread_notice");
    expect(classifyInboxMessage(parsed[2]!)).toBe("unread_notice");
    expect(classifyInboxMessage(parsed[3]!)).toBe("answered");
    expect(classifyInboxMessage(parsed[4]!)).toBe("handled");
    expect(classifyInboxMessage(parsed[5]!)).toBe("handled");

    const groups = splitInbox(parsed);
    expect(groups.needsAction.map(m => m.id)).toEqual(["task-wait"]);
    expect(groups.unreadNotice.map(m => m.id)).toEqual(["notice-wait", "msg-wait"]);
    expect(groups.answered.map(m => m.id)).toEqual(["task-answered"]);
    expect(groups.handled.map(m => m.id)).toEqual(["task-handled", "notice-handled"]);
  });

  test("dedupes messages by id or by from+to+at when id is absent", () => {
    const parsed = parseInbox(
      JSON.stringify([
        { ...inboxFixture.owner[1], text: "first copy" },
        { ...inboxFixture.owner[1], text: "duplicate by id" },
        { team: "demo", seat: "team", sender: "lead@demo", at: 1700000006000, kind: "notice", task: 0, done: 0, answered: 0, text: "no-id first" },
        { team: "demo", seat: "team", sender: "lead@demo", at: 1700000006000, kind: "notice", task: 0, done: 0, answered: 0, text: "no-id dup" },
      ]),
      "team@demo",
    );
    const groups = splitInbox(parsed);
    expect(groups.unreadNotice).toHaveLength(2);
    expect(groups.unreadNotice.map(m => m.text)).toEqual(["no-id first", "first copy"]);
  });
});

describe("bounded pool, warnings, refresher, and attention owner count", () => {
  test("calls team@<team> and every <seat>@<team> (never @<team>) with max 4 concurrent across both machines", async () => {
    let active = 0;
    let maxActive = 0;
    const seenArgvs: string[][] = [];

    const snapshot = await fetchCombinedInbox(
      async argv => {
        seenArgvs.push(argv);
        active += 1;
        if (active > maxActive) maxActive = active;
        await new Promise(resolve => setTimeout(resolve, 5));
        active -= 1;
        return "[]";
      },
      allSeats,
      { concurrency: MAX_INBOX_CONCURRENCY, now: () => new Date("2026-12-28T16:40:00.000Z") },
    );

    expect(seenArgvs).toHaveLength(6 + allSeats.length);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(maxActive).toBe(4);
    for (const argv of seenArgvs) {
      expect(argv[0]).toBe("inbox");
      expect(argv[1]!.startsWith("@")).toBe(false);
      expect(argv[1]).toContain("@");
      expect(argv).toContain("--peek");
      expect(argv).toContain("--all");
      expect(argv).toContain("--json");
    }
    expect(snapshot.windowLabel).toBe(INBOX_WINDOW_LABEL);
    expect(snapshot.warnings).toEqual([]);
    expect(snapshot.teams).toHaveLength(6);
  });

  test("runBoundedPool respects concurrency cap and preserves result order", async () => {
    let active = 0;
    let maxActive = 0;
    const settled = await runBoundedPool([1, 2, 3, 4, 5, 6, 7, 8], 4, async value => {
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return value * 10;
    });
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(settled.map(r => (r.status === "fulfilled" ? r.value : null))).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
  });

  test("turns fixture error object (code + stderr), timeout, and bad JSON into warnings without retrying without --peek", async () => {
    const calls: string[][] = [];
    const snapshot = await fetchCombinedInbox(
      async argv => {
        calls.push(argv);
        const addr = argv[1];
        if (addr === "team@alpha-web") throw inboxFixture.error;
        if (addr === "worker-a@delta-ui") throw new Error("team1 timed out after 15s");
        if (addr === "worker-1@beta-core") return "{not-valid-json";
        if (addr === "team@beta-core") return JSON.stringify(inboxFixture.owner);
        if (addr === "lead@beta-core") return JSON.stringify(inboxFixture.seat);
        return "[]";
      },
      allSeats,
    );

    expect(calls).toHaveLength(6 + allSeats.length);
    for (const argv of calls) {
      expect(argv).toContain("--peek");
      expect(argv[1]!.startsWith("@")).toBe(false);
    }

    const beta = snapshot.teams.find(t => t.machine === "local" && t.team === "beta-core")!;
    expect(beta.owner.unreadNotice).toHaveLength(1);
    expect(beta.owner.handled).toHaveLength(1);
    const lead = beta.seats.find(s => s.seat === "lead")!;
    expect(lead.groups.answered).toHaveLength(1);
    expect(lead.groups.handled).toHaveLength(1);

    expect(snapshot.warnings).toHaveLength(3);
    const errWarning = snapshot.warnings.find(w => w.address === "team@alpha-web")!;
    expect(errWarning).toMatchObject({
      machine: "remote",
      team: "alpha-web",
      address: "team@alpha-web",
      code: inboxFixture.error.code,
      stderr: inboxFixture.error.stderr.trim(),
    });
    expect(errWarning.message).toContain("exit 1");
    expect(errWarning.message).toContain("console-fixture-missing");

    expect(snapshot.warnings).toContainEqual({
      machine: "remote",
      team: "delta-ui",
      address: "worker-a@delta-ui",
      code: null,
      stderr: null,
      message: "team1 timed out after 15s",
    });

    const badJsonWarning = snapshot.warnings.find(w => w.address === "worker-1@beta-core")!;
    expect(badJsonWarning).toMatchObject({ machine: "local", team: "beta-core", address: "worker-1@beta-core" });
    expect(badJsonWarning.message.length).toBeGreaterThan(0);
  });

  test("skips overlapping refreshes and attention owner count includes unread notices with 60s cache", async () => {
    const localBeta = allSeats.filter(s => s.machine === "local" && s.team === "beta-core");
    let nowMs = Date.parse("2026-12-28T16:40:00.000Z");
    let ownerCalls = 0;
    let gate = deferred<string>();

    const refresher = new InboxRefresher(
      async argv => {
        if (argv[1] === "team@beta-core") {
          ownerCalls += 1;
          return gate.promise;
        }
        return "[]";
      },
      4,
      () => new Date(nowMs),
    );

    const first = refresher.refresh(localBeta);
    expect(refresher.isRunning()).toBe(true);
    expect(ownerCalls).toBe(1);

    const skipped = await refresher.refresh(localBeta);
    expect(skipped).toEqual({ skipped: true, snapshot: null });
    expect(ownerCalls).toBe(1);

    gate.resolve(JSON.stringify([
      ...inboxFixture.owner,
      {
        ...inboxFixture.seat[1],
        id: "owner-open-task",
        team: "beta-core",
        seat: "team",
        at: 1700000002500,
        task: 1,
        done: 0,
        answered: 0,
      },
    ]));
    const firstResult = await first;
    expect(firstResult.skipped).toBe(false);
    expect(refresher.isRunning()).toBe(false);

    nowMs += 30_000;
    const cachedOwner = await refresher.getOwnerInbox(localBeta, 60_000);
    expect(ownerCalls).toBe(1);
    expect(cachedOwner.ownerInbox).toEqual([
      {
        machine: "local",
        team: "beta-core",
        count: 2,
        needsAction: 1,
        unreadNotice: 1,
        since: new Date(1700000002500).toISOString(),
      },
    ]);

    const attention = buildAttentionSnapshot(
      { seats: localBeta, warnings: [], updatedAt: new Date(nowMs).toISOString() },
      new Map(),
      { connected: true, error: null },
      new Date(nowMs),
      { ownerInbox: cachedOwner.ownerInbox },
    );
    const ownerRow = attention.items.find(i => i.kind === "owner_inbox")!;
    expect(ownerRow).toMatchObject({
      machine: "local",
      team: "beta-core",
      seat: null,
      waiting: 2,
      since: new Date(1700000002500).toISOString(),
      what: "2 owner messages waiting (1 needs action, 1 unread notice)",
    });

    nowMs += 30_000;
    gate = deferred<string>();
    const refreshedPromise = refresher.getOwnerInbox(localBeta, 60_000);
    expect(ownerCalls).toBe(2);
    gate.resolve("[]");
    const refreshed = await refreshedPromise;
    expect(refreshed.ownerInbox).toEqual([]);

    nowMs += 20_000;
    await refresher.getOwnerInbox(localBeta, 60_000);
    expect(ownerCalls).toBe(2);

    expect(ownerInboxFromSnapshot(refresher.getLatest()!)).toHaveLength(1);
  });
});

test("owner polling and two simultaneous inbox reads share a single four-call limit", async () => {
  const gate = deferred<string>();
  let active = 0, peak = 0, calls = 0;
  const reader = new InboxRefresher(async () => {
    calls++;
    peak = Math.max(peak, ++active);
    try { return await gate.promise; }
    finally { active--; }
  });
  const owner = reader.getOwnerInbox(allSeats);
  expect(active).toBe(4);
  const a = reader.getInbox(allSeats);
  const b = reader.getInbox(allSeats);
  gate.resolve("[]");
  const [, one, two] = await Promise.all([owner, a, b]);
  expect(peak).toBe(4);
  expect(one).toBe(two);
  expect(calls).toBe(allSeats.length + 2 * one.teams.length);
});

test("TeamCLI notices have one sender label in the list and detail, without changing addresses", () => {
  const owner = Object.freeze({ kind: "notice", from: "team@beta-core", to: "team@beta-core" });
  expect(inboxTitle(owner)).toBe("TeamCLI");
  expect(inboxTitle({ ...owner, to: "lead@beta-core" })).toBe("TeamCLI → lead@beta-core");
  expect(inboxTitle({ ...owner, from: "lead@beta-core" })).toBe("lead@beta-core → Owner");
  expect(inboxTitle({ ...owner, kind: "message" })).toBe("team@beta-core → Owner");
});

test("owner questions and replies keep the actual route while showing Owner", () => {
  const seat = "lead@far";
  const from = "team@local";
  expect(inboxTitle({ kind: "owner", from, to: seat })).toBe("Owner → lead@far");
  expect(inboxTitle({ kind: "message", from: seat, to: from })).toBe("lead@far → Owner");
  expect(inboxTitle({ kind: "message", from: "lead@old (0.5)", to: seat })).toBe("lead@old (0.5) → lead@far");
});

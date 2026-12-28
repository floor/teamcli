import { describe, expect, test } from "bun:test";
import { alarmEventsArgv, parseStatus, seatKey, type Seat, type Team1Event } from "../src/server/team1";
import { StatusRefresher } from "../src/server/status";
import {
  alarmKey,
  applyAlarmEvent,
  applyAlarmEvents,
  applyAlarmStateEvent,
  attentionItems,
  buildAttentionSnapshot,
  createAlarmState,
  REMOTE_ALARMS_NOTE,
  type OpenAlarm,
} from "../src/server/attention";

const fixture = (name: string) => Bun.file(new URL("./fixtures/team1/" + name, import.meta.url)).text();
const statusText = await fixture("status.json");
const rawStatus = JSON.parse(statusText) as Array<Record<string, unknown>>;
const remoteStatusText = await fixture("remote-status.json");
const rawRemoteStatus = JSON.parse(remoteStatusText) as Array<Record<string, unknown>>;

const now = new Date("2026-12-28T16:30:00.000Z");

describe("attention categories from synthetic status", () => {
  test("extracts working-with-waiting rows from status and ignores healthy idle seats", () => {
    const seats = [
      ...parseStatus(statusText, "local"),
      ...parseStatus(remoteStatusText, "remote"),
    ];
    const items = attentionItems(seats, new Map(), now);
    expect(items.map(i => [i.machine, i.team, i.seat, i.kind, i.waiting])).toEqual([
      ["local", "beta-core", "worker-1", "waiting", 1],
      ["local", "beta-core", "ops-1", "waiting", 1],
    ]);
    for (const item of items) {
      expect(item.lab).toBe("openai");
      expect(item.since).toBeTruthy();
    }
  });

  test("covers failed seat, idle with waiting 3, and working with waiting 1 from inline variants", () => {
    const variants = [
      {
        ...rawStatus.find(r => r.team === "alpha-core" && r.seat === "builder")!,
        state: "failed",
        reason: "turn crashed with exit 1",
        waiting: 0,
      },
      {
        ...rawStatus.find(r => r.team === "gamma-docs" && r.seat === "operator")!,
        state: "idle",
        waiting: 3,
      },
      {
        ...rawStatus.find(r => r.team === "beta-core" && r.seat === "worker-1")!,
        state: "working",
        waiting: 1,
      },
    ];
    const seats = parseStatus(JSON.stringify(variants), "local");
    const items = attentionItems(seats, new Map(), now);

    expect(items.map(i => i.kind)).toEqual(["failed", "idle_waiting", "waiting"]);
    expect(items[0]).toMatchObject({
      machine: "local",
      team: "alpha-core",
      seat: "builder",
      lab: "xai",
      reason: "turn crashed with exit 1",
      since: new Date((variants[0] as Record<string, unknown>).since as number).toISOString(),
    });
    expect(items[0]!.what).toContain("failed");
    expect(items[0]!.what).toContain("turn crashed with exit 1");

    expect(items[1]).toMatchObject({
      machine: "local",
      team: "gamma-docs",
      seat: "operator",
      lab: "deepseek",
      waiting: 3,
    });
    expect(items[1]!.what).toContain("idle");
    expect(items[1]!.what).toContain("3 messages waiting");

    expect(items[2]).toMatchObject({
      machine: "local",
      team: "beta-core",
      seat: "worker-1",
      lab: "openai",
      waiting: 1,
    });
    expect(items[2]!.what).toContain("working");
    expect(items[2]!.what).toContain("1 message waiting");
  });

  test("sorts failed and alarms first, then idle with work waiting by count, then other waiting by count", () => {
    const localRows = [
      {
        ...rawStatus.find(r => r.team === "beta-core" && r.seat === "worker-1")!,
        state: "working",
        waiting: 1,
      },
      {
        ...rawStatus.find(r => r.team === "beta-core" && r.seat === "ops-1")!,
        state: "working",
        waiting: 4,
      },
      {
        ...rawStatus.find(r => r.team === "alpha-core" && r.seat === "architect")!,
        state: "idle",
        waiting: 1,
      },
      {
        ...rawStatus.find(r => r.team === "alpha-core" && r.seat === "worker-b")!,
        state: "idle",
        waiting: 3,
      },
      {
        ...rawStatus.find(r => r.team === "alpha-core" && r.seat === "lead")!,
        state: "working",
        waiting: 0,
      },
      {
        ...rawStatus.find(r => r.team === "gamma-docs" && r.seat === "writer-1")!,
        state: "failed",
        reason: "oom",
        waiting: 0,
      },
    ];
    const remoteRows = [
      {
        ...rawRemoteStatus.find(r => r.team === "delta-ui" && r.seat === "worker-a")!,
        state: "failed",
        reason: "remote process died",
        waiting: 0,
      },
    ];
    const seats = [
      ...parseStatus(JSON.stringify(localRows), "local"),
      ...parseStatus(JSON.stringify(remoteRows), "remote"),
    ];
    let alarms = new Map<string, OpenAlarm>();
    alarms = applyAlarmEvent(alarms, {
      id: 901,
      at: "2026-12-28T16:15:00.000Z",
      type: "alarm.opened",
      team: "alpha-core",
      seat: "lead",
      data: { episode: 3, state: "silent", reason: "no output for 5m" },
    });

    const items = attentionItems(seats, alarms, now);
    expect(items.map(i => [i.kind, i.machine, i.seat + "@" + i.team, i.waiting])).toEqual([
      ["failed", "local", "writer-1@gamma-docs", 0],
      ["failed", "remote", "worker-a@delta-ui", 0],
      ["alarm", "local", "lead@alpha-core", 0],
      ["idle_waiting", "local", "worker-b@alpha-core", 3],
      ["idle_waiting", "local", "architect@alpha-core", 1],
      ["waiting", "local", "ops-1@beta-core", 4],
      ["waiting", "local", "worker-1@beta-core", 1],
    ]);
  });
});

describe("alarm lifecycle and replay", () => {
  test("alarm.closed closes only its own episode while a second episode on the same seat stays open", () => {
    let alarms = new Map<string, OpenAlarm>();
    alarms = applyAlarmEvent(alarms, {
      id: 700,
      at: "2026-12-28T16:20:00.000Z",
      type: "alarm.opened",
      team: "beta-core",
      seat: "worker-1",
      data: { episode: 1, state: "silent", reason: "silent turn" },
    });
    alarms = applyAlarmEvent(alarms, {
      id: 701,
      at: "2026-12-28T16:21:00.000Z",
      type: "alarm.opened",
      team: "beta-core",
      seat: "worker-1",
      data: { episode: 2, state: "stuck", reason: "approval stall" },
    });
    expect(alarms.size).toBe(2);
    expect(alarms.has(alarmKey("beta-core", "worker-1", 1))).toBe(true);
    expect(alarms.has(alarmKey("beta-core", "worker-1", 2))).toBe(true);

    alarms = applyAlarmEvent(alarms, {
      id: 702,
      at: "2026-12-28T16:22:00.000Z",
      type: "alarm.closed",
      team: "beta-core",
      seat: "worker-1",
      data: { episode: 1 },
    });
    expect(alarms.size).toBe(1);
    expect(alarms.has(alarmKey("beta-core", "worker-1", 1))).toBe(false);
    expect(alarms.get(alarmKey("beta-core", "worker-1", 2))).toMatchObject({
      team: "beta-core",
      seat: "worker-1",
      episode: 2,
      state: "stuck",
      reason: "approval stall",
    });

    alarms = applyAlarmEvent(alarms, {
      id: 703,
      at: "2026-12-28T16:22:30.000Z",
      type: "alarm.closed",
      team: "beta-core",
      seat: "ops-1",
      data: { episode: 2 },
    });
    alarms = applyAlarmEvent(alarms, {
      id: 704,
      at: "2026-12-28T16:22:45.000Z",
      type: "alarm.closed",
      team: "beta-core",
      seat: "worker-1",
      data: {},
    });
    expect(alarms.size).toBe(1);

    alarms = applyAlarmEvent(alarms, {
      id: 705,
      at: "2026-12-28T16:23:00.000Z",
      type: "alarm.closed",
      team: "beta-core",
      seat: "worker-1",
      data: { episode: 2 },
    });
    expect(alarms.size).toBe(0);
  });

  test("an unknown alarm.* type closes nothing", () => {
    let alarms = new Map<string, OpenAlarm>();
    alarms = applyAlarmEvent(alarms, {
      id: 710,
      at: "2026-12-28T16:20:00.000Z",
      type: "alarm.opened",
      team: "beta-core",
      seat: "worker-1",
      data: { episode: 9, state: "silent", reason: "silent turn" },
    });

    for (const unknownType of ["alarm.resolved", "alarm.dismissed", "alarm.snoozed", "alarm.updated"]) {
      alarms = applyAlarmEvent(alarms, {
        id: 711,
        at: "2026-12-28T16:21:00.000Z",
        type: unknownType,
        team: "beta-core",
        seat: "worker-1",
        data: { episode: 9 },
      });
    }
    expect(alarms.size).toBe(1);
    expect(alarms.has(alarmKey("beta-core", "worker-1", 9))).toBe(true);
  });

  test("a working seat with an open alarm still shows (status never clears alarms)", () => {
    const workingSeat: Seat = parseStatus(
      JSON.stringify([{
        ...rawStatus.find(r => r.team === "beta-core" && r.seat === "worker-1")!,
        state: "working",
        waiting: 0,
      }]),
      "local",
    )[0]!;

    let alarms = new Map<string, OpenAlarm>();
    alarms = applyAlarmEvent(alarms, {
      id: 800,
      at: "2026-12-28T16:20:00.000Z",
      type: "alarm.opened",
      team: "beta-core",
      seat: "worker-1",
      data: { episode: 4, state: "silent", reason: "silent turn" },
    });

    const items = attentionItems([workingSeat], alarms, now);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "alarm",
      machine: "local",
      team: "beta-core",
      seat: "worker-1",
      episode: 4,
      lab: "openai",
      reason: "silent turn",
      since: "2026-12-28T16:20:00.000Z",
    });
    expect(items[0]!.what).toContain("silent turn");
  });

  test("replaying the 50 starting alarm events is idempotent and reconnect argv includes --after <lastId>", () => {
    const startingEvents: Team1Event[] = [];
    for (let i = 1; i <= 50; i++) {
      const episode = Math.ceil(i / 2);
      const isOpen = i % 2 === 1;
      if (i === 49) {
        startingEvents.push({
          id: i,
          at: new Date(Date.parse("2026-12-28T16:00:00.000Z") + i * 1000).toISOString(),
          type: "alarm.opened",
          team: "beta-core",
          seat: "worker-1",
          data: { episode: 25, state: "silent", reason: "silent turn" },
        });
      } else if (i === 50) {
        startingEvents.push({
          id: i,
          at: new Date(Date.parse("2026-12-28T16:00:00.000Z") + i * 1000).toISOString(),
          type: "alarm.opened",
          team: "beta-core",
          seat: "worker-1",
          data: { episode: 26, state: "stuck", reason: "second episode" },
        });
      } else {
        startingEvents.push({
          id: i,
          at: new Date(Date.parse("2026-12-28T16:00:00.000Z") + i * 1000).toISOString(),
          type: isOpen ? "alarm.opened" : "alarm.closed",
          team: "alpha-core",
          seat: "builder",
          data: isOpen
            ? { episode, state: "silent", reason: "episode " + episode }
            : { episode },
        });
      }
    }

    expect(alarmEventsArgv()).toEqual(["events", "-f", "--type", "alarm", "--json"]);

    const afterFirstPass = applyAlarmEvents(createAlarmState(), startingEvents);
    expect(afterFirstPass.lastId).toBe(50);
    expect([...afterFirstPass.openAlarms.keys()].sort()).toEqual([
      alarmKey("beta-core", "worker-1", 25),
      alarmKey("beta-core", "worker-1", 26),
    ]);

    const afterReplay = applyAlarmEvents(afterFirstPass, startingEvents);
    expect(afterReplay.lastId).toBe(50);
    expect([...afterReplay.openAlarms.entries()]).toEqual([...afterFirstPass.openAlarms.entries()]);

    const afterStaleOpen = applyAlarmStateEvent(afterReplay, startingEvents[0]!);
    expect(afterStaleOpen.openAlarms.has(alarmKey("alpha-core", "builder", 1))).toBe(false);

    expect(alarmEventsArgv(afterReplay.lastId)).toEqual([
      "events", "-f", "--type", "alarm", "--json", "--after", "50",
    ]);
  });

  test("shows a remote failed seat and remote status alarm with zero events", () => {
    const remoteVariants = [
      {
        ...rawRemoteStatus.find(r => r.team === "delta-ui" && r.seat === "worker-a")!,
        state: "failed",
        reason: "cli exited with code 137",
      },
      {
        ...rawRemoteStatus.find(r => r.team === "gamma-ext" && r.seat === "reviewer")!,
        state: "out of quota",
        reason: "rate limit wall",
      },
    ];
    const seats = parseStatus(JSON.stringify(remoteVariants), "remote");
    const items = attentionItems(seats, new Map(), now);

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: "failed",
      machine: "remote",
      team: "delta-ui",
      seat: "worker-a",
      lab: "xai",
      reason: "cli exited with code 137",
    });
    expect(items[0]!.what).toContain("cli exited with code 137");

    expect(items[1]).toMatchObject({
      kind: "alarm",
      machine: "remote",
      team: "gamma-ext",
      seat: "reviewer",
      lab: "google",
      reason: "rate limit wall",
    });
  });

  test("a remote blocked seat needs attention even without queued work", () => {
    const seats = parseStatus(JSON.stringify([
      { ...rawRemoteStatus[0], state: "blocked", waiting: 0 },
      { ...rawRemoteStatus[1], state: "stopped", waiting: 0 },
    ]), "remote");
    const items = attentionItems(seats);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "alarm", state: "blocked", machine: "remote" });
  });

  test("never exposes the recipe lab column in attention rows", () => {
    const poisoned = [
      {
        ...rawStatus.find(r => r.team === "alpha-core" && r.seat === "lead")!,
        state: "failed",
        reason: "crashed",
        lab: "neonlow",
        recipe: "neonlow",
        model: "unknown-model-x",
      },
      {
        ...rawRemoteStatus.find(r => r.team === "delta-ui" && r.seat === "operator")!,
        state: "idle",
        waiting: 2,
        lab: "sol62",
        recipe: "sol62",
        model: "gpt-6.2-sol",
      },
      {
        ...rawRemoteStatus.find(r => r.team === "delta-ui" && r.seat === "worker-a")!,
        state: "failed",
        reason: "bad exit",
        lab: "grok",
        recipe: "grok",
        model: "grok-4.7",
        modelLab: null,
      },
    ];
    const seats = parseStatus(JSON.stringify(poisoned), "remote");
    const items = attentionItems(seats, new Map(), now);
    expect(items).toHaveLength(3);
    expect(items.find(i => i.seat === "lead")!.lab).toBeNull();
    expect(items.find(i => i.seat === "operator")!.lab).toBe("openai");
    expect(items.find(i => i.seat === "worker-a")!.lab).toBeNull();
    for (const item of items) {
      expect(["neonlow", "sol62", "grok"]).not.toContain(item.lab);
      expect(item.what).not.toContain("neonlow");
      expect(item.what).not.toContain("sol62");
    }
  });

  test("reuses StatusRefresher snapshot and supports ownerInbox entries", async () => {
    let calls = 0;
    const refresher = new StatusRefresher(
      async argv => {
        calls += 1;
        if (argv[1] === "--all") return statusText;
        return "[]";
      },
      ["delta-ui"],
      () => now,
    );

    const status = await refresher.getStatus();
    expect(calls).toBe(2);

    const snap = buildAttentionSnapshot(status, new Map(), { connected: true, error: null }, now);
    expect(snap.remoteAlarmsNote).toBe(REMOTE_ALARMS_NOTE);
    expect(snap.items.some(i => i.kind === "owner_inbox")).toBe(false);
    expect(snap.seats.some(s => seatKey(s) === "local:worker-1@beta-core")).toBe(true);

    const withInbox = buildAttentionSnapshot(
      status,
      new Map(),
      { connected: true, error: null },
      now,
      { ownerInbox: [{ machine: "local", team: "beta-core", count: 2, since: "2026-12-28T16:25:00.000Z" }] },
    );
    const inboxRow = withInbox.items.find(i => i.kind === "owner_inbox");
    expect(inboxRow).toMatchObject({
      machine: "local",
      team: "beta-core",
      seat: null,
      waiting: 2,
      what: "2 owner messages waiting",
    });
  });
});

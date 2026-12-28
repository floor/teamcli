import { describe, expect, test } from "bun:test";
import { backoffDelay, BACKOFF_MAX_MS, LiveHub, LogDedup, MAX_TRACKED_TURNS, parseLiveLogLine, type FeedSpec, type Spawner } from "../src/server/live";
import { LogSnapshotStore } from "../src/server/status";

function fakeSpawner() {
  const spawned: { argv: string[]; push: (line: string) => void; end: (code?: number) => void; killed: boolean }[] = [];
  const spawn: Spawner = argv => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let resolveExit!: (code: number) => void;
    const record = {
      argv,
      killed: false,
      push: (line: string) => controller.enqueue(new TextEncoder().encode(line + "\n")),
      end: (code = 0) => { try { controller.close(); } catch {} resolveExit(code); },
    };
    spawned.push(record);
    return {
      stdout: new ReadableStream<Uint8Array>({ start(c) { controller = c; } }),
      stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
      exited: new Promise<number>(resolve => { resolveExit = resolve; }),
      kill: () => { record.killed = true; record.end(143); },
    };
  };
  return { spawn, spawned };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

const eventsSpec: FeedSpec = {
  key: "events:local",
  kind: "events",
  machine: "local",
  argv: after => ["events", "-f", "--json", ...(after ? ["--after", String(after)] : [])],
};

describe("live feeds", () => {
  test("one child per feed is shared by every tab and closes when the last follower leaves", async () => {
    const { spawn, spawned } = fakeSpawner();
    const hub = new LiveHub(spawn);
    const a: unknown[] = [];
    const b: unknown[] = [];
    const leaveA = hub.subscribe({ send: (e, d) => a.push([e, d]) }, [eventsSpec]);
    const leaveB = hub.subscribe({ send: (e, d) => b.push([e, d]) }, [eventsSpec]);
    expect(spawned).toHaveLength(1);
    spawned[0]!.push(JSON.stringify({ id: 7, at: "2026-12-28T19:00:00.000Z", type: "turn" }));
    await tick();
    expect(a.filter(x => (x as [string])[0] === "entry")).toHaveLength(1);
    expect(b.filter(x => (x as [string])[0] === "entry")).toHaveLength(1);
    leaveA();
    expect(spawned[0]!.killed).toBe(false);
    leaveB();
    expect(spawned[0]!.killed).toBe(true);
    expect(hub.activeFeeds()).toEqual([]);
  });

  test("events resume after the last id and never repeat an id", async () => {
    const { spawn, spawned } = fakeSpawner();
    const hub = new LiveHub(spawn);
    const got: number[] = [];
    hub.subscribe({ send: (e, d) => { if (e === "entry") got.push((d as { id: number }).id); } }, [eventsSpec]);
    spawned[0]!.push(JSON.stringify({ id: 3, at: "2026-12-28T19:00:00.000Z", type: "turn" }));
    spawned[0]!.push(JSON.stringify({ id: 3, at: "2026-12-28T19:00:00.000Z", type: "turn" }));
    spawned[0]!.push(JSON.stringify({ id: 4, at: "2026-12-28T19:00:01.000Z", type: "turn" }));
    await tick();
    expect(got).toEqual([3, 4]);
    expect(eventsSpec.argv(4)).toEqual(["events", "-f", "--json", "--after", "4"]);
  });

  test("a disabled remote feed reports stopped and starts no child (manual fallback)", () => {
    const { spawn, spawned } = fakeSpawner();
    const hub = new LiveHub(spawn);
    const feeds: { state: string; message: string }[] = [];
    hub.subscribe({ send: (e, d) => { if (e === "feed") feeds.push(d as { state: string; message: string }); } }, [
      { key: "events:@delta-ui", kind: "events", machine: "remote", argv: () => ["events", "@delta-ui", "-f", "--json"], disabledReason: "No live stream for remote teams yet · use Refresh" },
    ]);
    expect(spawned).toHaveLength(0);
    expect(feeds[0]).toMatchObject({ state: "stopped", message: "No live stream for remote teams yet · use Refresh" });
  });

  test("back-off doubles up to its ceiling", () => {
    expect(backoffDelay(0)).toBe(1000);
    expect(backoffDelay(1)).toBe(2000);
    expect(backoffDelay(10)).toBe(BACKOFF_MAX_MS);
  });

  const start = (turn: number) => JSON.stringify({ type: "start", turn, team: "beta-core", seat: "worker-2", lab: "lab-secret" });
  const work = (turn: number, line: string) => JSON.stringify({ type: "work", turn, team: "beta-core", seat: "worker-2", line });
  const end = (turn: number, outcome: string) => JSON.stringify({ type: "end", turn, team: "beta-core", seat: "worker-2", outcome });

  test("the actual log follow records parse by turn and keep only turn, kind and outcome", () => {
    expect(parseLiveLogLine(start(42))).toEqual({ kind: "start", turn: 42 });
    expect(parseLiveLogLine(work(42, "token sk-secret"))).toEqual({ kind: "work", turn: 42 });
    expect(parseLiveLogLine(end(42, "done"))).toEqual({ kind: "end", turn: 42, outcome: "done" });
    expect(parseLiveLogLine(JSON.stringify({ type: "work", line: "no turn" }))).toBeNull();
    expect(parseLiveLogLine("not json")).toBeNull();
    expect(parseLiveLogLine("")).toBeNull();
  });

  test("replayed lines are dropped by position; repeated identical lines pass", () => {
    const dedup = new LogDedup();
    const accept = (text: string) => dedup.accept(parseLiveLogLine(text)!);
    expect(accept(start(42))).toEqual({ kind: "start", turn: 42 });
    expect(accept(work(42, "same"))).toEqual({ kind: "work", turn: 42, position: 0 });
    expect(accept(work(42, "same"))).toEqual({ kind: "work", turn: 42, position: 1 });
    dedup.restart();
    expect(accept(start(42))).toBeNull();
    expect(accept(work(42, "same"))).toBeNull();
    expect(accept(work(42, "same"))).toBeNull();
    expect(accept(work(42, "same"))).toEqual({ kind: "work", turn: 42, position: 2 });
    expect(accept(end(42, "done"))).toEqual({ kind: "end", turn: 42, outcome: "done" });
    expect(accept(end(42, "done"))).toBeNull();
    expect(accept(start(43))).toEqual({ kind: "start", turn: 43 });
  });

  test("turn memory is bounded", () => {
    const dedup = new LogDedup();
    for (let turn = 0; turn <= MAX_TRACKED_TURNS; turn++) dedup.accept({ kind: "end", turn, outcome: "done" });
    expect(dedup.accept({ kind: "end", turn: 0, outcome: "done" })).not.toBeNull();
    expect(dedup.accept({ kind: "end", turn: MAX_TRACKED_TURNS, outcome: "done" })).toBeNull();
  });

  test("a fresh snapshot never reuses a read that was already in flight", async () => {
    const runs: ((stdout: string) => void)[] = [];
    const store = new LogSnapshotStore(() => new Promise<string>(resolve => runs.push(resolve)));
    const first = store.getSnapshot("beta-core", "worker-2");
    const fresh = store.getSnapshot("beta-core", "worker-2", { fresh: true });
    expect(runs).toHaveLength(1);
    runs[0]!(JSON.stringify([{ id: 41, text: "old", began: 1767225600000 }]));
    expect((await first).entries.map(e => e.id)).toEqual([41]);
    await tick();
    expect(runs).toHaveLength(2);
    runs[1]!(JSON.stringify([{ id: 41, text: "old", began: 1767225600000 }, { id: 42, text: "final answer", began: 1767225610000, ended: 1767225620000, outcome: "done" }]));
    expect((await fresh).entries.map(e => e.text)).toEqual(["old", "final answer"]);
  });

  test("a log feed pushes the actual records to followers without lab, seat or line text", async () => {
    const { spawn, spawned } = fakeSpawner();
    const hub = new LiveHub(spawn);
    const got: unknown[] = [];
    hub.subscribe({ send: (e, d) => { if (e === "log") got.push(d); } }, [
      { key: "log:worker-2@beta-core", kind: "log", machine: "local", argv: () => ["log", "worker-2@beta-core", "-f", "--json"] },
    ]);
    spawned[0]!.push(start(42));
    spawned[0]!.push(work(42, "internal step"));
    spawned[0]!.push(end(42, "done"));
    await tick();
    expect(got).toEqual([
      { feed: "log:worker-2@beta-core", event: { kind: "start", turn: 42 } },
      { feed: "log:worker-2@beta-core", event: { kind: "work", turn: 42, position: 0 } },
      { feed: "log:worker-2@beta-core", event: { kind: "end", turn: 42, outcome: "done" } },
    ]);
    const wire = JSON.stringify(got);
    expect(wire).not.toContain("lab-secret");
    expect(wire).not.toContain("internal step");
  });
});

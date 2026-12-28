import { describe, expect, test } from "bun:test";
import * as team1 from "../src/server/team1";
import { fetchCombinedStatus, LogSnapshotStore, sendSeatMessage, StatusRefresher } from "../src/server/status";
import {
  filterProjects,
  formatProjectTeamLabel,
  groupProjects,
  UNASSIGNED_PROJECT_KEY,
} from "../src/client/projects";

const {
  DEFAULT_REMOTE_TEAMS,
  alarmEventsArgv,
  createNonOverlapping,
  eventsArgv,
  groupTeams,
  labFromModel,
  logArgv,
  logSnapshotArgv,
  newestFirst,
  parseEventLine,
  parseLogSnapshot,
  parseRemoteTeams,
  parseStatus,
  parseUsage,
  remoteStatusArgv,
  seatKey,
  sendArgv,
  statusArgv,
  teamKey,
  usageArgv,
} = team1;

const fixture = (name: string) => Bun.file(new URL("./fixtures/team1/" + name, import.meta.url)).text();
const statusText = await fixture("status.json");
const rawStatus = JSON.parse(statusText) as Array<Record<string, unknown>>;
const remoteStatusText = await fixture("remote-status.json");
const rawRemoteStatus = JSON.parse(remoteStatusText) as Array<Record<string, unknown>>;
const eventsText = await fixture("events.ndjson");
const usageText = await fixture("usage.json");
const logText = await fixture("log.json");
const rawLog = JSON.parse(logText) as Array<Record<string, unknown>>;

const SAMPLE_REMOTE_TEAMS = ["delta-ui", "alpha-web", "gamma-ext"] as const;
const remoteByTeam = (team: string) =>
  JSON.stringify(rawRemoteStatus.filter(row => row.team === team));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("model labs", () => {
  test.each([
    ["k3-256k", "moonshot"],
    ["gemini-4-neon-low", "google"],
    ["gemini-4-neon-medium", "google"],
    ["gemini-4-neon-high", "google"],
    ["grok-4.7", "xai"],
    ["gpt-6.3-astra", "openai"],
    ["gpt-6.2-sol", "openai"],
    ["gpt-6.1-sol", "openai"],
    ["claude-opus-5-5", "anthropic"],
  ])("%s identifies %s", (model, lab) => expect(labFromModel(model)).toBe(lab));

  test.each([null, "", "unknown-model", "k3-unknown", "neonlow", "astra", "sol61", "sol62", "neon-medium", "gemini-gpt", "gpt-claude", "grok-gemini", "claude+gpt"])
    ("unknown or ambiguous %p has no lab", model => expect(labFromModel(model)).toBeNull());
});

describe("synthetic status", () => {
  const expectedLocal: Record<string, Array<[string, string | null]>> = {
    "alpha-core": [
      ["lead", "google"], ["builder", "xai"],
      ["worker-b", "openai"], ["architect", "openai"],
    ],
    "beta-core": [["lead", "anthropic"], ["ops-1", "openai"], ["worker-1", "openai"]],
    "gamma-docs": [
      ["worker-a", "moonshot"], ["operator", "deepseek"], ["lead", "anthropic"],
      ["writer-1", "xai"], ["reviewer-1", "google"],
    ],
  };

  test.each(Object.entries(expectedLocal))("local %s has exactly its seats and model labs", (team, seats) => {
    const actual = parseStatus(statusText).filter(s => s.team === team)
      .map(s => [s.seat, s.lab]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(actual).toEqual([...seats].sort((a, b) => a[0].localeCompare(b[0])));
  });

  const expectedRemote: Record<string, Array<[string, string | null]>> = {
    "delta-ui": [
      ["worker-a", "xai"], ["worker-b", "xai"], ["operator", "openai"],
      ["lead", "google"], ["reviewer", "openai"],
    ],
    "gamma-ext": [
      ["builder", "openai"], ["contract-reviewer", "xai"],
      ["lead", "openai"], ["reviewer", "google"],
    ],
    "alpha-web": [["lead", "google"]],
  };

  test.each(Object.entries(expectedRemote))("remote %s has exactly its seats and model labs", (team, seats) => {
    const actual = parseStatus(remoteStatusText, "remote").filter(s => s.team === team)
      .map(s => [s.seat, s.lab]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(actual).toEqual([...seats].sort((a, b) => a[0].localeCompare(b[0])));
  });

  test("preserves state, reason, role, model, waiting, machine fallback, and converts epoch milliseconds to ISO", () => {
    const actual = parseStatus(statusText);
    expect(actual).toHaveLength(rawStatus.length);
    for (const raw of rawStatus) {
      expect(actual.find(s => s.team === raw.team && s.seat === raw.seat)).toMatchObject({
        seat: raw.seat, team: raw.team, machine: "local", state: raw.state, reason: null, role: raw.role,
        model: raw.model, waiting: raw.waiting, since: new Date(raw.since as number).toISOString(),
      });
    }
    const withReason = parseStatus(JSON.stringify([{ ...rawStatus[0], state: "failed", reason: "turn failed" }]))[0]!;
    expect(withReason.reason).toBe("turn failed");

    const remote = parseStatus(remoteStatusText, "remote");
    expect(remote).toHaveLength(rawRemoteStatus.length);
    for (const raw of rawRemoteStatus) {
      expect(remote.find(s => s.team === raw.team && s.seat === raw.seat)).toMatchObject({
        seat: raw.seat, team: raw.team, machine: "remote", state: raw.state, role: raw.role,
        model: raw.model, waiting: raw.waiting, since: new Date(raw.since as number).toISOString(),
      });
    }
  });

  test("marks machine from row.machine when present and falls back when missing or blank", () => {
    const rows = [
      { ...rawStatus[0], machine: "workstation-1" },
      { ...rawStatus[1], machine: "" },
      { ...rawStatus[2], machine: "   " },
      { ...rawStatus[3], machine: null },
      { ...rawRemoteStatus[0], machine: "cloud-eu" },
      { ...rawRemoteStatus[1] },
    ];
    expect(parseStatus(JSON.stringify(rows.slice(0, 4)), "local").map(s => s.machine))
      .toEqual(["workstation-1", "local", "local", "local"]);
    expect(parseStatus(JSON.stringify(rows.slice(4)), "remote").map(s => s.machine))
      .toEqual(["cloud-eu", "remote"]);
  });

  test("uses modelLab when present and non-empty, accepts cli and recipe, and falls back to labFromModel", () => {
    const rows = [
      {
        ...rawRemoteStatus[0],
        machine: "remote",
        recipe: "grok-recipe",
        cli: "grok-cli",
        lab: "grok",
        model: "future-unrecognized-model",
        modelLab: "xai",
      },
      {
        ...rawRemoteStatus[2],
        recipe: "sol62",
        cli: "codex",
        lab: "sol62",
        model: "gpt-6.2-sol",
        modelLab: "",
      },
      {
        ...rawRemoteStatus[4],
        recipe: "neon-medium",
        cli: "agy",
        lab: "neon-medium",
        model: "gemini-4-neon-medium",
        modelLab: "   ",
      },
      {
        ...rawRemoteStatus[5],
        recipe: "sol62",
        lab: "sol62",
        model: "unknown-model-v1",
        modelLab: null,
      },
    ];
    const parsed = parseStatus(JSON.stringify(rows), "remote");
    expect(parsed[0]).toMatchObject({ machine: "remote", lab: "xai", cli: "grok-cli", recipe: "grok-recipe" });
    expect(parsed[1]).toMatchObject({ lab: "openai", cli: "codex", recipe: "sol62" });
    expect(parsed[2]).toMatchObject({ lab: "google", cli: "agy", recipe: "neon-medium" });
    expect(parsed[3]!.lab).toBeNull();
  });

  test("respects an explicit unknown lab even when the model name contains a known family", () => {
    const row = { ...rawRemoteStatus[0], model: "anthropic/gpt-6", modelLab: null };
    expect(parseStatus(JSON.stringify([row]))[0]!.lab).toBeNull();
  });

  test("never shows the recipe lab column on local or remote rows", () => {
    const poisonedLocal = rawStatus.map(row => ({ ...row, lab: "neonlow" }));
    const actualLocal = parseStatus(JSON.stringify(poisonedLocal));
    expect(actualLocal.map(s => s.lab)).toEqual(parseStatus(statusText).map(s => s.lab));
    for (const seat of actualLocal) expect(["neonlow", "astra", "sol61", "grok"]).not.toContain(seat.lab);

    const actualRemote = parseStatus(remoteStatusText, "remote");
    for (const seat of actualRemote) expect(["grok", "sol62", "neon-medium", "neon-high"]).not.toContain(seat.lab);

    const unknownWithRecipe = parseStatus(JSON.stringify([{ ...rawRemoteStatus[0], model: "mystery", lab: "neonlow", recipe: "neonlow" }]), "remote");
    expect(unknownWithRecipe[0]!.lab).toBeNull();
  });

  test("a missing since value is null", () => {
    const seat = parseStatus(JSON.stringify([{ ...rawStatus[0], since: null }]))[0]!;
    expect(seat.since).toBeNull();
  });

  test("parses project and projectOrchestrator strings verbatim and treats null, absent and blank as null", () => {
    const rows = [
      { ...rawStatus[0], team: "beta-core", project: "beta", projectOrchestrator: "beta-main" },
      { ...rawStatus[1], team: "gamma-docs", project: "gamma", projectOrchestrator: "  gamma-ext  " },
      { ...rawStatus[2], team: "alpha-core", project: "  custom.project  ", projectOrchestrator: null },
      { ...rawStatus[3], team: "alpha-core", folder: "/workspace/acme/alpha-core", project: null, projectOrchestrator: "" },
      { ...rawRemoteStatus[0], team: "delta-ui", folder: "/workspace/acme/delta-ui" },
      { ...rawRemoteStatus[1], team: "delta-ui", project: "", projectOrchestrator: "   " },
      { ...rawRemoteStatus[2], team: "delta-ui", project: "   " },
    ];
    const parsed = parseStatus(JSON.stringify(rows), "local");
    expect(parsed.map(s => [s.project, s.projectOrchestrator])).toEqual([
      ["beta", "beta-main"],
      ["gamma", "gamma-ext"],
      ["custom.project", null],
      [null, null],
      [null, null],
      [null, null],
      [null, null],
    ]);
  });

  test("groups the six synthetic teams across machines and labels only present orchestrators", async () => {
    const seats = parseStatus(await fixture("status-projects.json"));
    expect(seats).toHaveLength(23);
    const projects = groupProjects(seats);
    expect(projects.map(p => [p.project, p.orchestrator, p.teams.map(t => t.key)])).toEqual([
      ["alpha", "alpha-core", ["local:alpha-core", "remote:alpha-web"]],
      ["beta", null, ["local:beta-core"]],
      ["delta", "delta-ui", ["remote:delta-ui"]],
      ["gamma", null, ["local:gamma-docs", "remote:gamma-ext"]],
    ]);
  });

  test("the project named unassigned remains separate from teams without a project", () => {
    const projects = groupProjects(parseStatus(JSON.stringify([
      { ...rawStatus[0], team: "first", project: "unassigned" },
      { ...rawStatus[1], team: "second", project: null },
    ])));
    expect(projects.map(p => p.project)).toEqual(["unassigned", null]);
  });

  test("puts projectOrchestrator first with the project name label and normal team-only labels", () => {
    const seats = parseStatus(JSON.stringify([
      { ...rawStatus[0], team: "alpha", seat: "builder", project: "acme", projectOrchestrator: "acme-core" },
      { ...rawStatus[1], team: "acme-core", seat: "lead", project: "acme", projectOrchestrator: "acme-core" },
      { ...rawStatus[2], team: "zeta", seat: "reviewer", project: "acme", projectOrchestrator: "acme-core" },
    ]), "local");

    const [project] = groupProjects(seats);
    expect(project!.key).toBe("acme");
    expect(project!.orchestrator).toBe("acme-core");
    expect(project!.teams.map(t => t.team)).toEqual(["acme-core", "alpha", "zeta"]);
    expect(project!.teams[0]!.isOrchestrator).toBe(true);
    expect(project!.teams[0]!.label).toBe("acme");
    expect(formatProjectTeamLabel(project!.teams[0]!)).toBe("acme");
    expect(project!.teams[1]!.isOrchestrator).toBe(false);
    expect(project!.teams[1]!.label).toBe("alpha");
  });

  test("gives no orchestrator designation to a team named like its project when projectOrchestrator is null or absent", () => {
    const seats = parseStatus(JSON.stringify([
      { ...rawStatus[0], team: "gamma", seat: "lead", project: "gamma", projectOrchestrator: null },
      { ...rawStatus[1], team: "alpha", seat: "builder", project: "gamma" },
    ]), "local");

    const [project] = groupProjects(seats);
    expect(project!.orchestrator).toBeNull();
    expect(project!.teams.map(t => [t.team, t.isOrchestrator, t.label])).toEqual([
      ["alpha", false, "alpha"],
      ["gamma", false, "gamma"],
    ]);
  });

  test("gives no orchestrator designation when projectOrchestrator names an absent team", () => {
    const seats = parseStatus(JSON.stringify([
      { ...rawRemoteStatus[0], team: "delta-web", seat: "lead", project: "delta", projectOrchestrator: "delta-lead" },
      { ...rawRemoteStatus[1], team: "delta", seat: "worker-a", project: "delta", projectOrchestrator: "delta-lead" },
    ]), "remote");

    const [project] = groupProjects(seats);
    expect(project!.orchestrator).toBeNull();
    expect(project!.teams.map(t => [t.team, t.isOrchestrator])).toEqual([
      ["delta", false],
      ["delta-web", false],
    ]);
  });

  test("gives no orchestrator designation when rows across machines disagree on projectOrchestrator", () => {
    const seats = [
      ...parseStatus(JSON.stringify([
        { ...rawStatus[0], team: "alpha-core", seat: "lead", project: "alpha", projectOrchestrator: "alpha-core" },
      ]), "local"),
      ...parseStatus(JSON.stringify([
        { ...rawRemoteStatus[0], team: "alpha-web", seat: "lead", project: "alpha", projectOrchestrator: "alpha-web" },
      ]), "remote"),
    ];

    const [project] = groupProjects(seats);
    expect(project!.orchestrator).toBeNull();
    expect(project!.teams.map(t => [t.key, t.isOrchestrator, t.label])).toEqual([
      ["local:alpha-core", false, "alpha-core"],
      ["remote:alpha-web", false, "alpha-web"],
    ]);
  });

  test("keeps keys, addresses, and search unchanged for the orchestrator row", () => {
    const seats = parseStatus(JSON.stringify([
      { ...rawStatus[0], team: "acme-core", seat: "lead", project: "acme", projectOrchestrator: "acme-core" },
      { ...rawStatus[1], team: "alpha", seat: "builder", project: "acme", projectOrchestrator: "acme-core" },
    ]), "local");

    const projects = groupProjects(seats);
    const orchTeam = projects[0]!.teams[0]!;
    expect(orchTeam.key).toBe(teamKey("local", "acme-core"));
    expect(orchTeam.team).toBe("acme-core");
    expect(orchTeam.label).toBe("acme");
    expect(seatKey(orchTeam.seats[0]!)).toBe("local:lead@acme-core");
    expect(sendArgv(orchTeam.team, orchTeam.seats[0]!.seat, "hello").argv).toEqual([
      "send", "lead@acme-core", "--owner-inbox", "--file", "-",
    ]);
    expect(filterProjects(projects, "acme-core").map(p => p.teams.map(t => t.key))).toEqual([
      ["local:acme-core"],
    ]);
    expect(filterProjects(projects, "local").map(p => p.teams.map(t => t.key))).toEqual([
      ["local:acme-core", "local:alpha"],
    ]);
    expect(filterProjects(projects, "acme").map(p => p.teams.map(t => t.key))).toEqual([
      ["local:acme-core", "local:alpha"],
    ]);
  });

  test("parses old status rows without project or projectOrchestrator as unassigned with no designation", () => {
    const recorded = [...parseStatus(statusText, "local"), ...parseStatus(remoteStatusText, "remote")];
    for (const seat of recorded) {
      expect(seat.project).toBeNull();
      expect(seat.projectOrchestrator).toBeNull();
    }
    const projects = groupProjects(recorded);
    expect(projects).toHaveLength(1);
    expect(projects[0]!.key).toBe(UNASSIGNED_PROJECT_KEY);
    expect(projects[0]!.label).toBe("Unassigned");
    expect(projects[0]!.unassigned).toBe(true);
    expect(projects[0]!.orchestrator).toBeNull();
    for (const team of projects[0]!.teams) {
      expect(team.isOrchestrator).toBe(false);
      expect(team.label).toBe(team.team);
    }
  });

  test("orders projects alphabetically with Unassigned last and sorts non-orchestrator teams by name then machine", () => {
    const seats = [
      ...parseStatus(JSON.stringify([
        { ...rawStatus[0], team: "beta-core", seat: "lead", project: "beta" },
        { ...rawStatus[1], team: "gamma-docs", seat: "lead", project: "gamma", projectOrchestrator: "gamma-ext" },
        { ...rawStatus[2], team: "alpha-core", seat: "lead", project: "alpha" },
        { ...rawStatus[3], team: "sandbox", seat: "builder", project: null },
        { ...rawStatus[0], team: "shared", seat: "builder", project: "delta" },
      ]), "local"),
      ...parseStatus(JSON.stringify([
        { ...rawRemoteStatus[0], team: "gamma-ext", seat: "lead", project: "gamma", projectOrchestrator: "gamma-ext" },
        { ...rawRemoteStatus[1], team: "alpha-web", seat: "lead", project: "alpha" },
        { ...rawRemoteStatus[2], team: "shared", seat: "lead", project: "delta" },
      ]), "remote"),
    ];

    const projects = groupProjects(seats);
    expect(projects.map(p => [p.key, p.label, p.unassigned])).toEqual([
      ["alpha", "alpha", false],
      ["beta", "beta", false],
      ["delta", "delta", false],
      ["gamma", "gamma", false],
      [UNASSIGNED_PROJECT_KEY, "Unassigned", true],
    ]);

    const gamma = projects.find(p => p.key === "gamma")!;
    expect(gamma.teams.map(t => [t.key, t.isOrchestrator, t.label])).toEqual([
      ["remote:gamma-ext", true, "gamma"],
      ["local:gamma-docs", false, "gamma-docs"],
    ]);

    const delta = projects.find(p => p.key === "delta")!;
    expect(delta.teams.map(t => t.key)).toEqual(["local:shared", "remote:shared"]);

    expect(filterProjects(projects, "ALPHA").map(p => p.key)).toEqual(["alpha"]);
    expect(filterProjects(projects, "remote").map(p => p.teams.map(t => t.key))).toEqual([
      ["remote:alpha-web"],
      ["remote:shared"],
      ["remote:gamma-ext"],
    ]);
    expect(filterProjects(projects, "no-such-team")).toEqual([]);
  });
});

describe("synthetic events and usage", () => {
  test("parses every NDJSON event without losing its public envelope", () => {
    for (const line of eventsText.trim().split("\n")) {
      const raw = JSON.parse(line);
      expect(parseEventLine(line)).toMatchObject({
        id: raw.id, at: raw.at, type: raw.type, team: raw.team, seat: raw.seat,
      });
    }
  });

  test.each(["not-json", "{bad", "", "null", "[]"])
    ("bad event %p is ignored without throwing", line => {
      expect(() => parseEventLine(line)).not.toThrow();
      expect(parseEventLine(line)).toBeNull();
    });

  test("accepts a no-ID event with valid timestamp and type", () => {
    const event = { at: "2026-12-28T15:00:00.000Z", type: "seat.state", team: "beta-core", seat: "worker-1" };
    expect(parseEventLine(JSON.stringify(event))).toEqual(event);
  });

  test.each(['"not-numeric"', "null", "1e309"])("rejects a malformed present event ID %p", id => {
    expect(parseEventLine('{"id":' + id + ',"at":"2026-12-28T15:00:00.000Z","type":"seat.state"}')).toBeNull();
  });

  test("parses all synthetic usage accounts, windows, and token totals", () => {
    const usage = parseUsage(usageText);
    expect(Array.isArray(usage)).toBe(true);
    expect(usage).toEqual(JSON.parse(usageText));
    expect(usage).toHaveLength(6);
  });
});

describe("command arguments", () => {
  test("status reads all local teams and each configured remote team as JSON (default empty)", () => {
    expect(statusArgv()).toEqual(["status", "--all", "--json"]);
    expect([...DEFAULT_REMOTE_TEAMS]).toEqual([]);
    expect(remoteStatusArgv("delta-ui")).toEqual(["status", "@delta-ui", "--json"]);
    expect(remoteStatusArgv("alpha-web")).toEqual(["status", "@alpha-web", "--json"]);
    expect(remoteStatusArgv("gamma-ext")).toEqual(["status", "@gamma-ext", "--json"]);
  });

  test("CONSOLE_REMOTE_TEAMS parsing defaults to empty, strips @, deduplicates, and validates", () => {
    expect(parseRemoteTeams(undefined)).toEqual([]);
    expect(parseRemoteTeams("")).toEqual([]);
    expect(parseRemoteTeams("  ")).toEqual([]);
    expect(parseRemoteTeams("delta-ui, @alpha-web , gamma-ext, delta-ui")).toEqual([
      "delta-ui", "alpha-web", "gamma-ext",
    ]);
    expect(() => parseRemoteTeams("delta-ui, bad team")).toThrow();
    expect(() => remoteStatusArgv("bad team")).toThrow();
  });

  test("events use JSON and follow live", () => expect(eventsArgv()).toEqual(["events", "-f", "--json"]));
  test("usage uses JSON", () => expect(usageArgv()).toEqual(["usage", "--json"]));
  test("log targets one local seat with -f and one remote seat with --json snapshot", () => {
    expect(logArgv("alpha-core", "builder")).toEqual(["log", "builder@alpha-core", "-f"]);
    expect(logSnapshotArgv("delta-ui", "worker-a")).toEqual(["log", "worker-a@delta-ui", "--json"]);
  });
  test.each(["hello world", "--now", "--file=/x", "-f", "--task", "hello world; $(example)\n\"quoted\" & <literal>"])
    ("send carries %p unchanged through stdin for local and remote seats", text => {
      for (const [team, seat] of [["alpha-core", "builder"], ["delta-ui", "worker-a"]] as const) {
        const command = sendArgv(team, seat, text);
        expect(command).toEqual({ argv: ["send", seat + "@" + team, "--owner-inbox", "--file", "-"], stdin: text });
        expect(command.argv).not.toContain(text);
        expect(command.argv).not.toContain("--now");
      }
    });
  test("mocked remote send uses the same argv/stdin and returns CLI acknowledgement verbatim", async () => {
    const seen: Array<{ argv: string[]; stdin: string }> = [];
    const result = await sendSeatMessage(
      async (argv, stdin) => {
        seen.push({ argv, stdin });
        return "on the way to remote\n";
      },
      "delta-ui",
      "worker-a",
      "--check status",
    );
    expect(seen).toEqual([{ argv: ["send", "worker-a@delta-ui", "--owner-inbox", "--file", "-"], stdin: "--check status" }]);
    expect(result).toEqual({ message: "on the way to remote" });
    expect(result.message.toLowerCase()).not.toContain("delivered");
  });
  test("send rejects NUL in the message", () => {
    expect(() => sendArgv("alpha-core", "builder", "hello\0world")).toThrow();
  });
  test.each(["", "a b", "-x", "x@y"])("send rejects bad team %p", team => {
    expect(() => sendArgv(team, "builder", "hello")).toThrow();
  });
  test.each(["", "a b", "-x", "x@y"])("send rejects bad seat %p", seat => {
    expect(() => sendArgv("alpha-core", seat, "hello")).toThrow();
  });
  test.each(["", " ", "\n\t"])("send rejects empty text %p", text => {
    expect(() => sendArgv("alpha-core", "builder", text)).toThrow();
  });
  test("all commands are argv arrays without --now or --fresh", () => {
    const commands = [
      statusArgv(),
      ...SAMPLE_REMOTE_TEAMS.map(remoteStatusArgv),
      eventsArgv(),
      alarmEventsArgv(),
      alarmEventsArgv(42),
      usageArgv(),
      logArgv("beta-core", "worker-1"),
      logSnapshotArgv("delta-ui", "worker-a"),
      sendArgv("beta-core", "worker-1", "hello").argv,
      sendArgv("delta-ui", "worker-a", "hello").argv,
    ];
    for (const argv of commands) {
      expect(Array.isArray(argv)).toBe(true);
      expect(argv.every(arg => typeof arg === "string")).toBe(true);
      expect(argv).not.toContain("--now");
      expect(argv).not.toContain("--fresh");
      expect(argv[0]).not.toMatch(/\s/);
    }
  });
});

describe("combined multi-machine status", () => {
  test("fetches local and every configured remote team concurrently with exact expected argv", async () => {
    const calls: string[][] = [];
    const gates = new Map<string, ReturnType<typeof deferred<string>>>();
    const run = (argv: string[]) => {
      calls.push(argv);
      const gate = deferred<string>();
      gates.set(argv.join(" "), gate);
      return gate.promise;
    };

    const pending = fetchCombinedStatus(run, SAMPLE_REMOTE_TEAMS, () => new Date("2026-12-28T16:20:00.000Z"));
    expect(calls).toEqual([
      ["status", "--all", "--json"],
      ["status", "@delta-ui", "--json"],
      ["status", "@alpha-web", "--json"],
      ["status", "@gamma-ext", "--json"],
    ]);

    gates.get("status --all --json")!.resolve(statusText);
    gates.get("status @delta-ui --json")!.resolve(remoteByTeam("delta-ui"));
    gates.get("status @alpha-web --json")!.resolve(remoteByTeam("alpha-web"));
    gates.get("status @gamma-ext --json")!.resolve(remoteByTeam("gamma-ext"));

    const snapshot = await pending;
    expect(snapshot.warnings).toEqual([]);
    expect(snapshot.updatedAt).toBe("2026-12-28T16:20:00.000Z");
    expect(snapshot.seats).toHaveLength(rawStatus.length + rawRemoteStatus.length);

    const groups = groupTeams(snapshot.seats);
    expect(groups.filter(g => g.machine === "local").map(g => g.team)).toEqual(["alpha-core", "beta-core", "gamma-docs"]);
    expect(groups.filter(g => g.machine === "remote").map(g => g.team)).toEqual(["alpha-web", "delta-ui", "gamma-ext"]);
  });

  test("turns a remote timeout or failure into a warning without failing the whole view", async () => {
    const run = async (argv: string[]) => {
      if (argv[1] === "--all") return statusText;
      if (argv[1] === "@delta-ui") return remoteByTeam("delta-ui");
      if (argv[1] === "@alpha-web") throw new Error("team1 timed out after 15s");
      if (argv[1] === "@gamma-ext") return remoteByTeam("gamma-ext");
      throw new Error("unexpected argv");
    };

    const snapshot = await fetchCombinedStatus(run, SAMPLE_REMOTE_TEAMS);
    expect(snapshot.seats).toHaveLength(12 + 5 + 4);
    expect(snapshot.warnings).toEqual([
      {
        source: "@alpha-web",
        machine: "remote",
        team: "alpha-web",
        message: "team1 timed out after 15s",
      },
    ]);
  });

  test("keeps remote teams visible if local fails and warns on invalid JSON from a remote team", async () => {
    const run = async (argv: string[]) => {
      if (argv[1] === "--all") throw new Error("local daemon offline");
      if (argv[1] === "@delta-ui") return remoteByTeam("delta-ui");
      if (argv[1] === "@alpha-web") return "{bad-json";
      if (argv[1] === "@gamma-ext") return remoteByTeam("gamma-ext");
      throw new Error("unexpected argv");
    };

    const snapshot = await fetchCombinedStatus(run, SAMPLE_REMOTE_TEAMS);
    expect(snapshot.seats).toHaveLength(5 + 4);
    expect(snapshot.warnings).toHaveLength(2);
    expect(snapshot.warnings[0]).toMatchObject({ source: "local", machine: "local", team: null, message: "local daemon offline" });
    expect(snapshot.warnings[1]).toMatchObject({ source: "@alpha-web", machine: "remote", team: "alpha-web" });
  });

  test("keeps two same-named teams on two machines separate", async () => {
    const remoteBeta = JSON.stringify([
      { ...rawStatus.find(r => r.team === "beta-core" && r.seat === "lead")!, machine: "remote" },
    ]);
    const run = async (argv: string[]) => {
      if (argv[1] === "--all") return statusText;
      if (argv[1] === "@beta-core") return remoteBeta;
      return "[]";
    };

    const snapshot = await fetchCombinedStatus(run, ["beta-core"]);
    const betaGroups = groupTeams(snapshot.seats).filter(g => g.team === "beta-core");
    expect(betaGroups).toHaveLength(2);
    expect(betaGroups.map(g => g.key)).toEqual([teamKey("local", "beta-core"), teamKey("remote", "beta-core")]);
    expect(betaGroups[0]!.seats.map(s => s.seat)).toEqual(["lead", "ops-1", "worker-1"]);
    expect(betaGroups[1]!.seats.map(s => s.seat)).toEqual(["lead"]);

    const localLead = betaGroups[0]!.seats.find(s => s.seat === "lead")!;
    const remoteLead = betaGroups[1]!.seats[0]!;
    expect(seatKey(localLead)).not.toBe(seatKey(remoteLead));
  });
});

describe("non-overlapping refresh", () => {
  test("server StatusRefresher skips an overlapping refresh tick and resumes once finished", async () => {
    let batches = 0;
    let gate = deferred<string>();
    const run = async (argv: string[]) => {
      if (argv[1] === "--all") {
        batches += 1;
        return gate.promise;
      }
      return "[]";
    };

    const refresher = new StatusRefresher(run, ["delta-ui"]);
    const first = refresher.refresh();
    expect(refresher.isRunning()).toBe(true);
    expect(batches).toBe(1);

    const skipped = await refresher.refresh();
    expect(skipped).toEqual({ skipped: true, snapshot: null });
    expect(batches).toBe(1);

    gate.resolve(statusText);
    const firstResult = await first;
    expect(firstResult.skipped).toBe(false);
    expect(firstResult.snapshot?.seats).toHaveLength(rawStatus.length);
    expect(refresher.isRunning()).toBe(false);

    gate = deferred<string>();
    const slowRefresh = refresher.refresh();
    expect(batches).toBe(2);
    const cached = await refresher.getStatus();
    expect(cached.seats).toHaveLength(rawStatus.length);
    expect(batches).toBe(2);

    gate.resolve(statusText);
    await slowRefresh;
  });

  test("client createNonOverlapping skips overlapping ticks until the active call ends", async () => {
    let calls = 0;
    const gate = deferred<string>();
    const task = createNonOverlapping(async () => {
      calls += 1;
      return gate.promise;
    });

    const first = task.run();
    expect(task.isRunning()).toBe(true);
    const second = await task.run();
    expect(second).toEqual({ skipped: true });
    expect(calls).toBe(1);

    gate.resolve("done");
    expect(await first).toEqual({ skipped: false, value: "done" });
    expect(task.isRunning()).toBe(false);

    const third = await task.run();
    expect(third).toEqual({ skipped: false, value: "done" });
    expect(calls).toBe(2);
  });

  test("LogSnapshotStore avoids overlapping calls for the same remote seat", async () => {
    let calls = 0;
    const gate = deferred<string>();
    const store = new LogSnapshotStore(async () => {
      calls += 1;
      return gate.promise;
    });

    const p1 = store.getSnapshot("delta-ui", "worker-a");
    expect(store.isRunning("delta-ui", "worker-a")).toBe(true);
    const p2 = store.getSnapshot("delta-ui", "worker-a");
    expect(calls).toBe(1);

    gate.resolve(JSON.stringify([{ id: 1, text: "hello from remote" }]));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.text).toBe("hello from remote");
    expect(r2.text).toBe("hello from remote");
    expect(store.isRunning("delta-ui", "worker-a")).toBe(false);
  });
});

describe("remote log snapshot parse", () => {
  test("parses synthetic log.json in newest-last order with text only", () => {
    const snapshot = parseLogSnapshot(logText);
    expect(snapshot.entries).toHaveLength(rawLog.length);
    expect(snapshot.entries[0]!.id).toBe(1);
    expect(snapshot.entries.at(-1)!.id).toBe(34);
    expect(snapshot.text).not.toContain("neonlow");
    expect(snapshot.text).not.toContain("acct-synth");
    expect(snapshot.text).not.toContain("synthetic brief");
  });

  test("orders newest-first remote log.json-shaped turn records into newest-last and strips non-text fields", () => {
    const payload = [
      {
        id: 12,
        team: "delta-ui",
        seat: "worker-a",
        pid: 41270,
        start: "1767225553.626549",
        lab: "grok",
        cli: "grok",
        account: "secret-acct",
        brief: "secret-brief",
        model: "grok-4.7",
        outcome: "done",
        tokens: 14359,
        text: "newest remote turn",
        began: 1767225553625,
        started: 1767225555351,
        ended: 1767225558889,
      },
      {
        id: 8,
        team: "delta-ui",
        seat: "worker-a",
        pid: 40206,
        start: "1767225001.876125",
        lab: "grok",
        cli: "grok",
        account: "secret-acct",
        brief: "secret-brief",
        model: "grok-4.7",
        outcome: "done",
        tokens: 12028,
        text: "older remote turn",
        began: 1767225001874,
        started: 1767225003901,
        ended: 1767225009269,
      },
      { id: 10, team: "delta-ui", seat: "worker-a", text: null, began: 1767225200000 },
      { id: 9, team: "delta-ui", seat: "worker-a", text: "", began: 1767225100000 },
    ];
    const snapshot = parseLogSnapshot(JSON.stringify(payload));
    expect(snapshot.entries.map(e => e.text)).toEqual(["older remote turn", "newest remote turn"]);
    expect(snapshot.text).toBe("older remote turn\n\nnewest remote turn");
    expect(snapshot.text).not.toContain("secret-acct");
    expect(snapshot.text).not.toContain("secret-brief");
    expect(snapshot.text).not.toContain("grok");
  });

  test("orders timestamp-only records newest-last and handles wrapped/string formats", () => {
    const byTime = parseLogSnapshot(JSON.stringify([
      { at: "2026-12-28T16:10:00.000Z", text: "second" },
      { at: "2026-12-28T16:05:00.000Z", text: "first" },
    ]));
    expect(byTime.text).toBe("first\n\nsecond");

    expect(parseLogSnapshot(JSON.stringify({ turns: [{ id: 2, text: "b" }, { id: 1, text: "a" }] })).text)
      .toBe("a\n\nb");
    expect(parseLogSnapshot(JSON.stringify({ lines: ["line 1", "line 2"] })).text)
      .toBe("line 1\nline 2");
    expect(parseLogSnapshot(JSON.stringify({ text: "plain snapshot" })).text)
      .toBe("plain snapshot");
    expect(parseLogSnapshot(JSON.stringify(["l1", "l2"])).text)
      .toBe("l1\nl2");
    expect(parseLogSnapshot("[]")).toEqual({ entries: [], text: "" });
  });

  test.each(["{bad", "null", "42", "{}"])("rejects invalid snapshot payload %p", payload => {
    expect(() => parseLogSnapshot(payload)).toThrow();
  });
});

describe("newest-first events", () => {
  test("sorts ascending events by descending ID without changing the input", () => {
    const input = eventsText.trim().split("\n").map(line => parseEventLine(line)!);
    const before = structuredClone(input);
    const actual = newestFirst(input);
    expect(actual.map(event => event.id)).toEqual([...input.map(event => event.id!)].sort((a, b) => b - a));
    expect(input).toEqual(before);
    expect(actual).not.toBe(input);
  });

  test("uses IDs rather than arrival order or clock order when IDs exist", () => {
    const input = [
      { id: 2, at: "2026-12-28T15:00:00.000Z", type: "seat.state" },
      { id: 3, at: "2026-12-28T14:00:00.000Z", type: "seat.state" },
      { id: 1, at: "2026-12-28T16:00:00.000Z", type: "seat.state" },
    ];
    expect(newestFirst(input).map(event => event.id)).toEqual([3, 2, 1]);
  });

  test("falls back to newest time when events have no ID", () => {
    const input = [
      { at: "2026-12-28T14:00:00.000Z", type: "seat.state" },
      { at: "2026-12-28T16:00:00.000Z", type: "seat.state" },
      { at: "2026-12-28T15:00:00.000Z", type: "seat.state" },
    ];
    expect(newestFirst(input).map(event => event.at)).toEqual([
      "2026-12-28T16:00:00.000Z", "2026-12-28T15:00:00.000Z", "2026-12-28T14:00:00.000Z",
    ]);
  });

  test("ignores an invalid NDJSON line and keeps valid events after it", () => {
    const lines = eventsText.trim().split("\n");
    lines.splice(1, 0, "{invalid event");
    const parsed = lines.map(parseEventLine).filter((event): event is NonNullable<typeof event> => event !== null);
    expect(parsed).toHaveLength(lines.length - 1);
    expect(newestFirst(parsed)[0]!.id).toBe(Math.max(...parsed.map(event => event.id!)));
  });
});

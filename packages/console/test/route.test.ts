import { describe, expect, test } from "bun:test";
import { formatRoute, parseRoute, scrollKey, teamOfSeatKey } from "../src/client/route";

describe("route in the URL hash", () => {
  test("a route round-trips: view, drawer, filters and the open seat", () => {
    const route = {
      view: "teams" as const,
      drawer: "local:gamma-docs",
      filters: { lab: "google", state: "idle" },
      selection: "local:reviewer-1@gamma-docs",
    };
    const hash = formatRoute(route);
    expect(hash.startsWith("#/teams/local%3Agamma-docs?")).toBe(true);
    expect(parseRoute(hash)).toEqual(route);
  });

  test("empty filters are left out; unknown views read as no route", () => {
    expect(formatRoute({ view: "inbox", drawer: null, filters: { state: "" }, selection: null })).toBe("#/inbox");
    expect(parseRoute("#/nowhere")).toBeNull();
    expect(parseRoute("")).toBeNull();
    expect(parseRoute("#/events")).toEqual({ view: "events", drawer: null, filters: {}, selection: null });
  });

  test("a missing seat falls back to its team", () => {
    expect(teamOfSeatKey("local:reviewer-1@gamma-docs")).toBe("local:gamma-docs");
    expect(teamOfSeatKey("remote:worker-1@beta-core")).toBe("remote:beta-core");
    expect(teamOfSeatKey("nonsense")).toBeNull();
  });

  test("a vault note lives in the path", () => {
    const route = { view: "vault" as const, drawer: "notes", filters: { q: "plan" }, selection: "decisions/team decisions.md" };
    const hash = formatRoute(route);
    expect(hash).toBe("#/vault/notes/decisions/team%20decisions.md?q=plan");
    expect(parseRoute(hash)).toEqual(route);
    expect(parseRoute("#/vault/notes")).toEqual({ view: "vault", drawer: "notes", filters: {}, selection: null });
  });

  test("scroll positions are kept per view and drawer item", () => {
    expect(scrollKey({ view: "teams", drawer: null })).toBe("console.scroll.teams..list");
    expect(scrollKey({ view: "teams", drawer: "local:beta-core" }, "chat")).toBe("console.scroll.teams.local:beta-core.chat");
  });
});

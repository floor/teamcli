import { describe, expect, test } from "bun:test";
import {
  EVEN_PACE,
  formatPaceLabel,
  formatWallLabel,
  paceLevel,
  parseUsageAccounts,
  sortUsageAccounts,
  USAGE_SORT_REASON,
  USAGE_VIEW_TITLE,
} from "../src/server/usage";

const fixture = (name: string) => Bun.file(new URL("./fixtures/team1/" + name, import.meta.url)).text();
const usageText = await fixture("usage.json");
const rawUsage = JSON.parse(usageText) as Array<Record<string, unknown>>;

describe("synthetic usage.json parsing and sorting", () => {
  test("parses every account, keeps labs, windows, and daily tokens, and uses the local-only machine label", () => {
    const accounts = parseUsageAccounts(usageText);
    expect(accounts).toHaveLength(rawUsage.length);
    expect(USAGE_VIEW_TITLE).toBe("Usage on this machine");
    expect(USAGE_VIEW_TITLE.toLowerCase()).not.toContain("remote");
    expect(USAGE_SORT_REASON).toContain("limited");
    expect(USAGE_SORT_REASON).toContain("highest");

    // Sorted by wall first (none in fixture), then highest window pace: account-4 (0.92), account-1 (0.31), then no-window accounts alphabetically
    expect(accounts.map(a => a.account)).toEqual([
      "account-4",
      "account-1",
      "account-2",
      "account-3",
      "account-5",
      "account-6",
    ]);

    const account4 = accounts[0]!;
    expect(account4.labs).toEqual([
      "acme/gemini-neon",
      "acme/gemini-argon",
      "acme/gemini-flash",
      "acme/neonlow",
    ]);
    expect(account4.maxPace).toBe(0.92);
    expect(account4.overPace).toBe(false);
    expect(account4.wall).toBeNull();
    expect(account4.windows.map(w => [w.window, w.usedPercent, w.pace, w.paceLevel])).toEqual([
      ["seven_day", 23, 0.92, "normal"],
      ["five_hour", 9, 0.36, "normal"],
    ]);
    expect(account4.windows[0]).toMatchObject({
      resetsAt: "2027-01-02T21:58:04.000Z",
      fullAt: null,
      at: "2026-12-28T15:37:34.784Z",
    });
    expect(account4.tokens).toEqual([
      { day: "2026-12-28", tokens: 630110 },
      { day: "2026-12-27", tokens: 657747 },
    ]);

    const account1 = accounts[1]!;
    expect(account1.labs).toEqual(["acme/claude", "acme/haiku"]);
    expect(account1.maxPace).toBe(0.31);
    expect(account1.windows).toHaveLength(1);
    expect(account1.windows[0]).toMatchObject({
      window: "seven_day",
      used: 0.17,
      usedPercent: 17,
      pace: 0.31,
      paceLevel: "normal",
      resetsAt: "2026-12-31T20:00:00.000Z",
      fullAt: null,
      at: "2026-12-28T15:41:24.801Z",
    });
  });

  test("handles accounts with no windows plainly", () => {
    const accounts = parseUsageAccounts(usageText);
    const noWindowAccounts = accounts.filter(a => a.windows.length === 0);
    expect(noWindowAccounts.map(a => a.account)).toEqual([
      "account-2",
      "account-3",
      "account-5",
      "account-6",
    ]);
    for (const acc of noWindowAccounts) {
      expect(acc.maxPace).toBeNull();
      expect(acc.overPace).toBe(false);
      expect(acc.wall).toBeNull();
      expect(acc.tokens.length).toBeGreaterThan(0);
    }
  });
});

describe("usage contract: pace, fullAt, wall, and sorting", () => {
  test("pace null vs 1.0 vs 1.01: only strictly > 1 is over, and null is never treated as 0 or even", () => {
    expect(EVEN_PACE).toBe(1);
    expect(paceLevel({ pace: null })).toBe("unknown");
    expect(paceLevel({ pace: 1.0 })).toBe("normal");
    expect(paceLevel({ pace: 1.01 })).toBe("over");
    expect(paceLevel({ pace: 2.54 })).toBe("over");
    expect(paceLevel({ pace: 0 })).toBe("normal");
    expect(paceLevel({ pace: -0.5 })).toBe("unknown");
    expect(paceLevel({ pace: Number.NaN })).toBe("unknown");

    expect(formatPaceLabel(null)).toBe("pace not yet known");
    expect(formatPaceLabel(1.0)).toBe("1.00x even");
    expect(formatPaceLabel(1.01)).toBe("1.01x even");
    expect(formatPaceLabel(2.54)).toBe("2.54x even");

    const sample = [
      {
        account: "acct-null-pace",
        labs: ["acme/claude"],
        windows: [{ window: "five_hour", used: 0.02, resetsAt: "2026-12-28T20:00:00.000Z", pace: null, fullAt: null, at: "2026-12-28T16:01:00.000Z" }],
        wall: null,
        tokens: [],
      },
      {
        account: "acct-even-pace",
        labs: ["acme/gemini-neon"],
        windows: [{ window: "seven_day", used: 0.5, resetsAt: "2027-01-01T00:00:00.000Z", pace: 1.0, fullAt: null, at: "2026-12-28T16:01:00.000Z" }],
        wall: null,
        tokens: [],
      },
      {
        account: "acct-over-pace",
        labs: ["acme/astra"],
        windows: [{ window: "seven_day", used: 0.51, resetsAt: "2027-01-01T00:00:00.000Z", pace: 1.01, fullAt: "2026-12-31T20:00:00.000Z", at: "2026-12-28T16:01:00.000Z" }],
        wall: null,
        tokens: [],
      },
    ];

    const parsed = parseUsageAccounts(JSON.stringify(sample));
    expect(parsed.map(a => [a.account, a.maxPace, a.overPace, a.windows[0]!.paceLevel])).toEqual([
      ["acct-over-pace", 1.01, true, "over"],
      ["acct-even-pace", 1.0, false, "normal"],
      ["acct-null-pace", null, false, "unknown"],
    ]);
    expect(parsed[1]!.windows[0]!.fullAt).toBeNull();
    expect(parsed[2]!.windows[0]!.fullAt).toBeNull();
    expect(parsed[0]!.windows[0]!.fullAt).toBe("2026-12-31T20:00:00.000Z");
  });

  test("handles odd pace and fullAt values without throwing", () => {
    const sample = [
      {
        account: "acct-odd",
        labs: ["acme/astra"],
        windows: [
          { window: "five_hour", used: "bad", resetsAt: null, pace: -1, fullAt: {}, at: null },
          { window: "seven_day", used: 0.1, resetsAt: "2027-01-01T00:00:00.000Z", pace: "odd", fullAt: null, at: "2026-12-28T16:01:00.000Z" },
        ],
        wall: null,
        tokens: [],
      },
    ];
    const [parsed] = parseUsageAccounts(JSON.stringify(sample));
    expect(parsed!.maxPace).toBeNull();
    expect(parsed!.overPace).toBe(false);
    expect(parsed!.windows[0]).toMatchObject({ used: null, usedPercent: null, pace: null, paceLevel: "unknown", fullAt: null });
    expect(parsed!.windows[1]).toMatchObject({ usedPercent: 10, pace: null, paceLevel: "unknown", fullAt: null });
  });

  test("wall null vs wall with until ISO vs wall with until null, and sorts walled accounts before everything else", () => {
    const sample = [
      {
        account: "acct-over-unwalled",
        labs: ["acme/astra"],
        windows: [{ window: "seven_day", used: 0.7, resetsAt: "2027-01-01T00:00:00.000Z", pace: 2.54, fullAt: "2026-12-29T12:00:00.000Z", at: "2026-12-28T16:01:00.000Z" }],
        wall: null,
        tokens: [],
      },
      {
        account: "acct-normal",
        labs: ["acme/claude"],
        windows: [{ window: "seven_day", used: 0.4, resetsAt: "2027-01-01T00:00:00.000Z", pace: 0.8, fullAt: null, at: "2026-12-28T16:01:00.000Z" }],
        wall: null,
        tokens: [],
      },
      {
        account: "acct-no-windows",
        labs: ["acme/grok"],
        windows: [],
        wall: null,
        tokens: [],
      },
      {
        account: "acct-wall-no-until",
        labs: ["acme/gemini-neon"],
        windows: [],
        wall: { until: null, reason: "weekly cap reached" },
        tokens: [],
      },
      {
        account: "acct-wall-with-until",
        labs: ["acme/sol61"],
        windows: [{ window: "five_hour", used: 1, resetsAt: "2026-12-28T20:00:00.000Z", pace: 1.5, fullAt: null, at: "2026-12-28T16:01:00.000Z" }],
        wall: { until: "2026-12-28T20:00:00.000Z", reason: "five-hour quota hit" },
        tokens: [],
      },
    ];

    const accounts = parseUsageAccounts(JSON.stringify(sample));
    expect(accounts.map(a => a.account)).toEqual([
      "acct-wall-with-until",
      "acct-wall-no-until",
      "acct-over-unwalled",
      "acct-normal",
      "acct-no-windows",
    ]);

    expect(accounts[0]!.wall).toEqual({
      until: "2026-12-28T20:00:00.000Z",
      reason: "five-hour quota hit",
    });
    expect(formatWallLabel(accounts[0]!.wall!)).toBe(
      "limited: five-hour quota hit, until 2026-12-28T20:00:00.000Z",
    );

    expect(accounts[1]!.wall).toEqual({
      until: null,
      reason: "weekly cap reached",
    });
    expect(formatWallLabel(accounts[1]!.wall!)).toBe(
      "limited: weekly cap reached, until further notice",
    );

    expect(accounts[2]!.wall).toBeNull();

    const reversed = [...accounts].reverse();
    const sorted = sortUsageAccounts(reversed);
    expect(sorted.map(a => a.account)).toEqual(accounts.map(a => a.account));
    expect(reversed[0]!.account).toBe("acct-no-windows");
  });

  test("rejects non-array usage output", () => {
    expect(() => parseUsageAccounts("{}")).toThrow();
    expect(() => parseUsageAccounts("null")).toThrow();
  });
});

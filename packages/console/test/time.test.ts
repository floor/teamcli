import { describe, expect, test } from "bun:test";
import { shortSince } from "../src/client/time";

describe("shortSince", () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  test("empty or invalid input gives no label", () => {
    expect(shortSince(null, now)).toBe("");
    expect(shortSince("not a date", now)).toBe("");
  });
  test("units", () => {
    expect(shortSince("2026-12-28T11:59:30Z", now)).toBe("now");
    expect(shortSince("2026-12-28T11:57:00Z", now)).toBe("3m");
    expect(shortSince("2026-12-28T10:00:00Z", now)).toBe("2h");
    expect(shortSince("2026-12-24T12:00:00Z", now)).toBe("4d");
    expect(shortSince("2026-12-07T12:00:00Z", now)).toBe("3w");
  });
  test("a future time reads as now", () => {
    expect(shortSince("2026-12-28T12:05:00Z", now)).toBe("now");
  });
});

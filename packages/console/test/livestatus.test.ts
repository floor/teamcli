import { describe, expect, test } from "bun:test";
import { liveSnackbarMessage } from "../src/client/livestatus";

describe("liveSnackbarMessage", () => {
  test("all live: no snackbar", () => {
    expect(liveSnackbarMessage([{ label: "delta-ui", state: "live" }], false)).toBeNull();
    expect(liveSnackbarMessage([], false)).toBeNull();
  });
  test("names the feeds that are down, in plain words", () => {
    expect(liveSnackbarMessage([
      { label: "delta-ui", state: "reconnecting" },
      { label: "alpha-web", state: "reconnecting" },
      { label: "gamma-ext", state: "stopped" },
      { label: "beta-core", state: "live" },
    ], false)).toBe("Lost the live link to delta-ui, alpha-web, gamma-ext · retrying");
  });
  test("stopped only: no retrying word", () => {
    expect(liveSnackbarMessage([{ label: "delta-ui", state: "stopped" }], false)).toBe("Lost the live link to delta-ui");
  });
  test("a stall with no named feed", () => {
    expect(liveSnackbarMessage([], true)).toBe("Lost the live link · retrying");
  });
  test("repeats merge and long lists stay one line", () => {
    expect(liveSnackbarMessage([
      { label: "a", state: "reconnecting" },
      { label: "a", state: "stopped" },
      { label: "b", state: "reconnecting" },
      { label: "c", state: "reconnecting" },
      { label: "d", state: "reconnecting" },
      { label: "e", state: "reconnecting" },
    ], false)).toBe("Lost the live link to a, b, c and 2 more · retrying");
  });
});

import { describe, expect, test } from "bun:test";
import { sendArgv } from "../src/server/team1";
import { parseLsFiles } from "../src/server/worktree";
import { askText, questionBody } from "../src/client/chat";

describe("Task, Ask, and Note sends", () => {
  test("a Task adds --task and keeps the owner reply route", () => {
    expect(sendArgv("beta-core", "worker-1", "do it", { task: true }).argv).toEqual([
      "send", "worker-1@beta-core", "--task", "--owner-inbox", "--file", "-",
    ]);
  });
  test("a Note (and an Ask) sends plain", () => {
    expect(sendArgv("beta-core", "worker-1", "fyi").argv).toEqual(["send", "worker-1@beta-core", "--owner-inbox", "--file", "-"]);
    expect(sendArgv("beta-core", "worker-1", "fyi", { task: false }).argv).not.toContain("--task");
  });
  test("an Ask is prefixed once and marked", () => {
    expect(askText("why?")).toBe("Question: why?");
    expect(askText("Question: why?")).toBe("Question: why?");
    expect(questionBody("Question: why?")).toBe("why?");
    expect(questionBody("why?")).toBeNull();
  });
});

describe("Files › (git ls-files -z)", () => {
  test("paths only, split on NUL", () => {
    expect(parseLsFiles("a.ts\0dir/b c.md\0")).toEqual({ paths: ["a.ts", "dir/b c.md"], truncated: false });
    expect(parseLsFiles("")).toEqual({ paths: [], truncated: false });
  });
  test("capped", () => {
    expect(parseLsFiles("a\0b\0c\0", 2)).toEqual({ paths: ["a", "b"], truncated: true });
  });
});
